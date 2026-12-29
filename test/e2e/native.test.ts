import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { HarnessRun, T3Thread, ThreadLink } from "../../src/model.ts";
import { forkKey } from "../../src/forks.ts";
import { readChat } from "../../src/orca/history.ts";
import {
  installHistory, outputFile, requireNativeWriter, requireStopped,
} from "../../src/orca/native.ts";
import { State } from "../../src/state.ts";
import { copyConversation, findInT3 } from "../../src/sessions/antigravity.ts";
import type { TranscriptItem } from "../../src/t3/history.ts";
import { sha256, stableUuid } from "../../src/util/misc.ts";
import { antigravityHome } from "../../src/util/paths.ts";
import { Harness, missing, texts } from "./harness.ts";

function unsupported(): string | false {
  try {
    requireNativeWriter();
    return false;
  } catch (error) {
    return String(error);
  }
}

test("offline history uses the packaged writer, reopens in Orca and never sends a prompt",
  { skip: missing || unsupported() }, async () => {
    const app = new Harness();
    const mode = ["to-orca", "--native-history", "--json"];
    const file = join(app.orcaHome, "agent-session-domain.db");
    const stamp = () => sha256(readFileSync(file));
    const signal = new AbortController().signal;
    try {
      const root = app.repo("native");
      app.session("claude", root, "First chat", ["original", "Claude reply"]);
      app.session("codex", root, "Closed chat", ["question", "Codex reply"]);
      await app.start();
      const projectId = await app.t3.createProject("Native", root);
      await app.t3.importRecent({ id: projectId, root });
      const source = await app.t3Thread("First chat");
      const closed = (await app.t3Threads()).find((t) => t.driver === "codex")!;
      await app.t3.renameThread(closed.id, "Closed chat");
      await app.t3.activateThread(source.id);
      const installation = app.orca.connection.installationId;
      const refused = app.run(...mode, "--yes");
      assert.notEqual(refused.code, 0);
      assert.match(refused.output, /Quit Orca/);
      const online = app.run(...mode, "--dry-run");
      assert.equal(online.code, 0, online.output);
      assert.equal(JSON.parse(online.output).planned.length, 5);
      assert.equal(app.exists("tool", "links.json"), false);
      await app.orca.connection.close();
      await app.stopOrca();
      requireStopped(app.orcaHome);
      const initial = existsSync(file) && stamp();
      const preview = app.run(...mode, "--dry-run");
      assert.equal(preview.code, 0, preview.output);
      assert.deepEqual(JSON.parse(preview.output).planned, JSON.parse(online.output).planned);
      assert.equal(existsSync(file) && stamp(), initial);
      assert.equal(app.exists("tool", "links.json"), false);
      const done = app.run(...mode, "--yes");
      assert.equal(done.code, 0, done.output);
      assert.equal(JSON.parse(done.output).failed, 0);
      const again = app.run(...mode, "--dry-run");
      assert.equal(again.code, 0, again.output);
      assert.deepEqual(JSON.parse(again.output).planned, []);
      requireStopped(app.orcaHome);
      const state = new State(app.toolHome, app.t3.connection.environmentId, installation);
      assert.equal(state.links.threads.length, 2);
      const link = state.links.threads.find((l) => l.t3 === source.id)!;
      assert.ok(link.history?.cursor);
      await app.startOrca();
      const report = app.run("status", "--verbose", "--json");
      assert.equal(report.code, 0, report.output);
      const { audit } = JSON.parse(report.output);
      assert.equal(audit.native, 2);
      assert.equal(audit.matched, 2, report.output);
      assert.equal(audit.messages, 4);
      assert.doesNotMatch(report.output, /Claude reply|Codex reply/);
      await checkAntigravity(app, source, root);
      await app.orca.connection.close();
      await app.stopOrca();
      const snapshot = stamp();
      const runs: HarnessRun[] = ["claudeAgent", "codex", "claudeAgent"].map((driver, i) => ({
        id: "r" + i, ordinal: i + 1, driver, instanceId: driver, session: i % 2,
        model: "test-" + i, effort: "high", status: "completed",
        startedAt: new Date(1_750_000_000_000 + 10_000 * i).toISOString(),
        completedAt: new Date(1_750_000_005_000 + 10_000 * i).toISOString(),
      }));
      const thread: T3Thread = { ...source, runs, hasRuns: true, mixed: true };
      const full = "头🦉正文".repeat(11_000) + "end";
      const rows: TranscriptItem[] = runs.flatMap((r) => [
        { item: { type: "user_message", id: r.id + "u", runId: r.id, text: "ask " + r.ordinal,
          updatedAt: r.startedAt! } },
        { item: { type: "command_execution", id: r.id + "c", runId: r.id, input: "test",
          output: full, exitCode: 0, updatedAt: r.startedAt! } },
        { item: { type: "assistant_message", id: r.id + "a", runId: r.id, text: "reply " + r.ordinal,
          updatedAt: r.completedAt! } },
      ]);
      // An offline writer can use only the cursor received when this tool adopted the chat.
      const api = { transcript: async () => rows, assertUnchanged: async () => {} };
      const stale = structuredClone(link);
      stale.history!.cursor.sequence++;
      for (const invalid of [stale, { ...link, from: "orca" as const }]) {
        const rejected = await installHistory(app.orcaHome, [{ thread, link: invalid }], api, signal);
        assert.match(rejected.get(thread.id)?.error ?? "", /Kept its history/);
        assert.equal(stamp(), snapshot);
      }
      const jobs = [{ thread, link }];
      await assert.rejects(installHistory(app.orcaHome, jobs, api, AbortSignal.abort()), /abort/i);
      await assert.rejects(installHistory(app.orcaHome, jobs, {
        ...api, assertUnchanged: async () => { throw new Error("source changed"); },
      }, signal), /source changed/);
      assert.equal(stamp(), snapshot);
      const path = outputFile(app.orcaHome, sha256(full));
      assert.equal(existsSync(path), false);
      // A side chat can arrive while its parent is still in use. Later the parent has
      // already advanced one turn beyond the recorded fork. Never point at that new tail.
      const other = state.links.threads.find((l) => l.t3 === closed.id)!;
      const side: T3Thread = {
        ...closed, fork: { sideChat: true, parentThreadId: thread.id, sourceRunId: "r1", sourceOrdinal: 2 },
      };
      const childRows = await app.t3.transcript(side.id);
      const transcripts = { ...api, transcript: async (id: string) => id === side.id ? childRows : rows };
      const deferred = await installHistory(app.orcaHome, [{ thread: side, link: other }], transcripts, signal);
      assert.ok(deferred.get(side.id)?.count);
      assert.equal(other.fork?.parentChatId, undefined);
      assert.equal(other.fork?.sourceRunId, "r1");
      const previous = stamp();
      const accepted = await installHistory(app.orcaHome, [
        { thread: side, link: other, parent: link }, ...jobs,
      ], transcripts, signal);
      assert.ok(accepted.get(side.id)?.count);
      assert.equal(other.fork?.parentChatId, link.chatId);
      assert.equal(other.fork?.sourceMessage, 4);
      state.save();
      assert.equal(accepted.get(thread.id)?.switches, 2);
      assert.equal(readFileSync(path, "utf8"), full);
      assert.equal(statSync(path).mode & 0o077, 0);
      assert.equal(sha256(readFileSync(join(app.orcaHome, "t3code2orca-backup", "agent-session-domain.db"))), previous);
      await app.startOrca();
      const { sessions } = await app.orca.read({ histories: true });
      const chat = sessions.find((s) => s.chatId === link.chatId)!;
      assert.equal(chat.agent, "claude");
      assert.deepEqual(chat.switches?.map((s) => s.toAgent), ["codex", "claude"]);
      const journal = await readChat(app.orca.connection, link.chatId!, true);
      const child = await readChat(app.orca.connection, other.chatId!, true);
      assert.equal(other.fork?.sourceItemId, journal.wordIds[3]);
      assert.deepEqual(child.forks, [{ sessionId: link.chatId, offset: 0, missing: false }]);
      assert.match(child.markers[0]!.text, /侧聊.*第 2 轮.*第 4 条/);
      assert.deepEqual(journal.switchAfter, [2, 4]);
      assert.deepEqual(journal.markers.map((m) => m.offset), [0, 2, 4]);
      assert.equal(chat.messageCount, 6);
      const words = texts(await app.orca.messages(chat));
      assert.deepEqual(words.filter((_, i) => i % 2 === 0), ["ask 1", "ask 2", "ask 3"]);
      assert.match(words[3]!, /Codex · test-1/);
      assert.match(words[5]!, /Claude · test-2/);
      const history = await app.chat("Closed chat");
      assert.equal(history.open, false);
      assert.deepEqual(texts(await app.orca.messages(history)), ["question", "Codex reply"]);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        for (const name of ["journal_submission_attempts", "journal_send_receipts", "journal_queue_cards"]) {
          assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + name).get()?.n, 0);
        }
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_session_tabs").get()?.n, 1);
        assert.equal(db.prepare("PRAGMA integrity_check").get()?.["integrity_check"], "ok");
      } finally {
        db.close();
      }
      const key = forkKey(side.id);
      const previewSide = app.run("side", key, "--dry-run", "--json");
      assert.equal(previewSide.code, 0, previewSide.output);
      assert.equal(JSON.parse(previewSide.output).chats[0].layout, "closed");
      assert.equal((await app.chat("Closed chat")).open, false);
      for (let i = 0; i < 2; i++) {
        const pair = app.run("side", key, "--json");
        assert.equal(pair.code, 0, pair.output);
        const [row] = JSON.parse(pair.output).chats;
        assert.equal(row.layout, "parallel");
        assert.equal(row.visible, true);
      }
      const check = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(check.prepare("SELECT count(*) AS n FROM agent_session_tabs").get()?.n, 2);
        assert.equal(check.prepare("SELECT count(*) AS n FROM journal_submission_attempts").get()?.n, 0);
      } finally {
        check.close();
      }
    } finally {
      await app.stop();
    }
  });

// Opening a tab triggers a second source of history, unlike the paginated history API.
// Check that the copied log is not replayed and that a genuine later turn is still noticed.
async function checkAntigravity(app: Harness, source: T3Thread, cwd: string) {
  const id = stableUuid("native-history-test");
  const title = "Imported Antigravity";
  app.writeAntigravity(id, cwd, ["Original prompt", "Original reply"]);
  const from = findInT3(app.t3Home, id)!;
  const made = await copyConversation({ from, id, cwd, title });
  const { workspaces } = await app.orca.read();
  const chat = await app.orca.createChat({
    agent: "antigravity", session: id, workspaceId: workspaces[0]!.id,
  });
  assert.ok(chat.cursor);
  await app.orca.closeChat(chat.id);
  await app.orca.connection.close();
  await app.stopOrca();
  const thread: T3Thread = { ...source, id: "test-branch", driver: "antigravity", nativeId: id,
    hasRuns: true, runs: [] };
  const link: ThreadLink = {
    t3: thread.id, agent: "antigravity", session: id, chatId: chat.id, from: "t3", kind: "copy",
    title, pinned: null, pullRequest: null, orcaSeen: "", t3Seen: made.original, written: made.copy,
    history: { chatId: chat.id, seen: "", cursor: chat.cursor },
  };
  const words = ["Original prompt", "Original reply"];
  const transcript = async () => words.map((text, i) => ({
    item: { type: i % 2 ? "assistant_message" : "user_message", text,
      runId: i < 2 ? "test-run" : "next-run", updatedAt: source.updatedAt },
  }));
  const api = { transcript, assertUnchanged: async () => {}, connection: app.t3.connection };
  const untimed = await installHistory(app.orcaHome, [{ thread, link }], api, new AbortController().signal);
  assert.match(untimed.get(thread.id)?.error ?? "", /turn boundary/);
  thread.runs = [{
    id: "test-run", ordinal: 1, driver: thread.driver, instanceId: thread.driver, session: 0,
    model: "test-model", effort: null, status: "completed", startedAt: source.updatedAt,
    completedAt: new Date(Date.parse(source.updatedAt) + 5000).toISOString(),
  }];
  const results = await installHistory(app.orcaHome, [{ thread, link }], api, new AbortController().signal);
  assert.equal(results.get(thread.id)?.count, 4);
  const logs = (home: string) => join(home, "brain", id, ".system_generated", "logs");
  const mirror = logs(antigravityHome());
  const original = readFileSync(join(logs(from), "transcript_full.jsonl"));
  assert.deepEqual(readFileSync(join(mirror, "../t3code2orca-imported/transcript_full.jsonl")), original);
  // The native copy must never get ahead of the journal, even if the source changes
  // during the final check or another CLI writes a transcript without updating SQLite.
  const db = join(antigravityHome(), "conversations", id + ".db");
  const before = sha256(readFileSync(db));
  const cursor = structuredClone(link.history!.cursor);
  const local = join(mirror, "local-media");
  writeFileSync(local, "keep");
  words.push("Second prompt", "Second reply");
  app.writeAntigravity(id, cwd, words);
  thread.runs.push({ ...thread.runs[0]!, id: "next-run", ordinal: 2 });
  thread.updatedAt = new Date(Date.parse(source.updatedAt) + 6000).toISOString();
  const refresh = [{ thread, link, refreshPath: cwd }];
  const signal = new AbortController().signal;
  await assert.rejects(installHistory(app.orcaHome, refresh, {
    ...api, assertUnchanged: async () => { throw new Error("new T3 turn"); },
  }, signal), /new T3 turn/);
  assert.equal(sha256(readFileSync(db)), before);
  assert.deepEqual(link.history!.cursor, cursor);
  assert.deepEqual(readFileSync(join(mirror, "../t3code2orca-imported/transcript_full.jsonl")), original);
  const external = join(mirror, "transcript_full.jsonl");
  await assert.rejects(installHistory(app.orcaHome, refresh, {
    ...api, assertUnchanged: async () => { writeFileSync(external, "new CLI turn", { flag: "wx" }); },
  }, signal), /provider session changed/);
  assert.equal(readFileSync(external, "utf8"), "new CLI turn");
  assert.equal(sha256(readFileSync(db)), before);
  assert.deepEqual(link.history!.cursor, cursor);
  rmSync(external);
  const refreshed = await installHistory(app.orcaHome, refresh, api, signal);
  assert.equal(refreshed.get(thread.id)?.count, 7, refreshed.get(thread.id)?.error);
  assert.notEqual(sha256(readFileSync(db)), before);
  assert.equal(readFileSync(local, "utf8"), "keep");
  const updatedLog = readFileSync(join(logs(from), "transcript_full.jsonl"));
  assert.deepEqual(readFileSync(join(mirror, "../t3code2orca-imported/transcript_full.jsonl")), updatedLog);
  assert.equal(existsSync(external), false);
  await app.startOrca();
  const reveal = async () => {
    const c = app.orca.connection;
    await c.call("agentSession.reveal", { sessionId: chat.id });
    const current = await readChat(c, chat.id, true);
    await app.orca.closeChat(chat.id);
    return current;
  };
  const prior = await reveal();
  assert.deepEqual(texts(prior.words), words);
  const later = ["New prompt", "New reply"].map((content, i) => JSON.stringify({
    step_index: i + 50, source: i ? "MODEL" : "USER_EXPLICIT",
    type: i ? "PLANNER_RESPONSE" : "USER_INPUT", status: "DONE",
    created_at: new Date().toISOString(), content: i ? content : "<USER_REQUEST>New prompt</USER_REQUEST>",
  })).join("\n") + "\n";
  for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
    writeFileSync(join(mirror, name), later, { flag: "wx" });
  }
  await app.orca.connection.close();
  await app.stopOrca();
  await app.startOrca();
  const next = await reveal();
  assert.deepEqual(texts(next.words), [...words, "New prompt", "New reply"]);
  assert.equal((await reveal()).revision, next.revision);
  assert.deepEqual(readFileSync(join(logs(from), "transcript_full.jsonl")), updatedLog);
}
