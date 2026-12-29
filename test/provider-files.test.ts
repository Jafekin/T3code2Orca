import assert from "node:assert/strict";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as zlib from "node:zlib";

import type { T3Thread, ThreadLink } from "../src/model.ts";
import { stageRefresh } from "../src/orca/refresh.ts";
import { conversationStamp } from "../src/sessions/antigravity.ts";
import { rotateCopiedLogs } from "../src/sessions/antigravity-log.ts";
import { recordedOutputs } from "../src/sessions/codex.ts";
import { relocateSession } from "../src/sessions/relocate.ts";
import { messagesStamp, writeTextSession } from "../src/sessions/text.ts";
import { fileStamp } from "../src/util/files.ts";
import { sha256, stableUuid } from "../src/util/misc.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "t2o-files-")));
after(() => rmSync(root, { recursive: true, force: true }));
process.env["CLAUDE_CONFIG_DIR"] = join(root, "claude");
process.env["CODEX_HOME"] = join(root, "codex");
process.env["PI_CODING_AGENT_DIR"] = join(root, "pi");
const session = stableUuid("copy");
const id = stableUuid("source");
const cwd = join(root, "new");
mkdirSync(cwd);

const historyLink = {
  t3: "t", from: "t3", title: "Title", pinned: null, pullRequest: null,
  orcaSeen: "", t3Seen: "before",
  history: { chatId: "chat", seen: "before", cursor: { epoch: "e", sequence: 1 } },
} as const;

test("a Claude folder move changes only the copied record's session and cwd", () => {
  const source = join(root, "claude", "projects", "old");
  mkdirSync(source, { recursive: true });
  const sourceFile = join(source, id + ".jsonl");
  const body = { type: "tool_result", content: "Run /old", cwd: "/old", sessionId: id };
  const record = { cwd: "/old", sessionId: id, uuid: "keep", message: { content: [body] } };
  const original = JSON.stringify(record) + "\n";
  writeFileSync(sourceFile, original);
  const input = { agent: "claude", sourceFile, nativeId: id, session, cwd };
  const copy = relocateSession(input);
  assert.deepEqual(JSON.parse(readFileSync(copy.file, "utf8")), { ...record, sessionId: session, cwd });
  assert.equal(readFileSync(sourceFile, "utf8"), original);
  assert.throws(() => relocateSession(input), /EEXIST/);
  appendFileSync(copy.file, "new activity\n");
  assert.throws(() => relocateSession({ ...input, ...copy }), /changed/);
  assert.ok(readFileSync(copy.file, "utf8").endsWith("new activity\n"));
  writeFileSync(sourceFile, JSON.stringify({ sessionId: "someone-else" }));
  assert.throws(() => relocateSession(input), /different session/);
});

test("a Pi relocation preserves the tree of tools and branches byte for byte", () => {
  const source = join(root, "pi", "sessions", "--old--");
  mkdirSync(source, { recursive: true });
  const sourceFile = join(source, "time_" + id + ".jsonl");
  const tree = '\n{"type":"message", "id":"001","parentId":null,"content":"🦉"}\n' +
    '{"type":"toolResult","parentId":"001","cwd":"/old"}\n';
  const header = { type: "session", id, version: 3, cwd: "/old", timestamp: "yesterday" };
  const original = JSON.stringify(header) + tree;
  writeFileSync(sourceFile, original);
  const input = { agent: "pi", sourceFile, nativeId: sourceFile, session, cwd };
  const copy = relocateSession(input);
  assert.equal(readFileSync(sourceFile, "utf8"), original);
  assert.equal(readFileSync(copy.file, "utf8"), JSON.stringify({ ...header, id: session, cwd }) + tree);
  assert.throws(() => relocateSession({ ...input, nativeId: session }), /does not match/);
  const outside = join(root, "time_" + id + ".jsonl");
  writeFileSync(outside, original);
  assert.throws(() => relocateSession({ ...input, sourceFile: outside }), /does not match/);
  writeFileSync(sourceFile, JSON.stringify({ ...header, version: 1 }) + tree);
  assert.throws(() => relocateSession(input), /header/);
});

test("a relocated transcript rolls back with its journal and checks the source again at publication", async () => {
  const sourceFile = join(root, "claude", "projects", "old", stableUuid("move") + ".jsonl");
  const nativeId = stableUuid("move");
  mkdirSync(join(root, "claude", "projects", "old"), { recursive: true });
  const record = (text: string) => JSON.stringify({ sessionId: nativeId, cwd: "/old", text }) + "\n";
  writeFileSync(sourceFile, record("first"));
  const input = { agent: "claude", sourceFile, nativeId, session: stableUuid("new"), cwd };
  const copy = relocateSession(input);
  const before = readFileSync(copy.file);
  const link: ThreadLink = { ...historyLink, ...input, ...copy, kind: "relocated" };
  const thread = { nativeId, updatedAt: "today" } as T3Thread;
  appendFileSync(sourceFile, record("next"));
  const refresh = await stageRefresh(root, thread, link, cwd, []);
  assert.deepEqual(readFileSync(copy.file), before);
  const undo: (() => void)[] = [];
  refresh.publish(root, undo);
  assert.equal(fileStamp(copy.file), refresh.written);
  assert.match(readFileSync(copy.file, "utf8"), /next/);
  for (const restore of undo.reverse()) restore();
  assert.equal(fileStamp(copy.file), copy.written);
  assert.deepEqual(readFileSync(copy.file), before);
  const again = await stageRefresh(root, thread, link, cwd, []);
  appendFileSync(sourceFile, record("late"));
  assert.throws(() => again.publish(root, []), /changed/);
  assert.deepEqual(readFileSync(copy.file), before);
});

test("a late provider edit blocks replacement of the text session behind a native chat", async () => {
  const at = "2026-12-28T00:00:00.000Z";
  const id = stableUuid("text-update");
  const file = writeTextSession({ agent: "codex", id, cwd, model: null, title: "Title", branch: null,
    messages: [{ role: "user", text: "before", at }] });
  const link: ThreadLink = { ...historyLink, agent: "codex", session: id, file,
    written: messagesStamp(file)!, kind: "text" };
  const thread = { title: "Title", driver: "codex", model: null, updatedAt: at } as T3Thread;
  const update = await stageRefresh(root, thread, link, cwd, [
    { item: { type: "user_message", text: "prepared", updatedAt: at } },
  ]);
  appendFileSync(file, '{"type":"response_item","text":"new message"}\n');
  assert.throws(() => update.publish(root, []), /changed/);
  const saved = readFileSync(file, "utf8");
  assert.match(saved, /new message/);
  assert.doesNotMatch(saved, /prepared/);
});

test("Codex previews are recovered only from verified local rollouts by digest and byte count", () => {
  const home = join(root, "codex", "sessions");
  mkdirSync(home, { recursive: true });
  const sourceFile = join(home, "rollout-2026-" + id + ".jsonl");
  const output = "你好🦉".repeat(3000);
  const event = (item: unknown) => JSON.stringify({
    type: "event_msg", payload: { type: "item_completed", item },
  });
  const changes = {
    "z.ts": { type: "add", content: "c\n" },
    "a.ts": { type: "add", content: "a\nb\n" },
  };
  const patch = [
    "diff --git a/a.ts b/a.ts", "--- /dev/null", "+++ b/a.ts", "@@ -0,0 +1,2 @@", "+a", "+b",
    "diff --git a/z.ts b/z.ts", "--- /dev/null", "+++ b/z.ts", "@@ -0,0 +1,1 @@", "+c",
  ].join("\n");
  const raw = [
    JSON.stringify({ type: "session_meta", payload: { id } }),
    event({ type: "FileChange", changes }),
    event({ type: "CommandExecution", aggregated_output: output }),
  ].join("\n");
  writeFileSync(sourceFile, raw);
  const wanted = new Map([output, patch].map((s) => [sha256(s), Buffer.byteLength(s)]));
  const scan = (path: string, sizes = wanted) => recordedOutputs([{ sourceFile: path, session: id }], sizes);
  assert.equal(scan(sourceFile).get(sha256(output)), output);
  assert.equal(scan(sourceFile).get(sha256(patch)), patch);
  assert.equal(scan(sourceFile, new Map([[sha256(output), output.length]])).size, 0);
  assert.equal(scan(sourceFile, new Map([[sha256("other"), Buffer.byteLength(output)]])).size, 0);
  if (typeof zlib.zstdCompressSync === "function") {
    const compressed = sourceFile + ".zst";
    writeFileSync(compressed, zlib.zstdCompressSync(raw));
    assert.deepEqual(scan(compressed), scan(sourceFile));
    writeFileSync(compressed, "invalid");
    assert.equal(scan(compressed).size, 0);
  }
  const outside = join(root, "rollout-" + id + ".jsonl");
  writeFileSync(outside, raw);
  assert.equal(scan(outside).size, 0);
  writeFileSync(sourceFile, raw.replace(id, session));
  assert.equal(scan(sourceFile).size, 0);
});

test("rotate only an unchanged Antigravity mirror's imported logs and roll back on demand", () => {
  const base = join(root, "t3");
  const source = join(base, "userdata/providers/antigravity/account/antigravity-acp");
  const copy = join(root, "mirror");
  const logs = (home: string) => join(home, "brain", id, ".system_generated", "logs");
  const names = ["transcript.jsonl", "transcript_full.jsonl", "chunks/transcript/00000000.jsonl"];
  for (const home of [source, copy]) {
    mkdirSync(join(home, "conversations"), { recursive: true });
    writeFileSync(join(home, "conversations", id + ".db"), "provider state");
    mkdirSync(join(logs(home), "chunks/transcript"), { recursive: true });
    mkdirSync(join(logs(home), "media"));
    writeFileSync(join(logs(home), "media", "kept"), "media");
    for (const name of names) writeFileSync(join(logs(home), name), "unchanged");
  }
  const link = {
    agent: "antigravity", session: id, from: "t3", kind: "copy",
    written: conversationStamp(copy, id), t3Seen: conversationStamp(source, id),
  } as ThreadLink;
  assert.throws(() => rotateCopiedLogs({ ...link, written: undefined }, base, copy), /changed/);
  const undo = rotateCopiedLogs(link, base, copy);
  for (const name of names) {
    assert.equal(existsSync(join(logs(copy), name)), false);
    assert.equal(readFileSync(join(logs(copy), "../t3code2orca-imported", name), "utf8"), "unchanged");
    assert.equal(readFileSync(join(logs(source), name), "utf8"), "unchanged");
  }
  assert.equal(existsSync(join(logs(copy), "media/kept")), true);
  assert.equal(conversationStamp(copy, id), link.written);
  rotateCopiedLogs(link, base, copy)();
  undo();
  for (const name of names) assert.equal(readFileSync(join(logs(copy), name), "utf8"), "unchanged");
  const active = join(logs(copy), names[0]!);
  appendFileSync(active, "new content");
  assert.throws(() => rotateCopiedLogs(link, base, copy), /changed/);
  assert.equal(readFileSync(active, "utf8"), "unchangednew content");
  if (process.platform !== "win32") {
    rmSync(active);
    symlinkSync(join(logs(source), names[0]!), active);
    assert.throws(() => rotateCopiedLogs(link, base, copy), /changed/);
  }
});

test("rotateCopiedLogs accepts sanitized <t3_code_instructions> copies and still detects external edits", async () => {
  const { copyConversation } = await import("../src/sessions/antigravity.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const cid = stableUuid("sanitized-rotate");
  const base = join(root, "t3-san-rot");
  const source = join(base, "userdata/providers/antigravity/account/antigravity-acp");
  const copy = join(root, "mirror-san-rot");
  const logs = (home: string) => join(home, "brain", cid, ".system_generated", "logs");
  mkdirSync(join(source, "conversations"), { recursive: true });
  mkdirSync(join(logs(source), "chunks/transcript"), { recursive: true });
  const db = new DatabaseSync(join(source, "conversations", cid + ".db"));
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload TEXT)");
  db.prepare("INSERT INTO steps VALUES (0, 'ok')").run();
  db.close();
  const summaries = new DatabaseSync(join(source, "conversation_summaries.db"));
  summaries.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)",
  );
  summaries.prepare("INSERT INTO conversation_summaries VALUES (?, '', '[]')").run(cid);
  summaries.close();

  const raw = JSON.stringify({
    type: "USER_INPUT",
    created_at: "2026-01-01T00:00:00Z",
    content: "<USER_REQUEST>\n<t3_code_instructions>T3</t3_code_instructions>\nReal ask\n</USER_REQUEST>",
  }) + "\n";
  const names = ["transcript.jsonl", "transcript_full.jsonl", "chunks/transcript/chunk_1.jsonl"];
  for (const name of names) writeFileSync(join(logs(source), name), raw);

  const made = await copyConversation({ from: source, to: copy, id: cid, title: "Title", cwd });
  const link = {
    agent: "antigravity", session: cid, from: "t3", kind: "copy",
    written: made.copy, t3Seen: made.original,
  } as ThreadLink;

  // Copied logs are sanitized (differ from raw bytes), yet rotateCopiedLogs recognizes them.
  const sanitized = readFileSync(join(logs(copy), "transcript.jsonl"), "utf8");
  assert.notEqual(sanitized, raw);
  assert.doesNotMatch(sanitized, /<t3_code_instructions>/);

  const undo = rotateCopiedLogs(link, base, copy);
  for (const name of names) {
    assert.equal(existsSync(join(logs(copy), name)), false);
    assert.equal(readFileSync(join(logs(copy), "../t3code2orca-imported", name), "utf8"), sanitized);
    assert.equal(readFileSync(join(logs(source), name), "utf8"), raw);
  }
  undo();
  assert.equal(readFileSync(join(logs(copy), "transcript.jsonl"), "utf8"), sanitized);

  // Any external edit to the sanitized copy is still rejected.
  appendFileSync(join(logs(copy), "transcript.jsonl"), '{"type":"USER_INPUT","content":"later"}\n');
  assert.throws(() => rotateCopiedLogs(link, base, copy), /changed/);
});

test("rotateCopiedLogs accepts compact transcript recovered from transcript_full.jsonl", async () => {
  const { copyConversation } = await import("../src/sessions/antigravity.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const cid = stableUuid("truncated-rotate");
  const base = join(root, "t3-trunc-rot");
  const source = join(base, "userdata/providers/antigravity/account/antigravity-acp");
  const copy = join(root, "mirror-trunc-rot");
  const logs = (home: string) => join(home, "brain", cid, ".system_generated", "logs");
  mkdirSync(logs(source), { recursive: true });
  mkdirSync(join(source, "conversations"), { recursive: true });
  const db = new DatabaseSync(join(source, "conversations", cid + ".db"));
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload TEXT)");
  db.prepare("INSERT INTO steps VALUES (0, 'ok')").run();
  db.close();
  const summaries = new DatabaseSync(join(source, "conversation_summaries.db"));
  summaries.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)",
  );
  summaries.prepare("INSERT INTO conversation_summaries VALUES (?, '', '[]')").run(cid);
  summaries.close();

  const compactRaw = JSON.stringify({
    type: "USER_INPUT",
    created_at: "2026-01-01T00:00:00Z",
    content: "<USER_REQUEST>\n<t3_code_instructions>\nRules\n<truncated 9000 bytes>\nstill rules",
  }) + "\n";
  const fullRaw = JSON.stringify({
    type: "USER_INPUT",
    created_at: "2026-01-01T00:00:00Z",
    content: "<USER_REQUEST>\n<t3_code_instructions>Rules</t3_code_instructions><user_request>\n更新网络配置\n</user_request><runtime_info>meta</runtime_info>\n</USER_REQUEST>",
  }) + "\n";
  writeFileSync(join(logs(source), "transcript.jsonl"), compactRaw);
  writeFileSync(join(logs(source), "transcript_full.jsonl"), fullRaw);

  const made = await copyConversation({ from: source, to: copy, id: cid, title: "更新网络配置", cwd });
  const link = {
    agent: "antigravity", session: cid, from: "t3", kind: "copy", title: "更新网络配置",
    written: made.copy, t3Seen: made.original,
  } as ThreadLink;

  assert.equal(JSON.parse(readFileSync(join(logs(copy), "transcript.jsonl"), "utf8").trim()).content, "更新网络配置");
  const undo = rotateCopiedLogs(link, base, copy);
  assert.equal(existsSync(join(logs(copy), "transcript.jsonl")), false);
  assert.equal(readFileSync(join(logs(source), "transcript.jsonl"), "utf8"), compactRaw);
  undo();
  assert.equal(existsSync(join(logs(copy), "transcript.jsonl")), true);
});
