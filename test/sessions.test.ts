import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import type { Message } from "../src/model.ts";
import {
  antigravityChatBlocker,
  conversationStamp,
  copyConversation,
  findInT3,
  readTranscript,
  removeCopy,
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
  assert.deepEqual({ ...row }, { conversation_id: ID, title: "Cache", workspace_uris: "[]" });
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
});
