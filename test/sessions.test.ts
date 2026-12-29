import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { pathToFileURL } from "node:url";

import type { Message } from "../src/model.ts";
import {
  antigravityChatBlocker,
  antigravityPreflight,
  conversationStamp,
  copyConversation,
  findInT3,
  hasPollutedTranscript,
  readTranscript,
  removeCopy,
  sanitizeTranscriptText,
  userRequest,
} from "../src/sessions/antigravity.ts";
import {
  alternate,
  claudeFolder,
  messagesStamp,
  writeTextSession,
} from "../src/sessions/text.ts";
import { fitMessages } from "../src/t3/api.ts";

const root = mkdtempSync(join(tmpdir(), "t2o-sessions-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env["CLAUDE_CONFIG_DIR"] = join(root, "claude");
process.env["CODEX_HOME"] = join(root, "codex");

const say = (role: Message["role"], text: string, second = 0): Message => ({
  role,
  text,
  at: new Date(Date.UTC(2026, 0, 2, 3, 4, second)).toISOString(),
});

const readLines = (path: string) =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, any>);

test("names Claude Code's project folders as it does", () => {
  assert.equal(claudeFolder("/home/me/my.app"), "-home-me-my-app");
  assert.equal(claudeFolder("C:\\Users\\me\\app\\"), "C--Users-me-app");
  const long = claudeFolder(`/${"a".repeat(300)}`);
  assert.match(long, /^-a{199}-[0-9a-z]+$/);
});

test("turns take turns, and the user opens", () => {
  const messages = alternate([
    say("assistant", "a"),
    say("assistant", "b"),
    say("user", "c"),
    say("user", "d"),
  ]);
  assert.deepEqual(
    messages.map(({ role, text }) => [role, text]),
    [
      ["user", "(Conversation moved from T3 Code)"],
      ["assistant", "a\n\nb"],
      ["user", "c\n\nd"],
    ],
  );
});

const session = {
  id: "6f1c2d3e-0000-5000-8000-000000000001",
  cwd: root,
  branch: "main",
  title: "A title",
  model: null,
  messages: [say("user", "Hi 你好", 1), say("assistant", 'Say "yes"\n', 2)],
};

test("writes a Claude Code session whose records are linked", () => {
  const path = writeTextSession({ ...session, agent: "claude" });
  assert.ok(path.startsWith(join(root, "claude", "projects")));
  const lines = readLines(path);
  assert.equal(lines.length, 3);
  assert.equal(lines[0]!["parentUuid"], null);
  assert.equal(lines[1]!["parentUuid"], lines[0]!["uuid"]);
  assert.equal(lines[1]!["message"].content[0].text, 'Say "yes"\n');
  assert.notEqual(lines[1]!["message"].model, "<synthetic>", "T3 Code drops those as errors");
  assert.equal(lines[2]!["customTitle"], "A title");
  const first = readFileSync(path, "utf8");
  assert.equal(writeTextSession({ ...session, agent: "claude" }), path);
  assert.equal(readFileSync(path, "utf8"), first, "writing it again changes nothing");
});

test("writes a Codex session where Codex looks for it", () => {
  const path = writeTextSession({ ...session, agent: "codex" });
  const name = `rollout-2026-01-02T03-04-01-${session.id}.jsonl`;
  assert.equal(path, join(root, "codex", "sessions", "2026", "01", "02", name));
  const lines = readLines(path);
  assert.equal(lines[0]!["type"], "session_meta");
  assert.equal(lines[0]!["payload"].id, session.id);
  assert.equal(lines.filter((line) => line["type"] === "response_item").length, 2);
});

test("a session file counts as continued when it has new messages, not a new name", () => {
  for (const agent of ["claude", "codex"] as const) {
    const path = writeTextSession({ ...session, agent });
    const stamp = messagesStamp(path);
    assert.ok(stamp);
    appendFileSync(path, '{"type":"custom-title","customTitle":"Renamed"}\n');
    assert.equal(messagesStamp(path), stamp);
    appendFileSync(path, `${readFileSync(path, "utf8").split("\n")[1]}\n`);
    assert.notEqual(messagesStamp(path), stamp);
  }
  assert.equal(messagesStamp(join(root, "missing")), null);
});

test("an import keeps the first request and the newest messages", () => {
  const big = "x".repeat(100_000);
  const messages = Array.from({ length: 20 }, (_, index) =>
    say(index % 2 ? "assistant" : "user", `${index} ${big}`),
  );
  const kept = fitMessages(messages);
  assert.ok(Buffer.byteLength(JSON.stringify(kept)) < 1024 * 1024);
  assert.equal(kept[0]!.text, messages[0]!.text);
  assert.equal(kept.at(-1)!.text, messages.at(-1)!.text);
  assert.ok(kept.length > 5 && kept.length < 20);
  assert.deepEqual(fitMessages([]), []);
});

// Antigravity

const ID = "0a1b2c3d-1111-4222-8333-444455556666";
const base = join(root, "t3");
const from = join(base, "userdata", "providers", "antigravity", "account", "antigravity-acp");
const to = join(root, "agy");

function conversation(...words: string[]): void {
  const logs = join(from, "brain", ID, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  mkdirSync(join(from, "conversations"), { recursive: true });
  writeFileSync(join(from, "antigravity-oauth-token"), "secret");
  writeFileSync(join(logs, "transcript_full.jsonl"), words.join("\n"));
  const database = new DatabaseSync(join(from, "conversations", `${ID}.db`));
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, payload TEXT)");
  words.forEach((word, index) =>
    database.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?)").run(index, word),
  );
  database.close();
  const summaries = new DatabaseSync(join(from, "conversation_summaries.db"));
  summaries.exec(
    "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT, workspace_uris TEXT, last_user_input_time TEXT, app_data_dir TEXT, only_here TEXT)",
  );
  summaries
    .prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, '', 'x', '[]', 'x', '', '')")
    .run(ID);
  summaries.close();
}

const copy = (replace?: string) =>
  copyConversation({ from, id: ID, title: "Cache", cwd: root, to, replace });

test("copies an Antigravity conversation, and nothing else", async () => {
  conversation("one", "two");
  assert.equal(findInT3(base, ID), from);
  assert.equal(findInT3(base, "../../etc"), null);
  // The CLI's own table can be older than T3 Code's.
  mkdirSync(to);
  const summaries = new DatabaseSync(join(to, "conversation_summaries.db"));
  summaries.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)",
  );
  const made = await copy();
  assert.deepEqual(made, {
    original: conversationStamp(from, ID),
    copy: conversationStamp(to, ID),
  });
  const row = summaries.prepare("SELECT * FROM conversation_summaries").get();
  assert.deepEqual(
    { ...row },
    { conversation_id: ID, title: "Cache", workspace_uris: JSON.stringify([pathToFileURL(root).href]) },
  );
  summaries.close();
  const database = new DatabaseSync(join(to, "conversations", `${ID}.db`));
  assert.equal(database.prepare("SELECT count(*) AS n FROM steps").get()!["n"], 2);
  database.close();
  assert.ok(existsSync(join(to, "brain", ID, ".system_generated", "logs")));
  assert.equal(existsSync(join(to, "antigravity-oauth-token")), false);
});

test("replaces only a copy nobody has touched", async () => {
  const mine = conversationStamp(to, ID)!;
  conversation("one", "two", "three");
  await assert.rejects(copy(), /has changed since/);
  const { copy: newer } = await copy(mine);
  assert.notEqual(newer, mine);
  writeFileSync(join(to, "conversations", `${ID}.db-wal`), "someone is writing");
  await assert.rejects(copy(newer), /has changed since/);
});

test("leaves out what is neither a file nor a folder", { skip: process.platform === "win32" }, async () => {
  // A command the agent ran left a named pipe in its scratch folder.
  const scratch = join(from, "brain", ID, "scratch");
  mkdirSync(scratch, { recursive: true });
  execFileSync("mkfifo", [join(scratch, "authfifo")]);
  writeFileSync(join(scratch, "notes.txt"), "kept");
  await copy(conversationStamp(to, ID)!);
  assert.equal(readFileSync(join(to, "brain", ID, "scratch", "notes.txt"), "utf8"), "kept");
  assert.equal(existsSync(join(to, "brain", ID, "scratch", "authfifo")), false);
});

test("a copy that was only read is still untouched", async () => {
  const { copy: made } = await copy(conversationStamp(to, ID)!);
  // A program reading it, Orca listing it say, leaves SQLite's empty log behind while it is open.
  const reader = new DatabaseSync(join(to, "conversations", `${ID}.db`));
  assert.equal(reader.prepare("SELECT count(*) AS n FROM steps").get()!["n"], 3);
  assert.equal(readFileSync(join(to, "conversations", `${ID}.db-wal`)).length, 0);
  assert.equal(conversationStamp(to, ID), made);
  reader.close();
});

test("removes a copy only while it is just what was written", async () => {
  const { copy: made } = await copy(conversationStamp(to, ID)!);
  writeFileSync(join(to, "conversations", `${ID}.db-wal`), "someone is writing");
  assert.equal(removeCopy(ID, made, to), false);
  assert.equal(existsSync(join(to, "conversations", `${ID}.db`)), true);
  const { copy: again } = await copy(conversationStamp(to, ID)!);
  assert.equal(removeCopy(ID, again, to), true);
  assert.equal(existsSync(join(to, "conversations", `${ID}.db`)), false);
  assert.equal(existsSync(join(to, "brain", ID)), false);
  const summaries = new DatabaseSync(join(to, "conversation_summaries.db"));
  const count = "SELECT count(*) AS n FROM conversation_summaries WHERE conversation_id = ?";
  assert.equal(summaries.prepare(count).get(ID)!["n"], 0);
  summaries.close();
  assert.equal(removeCopy(ID, again, to), false, "gone already");
});

test("tells why Orca will refuse Antigravity chats", () => {
  const home = join(root, "agy-settings");
  mkdirSync(home);
  assert.equal(antigravityChatBlocker(home), null);
  const settings = join(home, "settings.json");
  writeFileSync(settings, '\uFEFF{ "trustedWorkspaces": ["/x"] }');
  assert.equal(antigravityChatBlocker(home), null);
  // Two objects in one file, as another tool appended its own.
  writeFileSync(settings, '{ "trustedWorkspaces": ["/x"] },\n{ "modelProvider": "gemini" }\n');
  assert.match(antigravityChatBlocker(home)!, /settings\.json is not valid JSON/);
  writeFileSync(settings, '{ "modelProvider": "gemini" }');
  assert.match(antigravityChatBlocker(home)!, /settings\.json sets "modelProvider"/);
  writeFileSync(settings, '{ "modelProvider": "" }');
  assert.equal(antigravityChatBlocker(home), null);
});

test("reads the words of an Antigravity transcript", () => {
  const logs = join(root, "read", ".system_generated", "logs");
  mkdirSync(join(logs, "chunks", "transcript_full"), { recursive: true });
  const at = "2026-01-02T03:04:05Z";
  const records = [
    {
      type: "USER_INPUT",
      created_at: at,
      content:
        "<USER_REQUEST>\nDo it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>",
    },
    { type: "GENERIC", created_at: at, content: "tool output" },
    { type: "PLANNER_RESPONSE", created_at: at, content: "" },
    { type: "PLANNER_RESPONSE", created_at: at, content: "Done" },
  ].map((record) => JSON.stringify(record));
  const file = join(logs, "transcript_full.jsonl");
  writeFileSync(file, `${records.join("\n")}\n{"type":"PLANNER_RESP`);
  const words = [
    ["user", "Do it"],
    ["assistant", "Done"],
  ];
  const read = (path: string) => readTranscript(path).map(({ role, text }) => [role, text]);
  assert.deepEqual(read(file), words);
  const chunk = (number: number) =>
    join(logs, "chunks", "transcript_full", `chunk_${number}.jsonl`);
  writeFileSync(chunk(10), records.slice(1).join("\n"));
  writeFileSync(chunk(2), records[0]!);
  assert.deepEqual(read(chunk(10)), words);
  // Falls back to chunks when the top-level transcript file is absent.
  rmSync(file);
  assert.deepEqual(read(file), words);
});

test("sanitizes <t3_code_instructions> in copied Antigravity transcripts without touching T3 source", async () => {
  const cleanId = "1a2b3c4d-1111-4222-8333-444455556666";
  const srcRoot = join(root, "t3-clean-src");
  const srcHome = join(srcRoot, "userdata", "providers", "antigravity", "acct", "antigravity-acp");
  const dstHome = join(root, "agy-clean-dst");
  const logs = join(srcHome, "brain", cleanId, ".system_generated", "logs");
  const chunks = join(logs, "chunks", "transcript");
  mkdirSync(chunks, { recursive: true });
  mkdirSync(join(srcHome, "conversations"), { recursive: true });
  const at = "2026-02-03T04:05:06Z";
  const wrapped1 =
    "<USER_REQUEST>\n<t3_code_instructions>\n## T3 Code interaction\nDo X\n</t3_code_instructions>\n\nFix Linux path discovery\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>";
  const wrapped2 =
    "<t3_code_instructions>\nPrefix\n</t3_code_instructions>\n<USER_REQUEST>\nSecond turn prompt\n</USER_REQUEST>";
  const unwrapped = "<t3_code_instructions>Rules</t3_code_instructions>\nPlain prompt without tag";
  const onlyInstructions = "<USER_REQUEST>\n<t3_code_instructions>Only rules</t3_code_instructions>\n</USER_REQUEST>";
  const lines = [
    JSON.stringify({ type: "USER_INPUT", created_at: at, content: wrapped1 }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: at,
      content: "Keep <t3_code_instructions> literally in assistant text",
    }),
    JSON.stringify({ type: "USER_INPUT", created_at: at, content: wrapped2 }),
    JSON.stringify({ type: "USER_INPUT", created_at: at, content: unwrapped }),
    JSON.stringify({ type: "USER_INPUT", created_at: at, content: onlyInstructions }),
  ].join("\n") + "\n";

  writeFileSync(join(logs, "transcript.jsonl"), lines);
  writeFileSync(join(logs, "transcript_full.jsonl"), lines);
  writeFileSync(join(chunks, "chunk_1.jsonl"), lines);
  const db = new DatabaseSync(join(srcHome, "conversations", `${cleanId}.db`));
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload TEXT)");
  db.prepare("INSERT INTO steps VALUES (0, 'x')").run();
  db.close();
  const summaries = new DatabaseSync(join(srcHome, "conversation_summaries.db"));
  summaries.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)",
  );
  summaries
    .prepare("INSERT INTO conversation_summaries VALUES (?, 'Old', ?)")
    .run(cleanId, JSON.stringify(["file:///stale/t3/cwd"]));
  summaries.close();

  const targetCwd = join(root, "target-workspace");
  mkdirSync(targetCwd, { recursive: true });
  await copyConversation({ from: srcHome, id: cleanId, title: "Clean Title", cwd: targetCwd, to: dstHome });

  // Original T3 files are strictly untouched.
  assert.equal(readFileSync(join(logs, "transcript.jsonl"), "utf8"), lines);
  assert.equal(readFileSync(join(logs, "transcript_full.jsonl"), "utf8"), lines);
  assert.equal(readFileSync(join(chunks, "chunk_1.jsonl"), "utf8"), lines);

  // Copied transcripts are valid JSONL with <t3_code_instructions> removed from USER_INPUT.
  for (const rel of ["transcript.jsonl", "transcript_full.jsonl", "chunks/transcript/chunk_1.jsonl"]) {
    const copied = readFileSync(join(dstHome, "brain", cleanId, ".system_generated", "logs", rel), "utf8");
    const parsed = copied.trim().split("\n").map((line) => JSON.parse(line) as { type: string; content: string });
    assert.equal(parsed.length, 5);
    assert.equal(userRequest(parsed[0]!.content), "Fix Linux path discovery");
    assert.doesNotMatch(parsed[0]!.content, /<t3_code_instructions>/);
    assert.match(parsed[0]!.content, /<ADDITIONAL_METADATA>/);
    assert.match(parsed[1]!.content, /<t3_code_instructions>/, "assistant text is untouched");
    assert.equal(userRequest(parsed[2]!.content), "Second turn prompt");
    assert.doesNotMatch(parsed[2]!.content, /<t3_code_instructions>/);
    assert.equal(parsed[3]!.content, "Plain prompt without tag");
    assert.ok(parsed[4]!.content.trim().length > 0, "empty-after-strip falls back instead of becoming empty");
  }

  // copySummary overwrites stale workspace_uris with target cwd.
  const dstSummaries = new DatabaseSync(join(dstHome, "conversation_summaries.db"), { readOnly: true });
  const row = dstSummaries.prepare("SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?").get(cleanId) as {
    title: string;
    workspace_uris: string;
  };
  dstSummaries.close();
  assert.equal(row.title, "Clean Title");
  assert.equal(row.workspace_uris, JSON.stringify([pathToFileURL(targetCwd).href]));

  // userRequest strips <t3_code_instructions> directly as well.
  assert.equal(userRequest(wrapped1), "Fix Linux path discovery");
  assert.equal(userRequest(unwrapped), "Plain prompt without tag");
  assert.ok(userRequest(onlyInstructions).includes("Only rules"));
  // sanitizeTranscriptText is idempotent.
  const once = sanitizeTranscriptText(lines);
  assert.equal(sanitizeTranscriptText(once), once);
});

test("antigravityPreflight checks agy availability, OAuth token, and trustedWorkspaces", () => {
  const home = join(root, "agy-preflight");
  const trustedDir = join(root, "trusted-ws");
  const untrustedDir = join(root, "untrusted-ws");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(trustedDir, "sub"), { recursive: true });
  mkdirSync(untrustedDir, { recursive: true });

  // Missing agy CLI.
  const missingCli = antigravityPreflight({ home, agents: ["claude", "codex"], workspaces: [trustedDir] });
  assert.equal(missingCli.installed, false);
  assert.match(missingCli.warnings[0]!, /not installed/);

  // Installed agy, missing OAuth token and untrusted workspace.
  writeFileSync(join(home, "settings.json"), JSON.stringify({ trustedWorkspaces: [trustedDir] }));
  const unsigned = antigravityPreflight({
    home,
    agents: ["antigravity"],
    workspaces: [join(trustedDir, "sub"), untrustedDir],
  });
  assert.equal(unsigned.installed, true);
  assert.equal(unsigned.hasOAuthToken, false);
  assert.deepEqual(unsigned.untrustedWorkspaces, [untrustedDir]);
  assert.ok(unsigned.warnings.some((w) => /antigravity-oauth-token/.test(w)));
  assert.ok(unsigned.warnings.some((w) => /trustedWorkspaces/.test(w)));

  // Signed in + trusted workspace => zero warnings.
  writeFileSync(join(home, "antigravity-oauth-token"), "oauth-token-bytes");
  const ready = antigravityPreflight({
    home,
    agents: ["antigravity"],
    workspaces: [join(trustedDir, "sub")],
  });
  assert.equal(ready.hasOAuthToken, true);
  assert.deepEqual(ready.untrustedWorkspaces, []);
  assert.deepEqual(ready.warnings, []);
});

test("recovers truncated <t3_code_instructions> from transcript_full.jsonl, falls back cleanly, and strips all T3 wrappers", async () => {
  const truncId = "2b3c4d5e-1111-4222-8333-444455556666";
  const srcRoot = join(root, "t3-trunc-src");
  const srcHome = join(srcRoot, "userdata", "providers", "antigravity", "acct", "antigravity-acp");
  const dstHome = join(root, "agy-trunc-dst");
  const logs = join(srcHome, "brain", truncId, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  mkdirSync(join(srcHome, "conversations"), { recursive: true });
  const at = "2026-03-04T05:06:07Z";

  // Compact transcript.jsonl truncated mid-<t3_code_instructions> (missing </t3_code_instructions>).
  const compactFirst =
    "<USER_REQUEST>\n<t3_code_instructions>\n## T3 Code interaction\n" +
    "Rule line\n".repeat(40) +
    "\n<truncated 12345 bytes>\nstill inside instructions without closing tag";
  // Full transcript_full.jsonl has complete instructions + <user_request> + <runtime_info> + t3_feedback tails.
  const fullFirst =
    "<USER_REQUEST>\n<t3_code_instructions>\n## T3 Code interaction\nLong rules\n</t3_code_instructions>\n" +
    "<user_request>\n更新网络配置\n</user_request>" +
    "<runtime_info>In case you're asked: you are running in T3 Code through the Antigravity harness.</runtime_info>\n" +
    "<t3_feedback>auto feedback</t3_feedback>\n" +
    "[T3 Code: this message came through T3 Code's tools and may differ from CLI output]\n" +
    "</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now\n</ADDITIONAL_METADATA>";
  const secondTurn =
    "<t3_code_instructions>Short</t3_code_instructions><user_request>\n检查状态\n</user_request>" +
    "<runtime_info>harness</runtime_info>\n[T3 Code: this message came through T3 Code's tools]";

  const compactRaw = [
    JSON.stringify({ type: "USER_INPUT", created_at: at, content: compactFirst }),
    JSON.stringify({ type: "PLANNER_RESPONSE", created_at: at, content: "ok" }),
    JSON.stringify({ type: "USER_INPUT", created_at: at, content: secondTurn }),
  ].join("\n") + "\n";
  const fullRaw = [
    JSON.stringify({ type: "USER_INPUT", created_at: at, content: fullFirst }),
    JSON.stringify({ type: "PLANNER_RESPONSE", created_at: at, content: "ok" }),
    JSON.stringify({ type: "USER_INPUT", created_at: at, content: secondTurn }),
  ].join("\n") + "\n";

  writeFileSync(join(logs, "transcript.jsonl"), compactRaw);
  writeFileSync(join(logs, "transcript_full.jsonl"), fullRaw);
  const db = new DatabaseSync(join(srcHome, "conversations", `${truncId}.db`));
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload TEXT)");
  db.prepare("INSERT INTO steps VALUES (0, 'x')").run();
  db.close();
  const summaries = new DatabaseSync(join(srcHome, "conversation_summaries.db"));
  summaries.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)",
  );
  summaries.prepare("INSERT INTO conversation_summaries VALUES (?, 'Old', '[]')").run(truncId);
  summaries.close();

  assert.equal(hasPollutedTranscript(srcHome, truncId), true);
  await copyConversation({ from: srcHome, id: truncId, title: "更新网络配置", cwd: root, to: dstHome });

  // Original T3 source files remain untouched byte-for-byte.
  assert.equal(readFileSync(join(logs, "transcript.jsonl"), "utf8"), compactRaw);
  assert.equal(readFileSync(join(logs, "transcript_full.jsonl"), "utf8"), fullRaw);

  // Both compact and full target copies are clean and free of T3 wrapper tags.
  for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
    const copied = readFileSync(join(dstHome, "brain", truncId, ".system_generated", "logs", name), "utf8");
    const parsed = copied.trim().split("\n").map((line) => JSON.parse(line) as { type: string; content: string });
    assert.equal(userRequest(parsed[0]!.content), "更新网络配置");
    assert.doesNotMatch(parsed[0]!.content, /<t3_code_instructions|<runtime_info|<t3_feedback|\[T3 Code:/i);
    assert.doesNotMatch(parsed[0]!.content, /<\/?user_request(?:\s|>)/);
    assert.match(parsed[0]!.content, /<ADDITIONAL_METADATA>/);
    assert.equal(parsed[2]!.content, "检查状态");
    assert.doesNotMatch(parsed[2]!.content, /<t3_code_instructions|<user_request|<USER_REQUEST|<runtime_info|\[T3 Code:/i);
  }
  assert.equal(hasPollutedTranscript(dstHome, truncId), false);

  // Without transcript_full.jsonl: structured recovery & fallbackTitle (never leaks <t3_code_instructions>).
  const structuralUserReq = JSON.stringify({
    type: "USER_INPUT",
    content: "<t3_code_instructions>rules...\n<truncated 8000 bytes>\n<user_request>\n修复网络\n</user_request><runtime_info>unclosed",
  });
  assert.equal(
    JSON.parse(sanitizeTranscriptText(structuralUserReq)).content,
    "修复网络",
  );
  const structuralUserMsg = JSON.stringify({
    type: "USER_INPUT",
    content: "<t3_code_instructions>rules...\n<truncated 8000 bytes>\nUser message:\n重启服务\n[T3 Code: unclosed",
  });
  assert.equal(
    JSON.parse(sanitizeTranscriptText(structuralUserMsg)).content,
    "重启服务",
  );
  const completelyLost = JSON.stringify({
    type: "USER_INPUT",
    content: compactFirst,
  });
  const recoveredByTitle = JSON.parse(
    sanitizeTranscriptText(completelyLost, { fallbackTitle: "更新网络配置" }),
  ).content as string;
  assert.equal(recoveredByTitle, "更新网络配置");
  assert.doesNotMatch(recoveredByTitle, /<t3_code_instructions>/i);

  // Direct userRequest() strips all wrappers and never leaks unclosed instructions.
  assert.equal(userRequest(fullFirst), "更新网络配置");
  assert.equal(userRequest(secondTurn), "检查状态");
  assert.equal(userRequest(compactFirst, "更新网络配置"), "更新网络配置");
  assert.equal(userRequest(compactFirst), "");
});

test("antigravityPreflight returns installed: false when only ~/.gemini/antigravity-cli exists without agy binary", () => {
  const home = join(root, "agy-dir-only");
  const emptyBin = join(root, "empty-bin");
  const dirNamedAgy = join(root, "dir-named-agy-bin");
  const realBin = join(root, "real-agy-bin");
  mkdirSync(join(home, "conversations"), { recursive: true });
  mkdirSync(join(home, "brain"), { recursive: true });
  writeFileSync(join(home, "settings.json"), "{}");
  mkdirSync(emptyBin, { recursive: true });
  mkdirSync(join(dirNamedAgy, "agy"), { recursive: true });
  mkdirSync(realBin, { recursive: true });

  // Directory ~/.gemini/antigravity-cli exists, but no agy binary and agents=[] => installed: false.
  const noAgents = antigravityPreflight({ home, agents: [] });
  assert.equal(noAgents.installed, false);
  assert.ok(noAgents.warnings.some((w) => /not installed/i.test(w) && /textAgent/i.test(w)));

  // Without `agents`, probes PATH only (never treats home directory existence as installed).
  const emptyPath = antigravityPreflight({ home, env: { PATH: emptyBin } });
  assert.equal(emptyPath.installed, false);
  assert.ok(emptyPath.warnings.some((w) => /not installed/i.test(w)));

  // A subdirectory named `agy` on PATH is NOT a runnable binary.
  const dirNotExe = antigravityPreflight({ home, env: { PATH: dirNamedAgy } });
  assert.equal(dirNotExe.installed, false);

  // Injected findCli hook works cleanly.
  assert.equal(antigravityPreflight({ home, findCli: () => null }).installed, false);
  assert.equal(antigravityPreflight({ home, findCli: () => "/usr/local/bin/agy" }).installed, true);

  // Real executable `agy` on PATH => installed: true.
  const agyExe = join(realBin, process.platform === "win32" ? "agy.cmd" : "agy");
  writeFileSync(agyExe, "#!/bin/sh\n", { mode: 0o755 });
  const withExe = antigravityPreflight({ home, env: { PATH: realBin } });
  assert.equal(withExe.installed, true);
});
