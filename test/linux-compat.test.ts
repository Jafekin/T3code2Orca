import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";

import { applyPlan } from "../src/apply.ts";
import type { Links, OrcaWorkspace, T3Project, T3Thread, ThreadLink } from "../src/model.ts";
import { ChatRefused, OrcaApi } from "../src/orca/api.ts";
import { resolveManagedLaunch } from "../src/orca/managed.ts";
import {
  findNativeBundle,
  installHistory,
  isBackfillableNativeChat,
  isWritableFileContained,
  requireNativeWriter,
} from "../src/orca/native.ts";
import { PathMap } from "../src/pathmap.ts";
import type { Plan, Step } from "../src/plan.ts";
import { stableUuid } from "../src/util/misc.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "t2o-linux-compat-")));
after(() => rmSync(root, { recursive: true, force: true }));

const VALID_MOCK_WRITER = `
// Synthetic Orca 1.4.304+ protocol markers:
// epoch-replace legacy_import fork-boundary journal_chat_state agent_session_records
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.filename);
parentPort.postMessage({ type: "ready" });
parentPort.on("message", (msg) => {
  const cmd = msg.command;
  if (cmd.type === "close") {
    db.close();
    parentPort.postMessage({ type: "done" });
    return;
  }
  if (cmd.type === "write") {
    const { target, operation } = cmd.command;
    db.prepare("DELETE FROM journal_items WHERE session_id = ?").run(target.sessionId);
    let ordinal = 1;
    for (const item of operation.items) {
      const itemId = "orca:" + item.identity.clientMessageId;
      const role = item.body.kind === "message" ? item.body.role : null;
      const turnId = item.body.kind === "turn" ? item.body.turnId : null;
      const turnItemId = item.turnScope?.kind === "turn" ? item.turnScope.turnItemId : null;
      const payload = JSON.stringify({
        itemId,
        observedAt: item.observedAt,
        turnScope: item.turnScope,
        body: item.body,
      });
      db.prepare(
        "INSERT INTO journal_items (session_id, ordinal, hidden, item_id, kind, message_role, turn_id, turn_item_id, payload_json, output_blob) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, NULL)",
      ).run(target.sessionId, ordinal++, itemId, item.body.kind, role, turnId, turnItemId, payload);
    }
    const seq = ordinal - 1;
    db.prepare("UPDATE journal_chat_state SET last_sequence = ? WHERE session_id = ?").run(seq, target.sessionId);
    parentPort.postMessage({
      type: "committed",
      commit: { cursor: { epoch: target.epoch, sequence: seq } },
    });
    return;
  }
  if (cmd.type === "effects") {
    for (const effect of cmd.effects) {
      if (effect.kind === "store" && effect.mutation.input.kind === "fork-boundary") {
        const { sessionId, forkedFrom } = effect.mutation.input;
        const row = db.prepare("SELECT record_json FROM agent_session_records WHERE session_id = ?").get(sessionId);
        const rec = JSON.parse(String(row.record_json));
        rec.forkedFrom = forkedFrom;
        db.prepare("UPDATE agent_session_records SET record_json = ? WHERE session_id = ?").run(
          JSON.stringify(rec),
          sessionId,
        );
      }
    }
    parentPort.postMessage({ type: "effects" });
  }
});
`;

describe("Linux native history writer & managed orcad discovery", () => {
  test("discovers journal-sql-worker-entry.js on Linux via ~/.orca, PATH executable, and env vars", () => {
    const home = join(root, "linux-user");
    const serverDir = join(home, ".orca", "server", "1.4.304", "orcad-template");
    mkdirSync(serverDir, { recursive: true });
    const writer = join(serverDir, "journal-sql-worker-entry.js");
    writeFileSync(writer, VALID_MOCK_WRITER, { mode: 0o644 });
    writeFileSync(join(serverDir, "orcad.js"), "// orcad\n");

    // 1. Headless ~/.orca discovery on platform: "linux" (no darwin block).
    const fromHome = findNativeBundle({ platform: "linux", home, env: {}, executables: [] });
    assert.ok(fromHome);
    assert.equal(fromHome.writer, writer);
    assert.equal(requireNativeWriter({ platform: "linux", home, env: {}, executables: [] }).writer, writer);

    // 2. Discovery relative to `orcad` executable on PATH.
    const optBin = join(root, "opt-orca", "bin");
    const optTpl = join(root, "opt-orca", "resources", "orcad-template");
    mkdirSync(optBin, { recursive: true });
    mkdirSync(optTpl, { recursive: true });
    const exe = join(optBin, "orcad");
    writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
    const optWriter = join(optTpl, "journal-sql-worker-entry.js");
    writeFileSync(optWriter, VALID_MOCK_WRITER, { mode: 0o644 });
    writeFileSync(join(optTpl, "orcad.js"), "// orcad\n");
    const linkBin = join(root, "usr-local-bin");
    mkdirSync(linkBin, { recursive: true });
    const symlinkExe = join(linkBin, "orcad");
    if (process.platform !== "win32") symlinkSync(exe, symlinkExe);

    const fromExe = findNativeBundle({
      platform: "linux",
      home: join(root, "empty-home"),
      env: {},
      executables: [process.platform === "win32" ? exe : symlinkExe],
    });
    assert.ok(fromExe);
    assert.equal(fromExe.writer, optWriter);

    // 3. Explicit env override takes precedence and fails cleanly if pointing nowhere.
    const fromEnv = requireNativeWriter({
      platform: "linux",
      home: join(root, "empty-home"),
      env: { ORCA_ORCAD_TEMPLATE_PATH: optTpl },
      executables: [],
    });
    assert.equal(fromEnv.writer, optWriter);
    assert.throws(
      () => requireNativeWriter({
        platform: "linux",
        home,
        env: { ORCA_ORCAD_TEMPLATE_PATH: join(root, "missing-dir") },
        executables: [],
      }),
      /Could not find Orca's journal-sql-worker-entry\.js/,
    );

    // 4. Rejects unverified or world-writable writers with actionable UserError.
    const badDir = join(root, "bad-writer");
    mkdirSync(badDir, { recursive: true });
    const badWriter = join(badDir, "journal-sql-worker-entry.js");
    writeFileSync(badWriter, "console.log('not orca');\n", { mode: 0o644 });
    assert.throws(
      () => requireNativeWriter({ platform: "linux", env: { ORCA_NATIVE_WRITER: badWriter }, executables: [] }),
      /does not match the expected Orca 1\.4\.304\+ protocol/,
    );

    if (process.platform !== "win32") {
      const writableDir = join(root, "writable-writer");
      mkdirSync(writableDir, { recursive: true });
      chmodSync(writableDir, 0o777);
      const writable = join(writableDir, "journal-sql-worker-entry.js");
      writeFileSync(writable, VALID_MOCK_WRITER);
      chmodSync(writable, 0o666);
      assert.throws(
        () => requireNativeWriter({ platform: "linux", env: { ORCA_NATIVE_WRITER: writable }, executables: [] }),
        /world-writable/,
      );
    }
  });

  test("discovers ~/.orca-remote via orcad-active.json, orcad-* fallback, and bundled Node 24 runtime", () => {
    const home = join(root, "remote-home");
    const remoteRoot = join(home, ".orca-remote");
    const olderDir = join(remoteRoot, "orcad-0.1.0+111111111111");
    const activeDir = join(remoteRoot, "orcad-0.1.0+a3eea557d31b");
    const newerDir = join(remoteRoot, "orcad-0.1.0+zzzzzzzzzzzz");
    const sha = "8f9c2a55879e9705cb285b6cdd649d95df642c6720f052cb30f300d2677da99f";
    const nodeBinDir = join(remoteRoot, "runtimes", `node-${sha}`, "bin");
    const profileDir = join(root, "remote-profile");
    const runtimeDir = join(root, "remote-runtime");
    for (const dir of [olderDir, activeDir, newerDir, nodeBinDir, profileDir, runtimeDir]) {
      mkdirSync(dir, { recursive: true });
    }
    for (const dir of [olderDir, activeDir, newerDir]) {
      writeFileSync(join(dir, "journal-sql-worker-entry.js"), VALID_MOCK_WRITER, { mode: 0o644 });
      writeFileSync(join(dir, "orcad.js"), "// orcad\n");
    }
    writeFileSync(join(activeDir, ".runtime-node"), `${sha}\n`);
    writeFileSync(join(olderDir, ".install-complete"), "");
    writeFileSync(join(newerDir, ".install-complete"), "");
    const bundledNode = join(nodeBinDir, "node");
    writeFileSync(bundledNode, "#!/bin/sh\n", { mode: 0o755 });

    // 1. orcad-active.json (`active` version pointer) wins over lexicographically newer `orcad-*`.
    const activePointer = join(remoteRoot, "orcad-active.json");
    writeFileSync(
      activePointer,
      JSON.stringify({
        schemaVersion: 1,
        active: "0.1.0+a3eea557d31b",
        previous: "0.1.0+111111111111",
      }),
    );
    const fromPointer = findNativeBundle({ platform: "linux", home, env: {}, executables: [] });
    assert.ok(fromPointer);
    assert.equal(fromPointer.writer, join(activeDir, "journal-sql-worker-entry.js"));
    assert.equal(fromPointer.bundleDir, activeDir);

    // resolveManagedLaunch finds the SHA-referenced Node 24 under ~/.orca-remote/runtimes/node-*/bin/node.
    const launch = resolveManagedLaunch({
      templateDir: activeDir,
      profileDir,
      runtimeDir,
      platform: "linux",
      home,
    });
    assert.equal(launch.sandboxed, false);
    assert.equal(launch.command, bundledNode);

    // Also resolves bundled Node via ~/.orca-remote/runtimes/node-* scan when .runtime-node is absent.
    const launchScan = resolveManagedLaunch({
      templateDir: newerDir,
      profileDir,
      runtimeDir,
      platform: "linux",
      home,
    });
    assert.equal(launchScan.command, bundledNode);

    // 2. Alternative pointer fields (`dir` / `orcadDir`) also work.
    writeFileSync(activePointer, JSON.stringify({ orcadDir: olderDir }));
    const fromDirField = findNativeBundle({ platform: "linux", home, env: {}, executables: [] });
    assert.equal(fromDirField?.writer, join(olderDir, "journal-sql-worker-entry.js"));

    // 3. Without orcad-active.json, scans ~/.orca-remote/orcad-* preferring newest complete slot.
    rmSync(activePointer);
    const oldTime = new Date("2026-01-01T00:00:00Z");
    const newTime = new Date("2026-06-01T00:00:00Z");
    utimesSync(olderDir, oldTime, oldTime);
    utimesSync(newerDir, newTime, newTime);
    const fromScan = findNativeBundle({ platform: "linux", home, env: {}, executables: [] });
    assert.equal(fromScan?.writer, join(newerDir, "journal-sql-worker-entry.js"));
  });

  test(
    "requireNativeWriter allows 0666 writer inside 0700 private dir and rejects 0666 in shared/world-writable dirs",
    { skip: process.platform === "win32" },
    () => {
      // Typical linux-host-a / linux-host-b layout: 0700 ~/.orca-remote -> 0700 orcad-* -> 0666 writer.
      const privateHome = join(root, "private-perm-home");
      const remoteDir = join(privateHome, ".orca-remote");
      const slotDir = join(remoteDir, "orcad-0.1.0+a3eea557d31b");
      mkdirSync(slotDir, { recursive: true });
      chmodSync(remoteDir, 0o700);
      chmodSync(slotDir, 0o700);
      const writer = join(slotDir, "journal-sql-worker-entry.js");
      writeFileSync(writer, VALID_MOCK_WRITER);
      writeFileSync(join(slotDir, "orcad.js"), "// orcad\n");
      chmodSync(writer, 0o666);

      const accepted = requireNativeWriter({
        platform: "linux",
        home: privateHome,
        env: {},
        executables: [],
      });
      assert.equal(accepted.writer, writer);
      assert.equal(isWritableFileContained(writer, { stopAt: privateHome }), true);

      // Shared 0755 directory chain with NO 0700 ancestor -> rejected.
      const sharedRoot = join(root, "shared-755-root");
      const sharedSub = join(sharedRoot, "orcad");
      mkdirSync(sharedSub, { recursive: true });
      chmodSync(sharedRoot, 0o755);
      chmodSync(sharedSub, 0o755);
      const sharedWriter = join(sharedSub, "journal-sql-worker-entry.js");
      writeFileSync(sharedWriter, VALID_MOCK_WRITER);
      chmodSync(sharedWriter, 0o666);
      assert.equal(isWritableFileContained(sharedWriter, { stopAt: sharedRoot }), false);

      // Foreign non-root owner -> rejected even inside a 0700 dir.
      assert.equal(isWritableFileContained(writer, { uid: 999999, stopAt: privateHome }), false);

      // World-writable 0777 directory -> rejected by requireNativeWriter even under 0700 tmpdir.
      const worldDir = join(root, "world-777-dir");
      mkdirSync(worldDir, { recursive: true });
      chmodSync(worldDir, 0o777);
      const worldWriter = join(worldDir, "journal-sql-worker-entry.js");
      writeFileSync(worldWriter, VALID_MOCK_WRITER);
      chmodSync(worldWriter, 0o666);
      assert.throws(
        () => requireNativeWriter({ platform: "linux", env: { ORCA_NATIVE_WRITER: worldWriter }, executables: [] }),
        /world-writable/,
      );

      // Symlink inside 0700 dir pointing to 0666 writer in 0777 dir -> rejected via realpathSync.
      const trickyLink = join(slotDir, "tricky-writer.js");
      symlinkSync(worldWriter, trickyLink);
      assert.throws(
        () => requireNativeWriter({ platform: "linux", env: { ORCA_NATIVE_WRITER: trickyLink }, executables: [] }),
        /world-writable/,
      );
    },
  );

  test("resolveManagedLaunch uses Node runtime on Linux without sandbox-exec or Orca Agents.app", () => {
    const installRoot = join(root, "linux-managed");
    const tpl = join(installRoot, "orcad-template");
    const nodeDir = join(installRoot, "runtimes", "node-22.15.0", "bin");
    const profileDir = join(root, "linux-profile");
    const runtimeDir = join(root, "linux-runtime");
    mkdirSync(tpl, { recursive: true });
    mkdirSync(nodeDir, { recursive: true });
    mkdirSync(join(tpl, "bin"), { recursive: true });
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(tpl, "orcad.js"), "// orcad\n");
    const bundledNode = join(nodeDir, "node");
    writeFileSync(bundledNode, "#!/bin/sh\n", { mode: 0o755 });
    const providerExec = join(tpl, "bin", "orca-provider-exec");
    writeFileSync(providerExec, "#!/bin/sh\n", { mode: 0o755 });

    const spec = resolveManagedLaunch({
      templateDir: tpl,
      profileDir,
      runtimeDir,
      platform: "linux",
    });
    assert.equal(spec.sandboxed, false);
    assert.equal(spec.command, bundledNode);
    assert.equal(spec.args[0], join(runtimeDir, "orcad.js"));
    assert.ok(spec.args.includes("--no-pairing"));
    assert.equal(spec.providerExec, providerExec);

    // Falls back to process.execPath when no bundled node is present.
    const tplMinimal = join(root, "linux-minimal-tpl");
    mkdirSync(tplMinimal, { recursive: true });
    writeFileSync(join(tplMinimal, "orcad.js"), "// orcad\n");
    const fallback = resolveManagedLaunch({
      templateDir: tplMinimal,
      profileDir,
      runtimeDir,
      platform: "linux",
    });
    assert.equal(fallback.sandboxed, false);
    assert.equal(fallback.command, process.execPath);
    assert.equal(fallback.providerExec, null);
  });

  test("installHistory works via discovered writer and restores parent-child side-chat forks", async () => {
    const writerDir = join(root, "mock-writer-e2e");
    const orcaDir = join(root, "mock-orca-profile");
    mkdirSync(writerDir, { recursive: true });
    mkdirSync(orcaDir, { recursive: true });
    const writer = join(writerDir, "journal-sql-worker-entry.js");
    writeFileSync(writer, VALID_MOCK_WRITER, { mode: 0o644 });
    writeFileSync(join(writerDir, "orcad.js"), "// orcad\n");

    const dbPath = join(orcaDir, "agent-session-domain.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE journal_chat_state (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        epoch TEXT NOT NULL,
        last_sequence INTEGER NOT NULL,
        context_boundary INTEGER NOT NULL,
        highest_fence INTEGER NOT NULL
      );
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL
      );
      CREATE TABLE journal_items (
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        hidden INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        message_role TEXT,
        turn_id TEXT,
        turn_item_id TEXT,
        payload_json TEXT NOT NULL,
        output_blob BLOB
      );
      CREATE TABLE journal_submission_attempts (session_id TEXT);
      CREATE TABLE journal_queue_cards (session_id TEXT);
      CREATE TABLE journal_send_receipts (session_id TEXT);
    `);

    const seedChat = (sessionId: string, nativeId: string) => {
      db.prepare("INSERT INTO journal_chat_state VALUES (?, 'ws-1', 'ep-1', 0, 1, 1)").run(sessionId);
      db.prepare("INSERT INTO agent_session_records VALUES (?, ?)").run(
        sessionId,
        JSON.stringify({
          provider: "claude",
          lease: { claimStatus: "released", runtimeFence: 1 },
          location: { executionHostId: "local" },
          providerSwitchedAtFence: null,
          providerHandleChain: [{ origin: "adopted", handle: { provider: "claude", sessionId: nativeId } }],
        }),
      );
    };
    seedChat("chat-parent", "native-parent");
    seedChat("chat-side", "native-side");
    db.close();

    const t0 = "2026-03-01T10:00:00.000Z";
    const t1 = "2026-03-01T10:00:05.000Z";
    const parentThread: T3Thread = {
      id: "t-parent", projectId: "p1", title: "Parent", worktreePath: null, branch: "main",
      driver: "claudeAgent", model: "claude-sonnet", archived: false, settled: false, pinned: false,
      updatedAt: t1, hasRuns: true, busy: false, subagent: false, empty: false, pullRequest: null,
      nativeId: "native-parent", mixed: false, conversations: [{ driver: "claudeAgent", nativeId: "native-parent" }],
      runs: [{ id: "run-1", ordinal: 1, driver: "claudeAgent", instanceId: "claude", model: "claude-sonnet", effort: null, session: 0, status: "completed", startedAt: t0, completedAt: t1 }],
    };
    const sideThread: T3Thread = {
      ...parentThread, id: "t-side", title: "Side", nativeId: "native-side",
      conversations: [{ driver: "claudeAgent", nativeId: "native-side" }],
      fork: { parentThreadId: "t-parent", sideChat: true, sourceRunId: "run-1", sourceOrdinal: 1 },
      runs: [{ id: "run-s1", ordinal: 1, driver: "claudeAgent", instanceId: "claude", model: "claude-sonnet", effort: null, session: 0, status: "completed", startedAt: t0, completedAt: t1 }],
    };
    const parentLink: ThreadLink = {
      t3: "t-parent", agent: "claude", session: "native-parent", kind: "shared", from: "t3",
      title: "Parent", pinned: null, pullRequest: null, t3Seen: "", orcaSeen: "",
      chatId: "chat-parent", opened: true,
      history: { chatId: "chat-parent", seen: "", cursor: { epoch: "ep-1", sequence: 0 } },
    };
    const sideLink: ThreadLink = {
      t3: "t-side", agent: "claude", session: "native-side", kind: "shared", from: "t3",
      title: "Side", pinned: null, pullRequest: null, t3Seen: "", orcaSeen: "",
      chatId: "chat-side", opened: true,
      history: { chatId: "chat-side", seen: "", cursor: { epoch: "ep-1", sequence: 0 } },
    };

    const previousEnv = process.env["ORCA_ORCAD_TEMPLATE_PATH"];
    process.env["ORCA_ORCAD_TEMPLATE_PATH"] = writerDir;
    try {
      const results = await installHistory(
        orcaDir,
        [
          { thread: sideThread, link: sideLink, parent: parentLink },
          { thread: parentThread, link: parentLink },
        ],
        {
          transcript: async (id) => id === "t-parent"
            ? [
                { item: { type: "user_message", id: "u1", runId: "run-1", text: "Parent ask", updatedAt: t0 } },
                { item: { type: "assistant_message", id: "a1", runId: "run-1", text: "Parent reply", updatedAt: t1 } },
              ]
            : [
                { item: { type: "user_message", id: "su1", runId: "run-s1", text: "Side ask", updatedAt: t0 } },
                { item: { type: "assistant_message", id: "sa1", runId: "run-s1", text: "Side reply", updatedAt: t1 } },
              ],
          assertUnchanged: async () => {},
        },
        new AbortController().signal,
      );
      assert.equal(results.get("t-parent")?.error, undefined);
      assert.equal(results.get("t-side")?.error, undefined);
      assert.ok((results.get("t-parent")?.count ?? 0) > 0);
      assert.ok((results.get("t-side")?.count ?? 0) > 0);
      assert.equal(sideLink.fork?.parentChatId, "chat-parent");
      assert.equal(sideLink.fork?.parentWorkspaceId, "ws-1");
      assert.equal(sideLink.fork?.sourceMessage, 2);
      assert.ok(sideLink.fork?.sourceItemId);
    } finally {
      if (previousEnv === undefined) delete process.env["ORCA_ORCAD_TEMPLATE_PATH"];
      else process.env["ORCA_ORCAD_TEMPLATE_PATH"] = previousEnv;
    }
  });

  test("installHistory backfills v0.2.1 Orca chats without link.history and preserves side-chat forks", async () => {
    const writerDir = join(root, "mock-writer-backfill");
    const orcaDir = join(root, "mock-orca-backfill");
    mkdirSync(writerDir, { recursive: true });
    mkdirSync(orcaDir, { recursive: true });
    writeFileSync(join(writerDir, "journal-sql-worker-entry.js"), VALID_MOCK_WRITER, { mode: 0o644 });
    writeFileSync(join(writerDir, "orcad.js"), "// orcad\n");

    const dbPath = join(orcaDir, "agent-session-domain.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE journal_chat_state (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        epoch TEXT NOT NULL,
        last_sequence INTEGER NOT NULL,
        context_boundary INTEGER NOT NULL,
        highest_fence INTEGER NOT NULL
      );
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL
      );
      CREATE TABLE journal_items (
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        hidden INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        message_role TEXT,
        turn_id TEXT,
        turn_item_id TEXT,
        payload_json TEXT NOT NULL,
        output_blob BLOB
      );
      CREATE TABLE journal_submission_attempts (session_id TEXT);
      CREATE TABLE journal_queue_cards (session_id TEXT);
      CREATE TABLE journal_send_receipts (session_id TEXT);
    `);
    const seedChat = (sessionId: string, nativeId: string) => {
      db.prepare("INSERT INTO journal_chat_state VALUES (?, 'ws-1', 'ep-1', 0, 1, 1)").run(sessionId);
      db.prepare("INSERT INTO agent_session_records VALUES (?, ?)").run(
        sessionId,
        JSON.stringify({
          provider: "claude",
          lease: { claimStatus: "released", runtimeFence: 1 },
          location: { executionHostId: "local" },
          providerSwitchedAtFence: null,
          providerHandleChain: [{ origin: "adopted", handle: { provider: "claude", sessionId: nativeId } }],
        }),
      );
    };
    seedChat("chat-p", "native-p");
    seedChat("chat-s", "native-s");
    seedChat("chat-used", "native-used");
    db.prepare("INSERT INTO journal_send_receipts VALUES ('chat-used')").run();
    db.close();

    const t0 = "2026-03-01T10:00:00.000Z";
    const t1 = "2026-03-01T10:00:05.000Z";
    const parentThread: T3Thread = {
      id: "t-p", projectId: "p1", title: "Parent", worktreePath: null, branch: "main",
      driver: "claudeAgent", model: "claude-sonnet", archived: false, settled: false, pinned: false,
      updatedAt: t1, hasRuns: true, busy: false, subagent: false, empty: false, pullRequest: null,
      nativeId: "native-p", mixed: false, conversations: [{ driver: "claudeAgent", nativeId: "native-p" }],
      runs: [{ id: "run-p1", ordinal: 1, driver: "claudeAgent", instanceId: "claude", model: "claude-sonnet", effort: null, session: 0, status: "completed", startedAt: t0, completedAt: t1 }],
    };
    const sideThread: T3Thread = {
      ...parentThread, id: "t-s", title: "Side", nativeId: "native-s",
      conversations: [{ driver: "claudeAgent", nativeId: "native-s" }],
      fork: { parentThreadId: "t-p", sideChat: true, sourceRunId: "run-p1", sourceOrdinal: 1 },
      runs: [{ id: "run-s1", ordinal: 1, driver: "claudeAgent", instanceId: "claude", model: "claude-sonnet", effort: null, session: 0, status: "completed", startedAt: t0, completedAt: t1 }],
    };
    // v0.2.1 links: chatId + opened, NO link.history (and sideLink also had dirty title: null).
    const parentLink: ThreadLink = {
      t3: "t-p", agent: "claude", session: "native-p", kind: "shared", from: "t3",
      title: "Parent", pinned: null, pullRequest: null, t3Seen: "", orcaSeen: "",
      chatId: "chat-p", opened: true,
    };
    const sideLink: ThreadLink = {
      t3: "t-s", agent: "claude", session: "native-s", kind: "shared", from: "t3",
      title: null, pinned: null, pullRequest: null, t3Seen: "", orcaSeen: "",
      chatId: "chat-s", opened: true,
    };
    const usedLink: ThreadLink = {
      t3: "t-used", agent: "claude", session: "native-used", kind: "shared", from: "t3",
      title: "Used", pinned: null, pullRequest: null, t3Seen: "", orcaSeen: "",
      chatId: "chat-used", opened: true,
    };

    assert.equal(isBackfillableNativeChat(orcaDir, parentLink, "chat-p"), true);
    assert.equal(isBackfillableNativeChat(orcaDir, sideLink, "chat-s"), true);
    assert.equal(isBackfillableNativeChat(orcaDir, usedLink, "chat-used"), false);

    const previousEnv = process.env["ORCA_ORCAD_TEMPLATE_PATH"];
    process.env["ORCA_ORCAD_TEMPLATE_PATH"] = writerDir;
    try {
      const results = await installHistory(
        orcaDir,
        [
          {
            thread: sideThread,
            link: sideLink,
            parent: parentLink,
            backfill: { chatId: "chat-s", source: "claude:native-s", cursor: { epoch: "ep-1", sequence: 0 } },
          },
          {
            thread: parentThread,
            link: parentLink,
            backfill: { chatId: "chat-p", source: "claude:native-p", cursor: { epoch: "ep-1", sequence: 0 } },
          },
        ],
        {
          transcript: async (id) => id === "t-p"
            ? [
                { item: { type: "user_message", id: "u1", runId: "run-p1", text: "Parent ask", updatedAt: t0 } },
                { item: { type: "assistant_message", id: "a1", runId: "run-p1", text: "Parent reply", updatedAt: t1 } },
              ]
            : [
                { item: { type: "user_message", id: "su1", runId: "run-s1", text: "Side ask", updatedAt: t0 } },
                { item: { type: "assistant_message", id: "sa1", runId: "run-s1", text: "Side reply", updatedAt: t1 } },
              ],
          assertUnchanged: async () => {},
        },
        new AbortController().signal,
      );
      assert.equal(results.get("t-p")?.error, undefined);
      assert.equal(results.get("t-s")?.error, undefined);
      assert.equal(parentLink.history?.chatId, "chat-p");
      assert.equal(parentLink.history?.seen, t1);
      assert.equal(sideLink.history?.chatId, "chat-s");
      assert.equal(sideLink.title, "Side");
      assert.equal(sideLink.fork?.parentChatId, "chat-p");
      assert.equal(sideLink.fork?.parentWorkspaceId, "ws-1");
      assert.equal(sideLink.fork?.sourceMessage, 2);
      assert.ok(sideLink.fork?.sourceItemId);
    } finally {
      if (previousEnv === undefined) delete process.env["ORCA_ORCAD_TEMPLATE_PATH"];
      else process.env["ORCA_ORCAD_TEMPLATE_PATH"] = previousEnv;
    }
  });
});

describe("addThreadToOrca transaction boundary & error handling", () => {
  const project: T3Project = {
    id: "p1", title: "App", root: "/code/app", remoteKey: null, archived: false, scratch: false,
  };
  const workspace: OrcaWorkspace = {
    id: "w1", repoId: "r1", path: "/code/app", name: "main",
    autoNamed: false, main: true, visible: true, pinned: false, pullRequest: null,
  };
  const makeThread = (id: string, over: Partial<T3Thread> = {}): T3Thread => ({
    id, projectId: "p1", title: `Thread ${id}`, worktreePath: null, branch: "main",
    driver: "antigravity", model: "gemini-4-neon", archived: false, settled: false, pinned: false,
    updatedAt: "2026-03-01T00:00:00Z", hasRuns: true, busy: false, subagent: false, empty: false,
    pullRequest: null, nativeId: stableUuid(id), mixed: false, conversations: [], ...over,
  });

  function makeStep(thread: T3Thread, over: Partial<Extract<Step, { do: "orca.addThread" }>> = {}): Step {
    return {
      do: "orca.addThread",
      thread,
      project,
      path: "/code/app",
      worktree: null,
      kind: "shared",
      agent: "antigravity",
      session: thread.nativeId!,
      listed: true,
      open: true,
      nativeHistory: false,
      replaces: null,
      ...over,
    };
  }

  function runApply(
    steps: Step[],
    createChat: (input: { workspaceId: string; agent: string; session: string; options?: unknown }) => Promise<{ id: string; cursor?: { epoch: string; sequence: number }; existing?: boolean }>,
    links: Links = { projects: [{ t3: "p1", orca: "r1", title: "App" }], threads: [] },
  ) {
    const plan: Plan = { steps, skipped: new Map(), notices: [], pairs: new Map([["p1", "r1"]]) };
    const savedSnapshots: Links[] = [];
    const reports: { failure: string | null; notes: string[] }[] = [];
    const orca = {
      workspacesOf: async () => [workspace],
      createChat,
      renameChat: async () => {},
      closeChat: async () => {},
      updateWorkspace: async () => {},
    } as unknown as OrcaApi;
    const t3 = { connection: { baseDir: null } } as never;
    return applyPlan(plan, {
      t3,
      orca,
      links,
      map: new PathMap([], true),
      save: () => savedSnapshots.push(structuredClone(links)),
      signal: new AbortController().signal,
      onStep: (_step, failure, notes) => reports.push({ failure, notes }),
    }).then((outcome) => ({ outcome, links, savedSnapshots, reports }));
  }

  test("retries without options on optionRejected and AgentModelCatalogUnavailableError", async () => {
    const calls: unknown[] = [];
    const t1 = makeThread("t-opt");
    const t2 = makeThread("t-cat");
    const res = await runApply([makeStep(t1), makeStep(t2)], async (input) => {
      calls.push(input.options);
      if (input.options && input.session === t1.nativeId) {
        throw new ChatRefused({ code: "invalid", message: "bad option", details: { reason: "optionRejected" } });
      }
      if (input.options && input.session === t2.nativeId) {
        const err = new Error("AgentModelCatalogUnavailableError: the agent is not signed in for this account");
        err.name = "AgentModelCatalogUnavailableError";
        throw err;
      }
      return { id: `chat-${input.session}` };
    });
    assert.deepEqual(res.outcome, { applied: 2, failed: 0 });
    assert.equal(calls.length, 4);
    assert.equal(res.links.threads.length, 2);
    assert.ok(res.links.threads.every((l) => l.title !== null && l.opened === true));
  });

  test("keeps a clean Session History link (non-null title) when portable createChat fails due to unsigned-in agent", async () => {
    const t1 = makeThread("t-unsigned");
    const res = await runApply([makeStep(t1)], async () => {
      const err = new Error("AgentModelCatalogUnavailableError: the agent is not signed in for this account");
      err.name = "AgentModelCatalogUnavailableError";
      throw err;
    });
    assert.deepEqual(res.outcome, { applied: 1, failed: 0 });
    assert.equal(res.links.threads.length, 1);
    const link = res.links.threads[0]!;
    assert.equal(link.title, "Thread t-unsigned");
    assert.equal(link.opened, undefined);
    assert.equal(link.chatId, undefined);
    assert.ok(res.reports[0]!.notes.some((n) => /kept in Session History/.test(n)));
    assert.ok(res.savedSnapshots.every((snap) => snap.threads.every((l) => l.title !== null)));
  });

  test("never persists a title: null dirty link on fatal createChat error or failed nativeHistory", async () => {
    const tFatal = makeThread("t-fatal");
    const tNative = makeThread("t-native");
    const oldLink: ThreadLink = {
      t3: "t-fatal", agent: "claude", session: "old-s", kind: "text", from: "t3",
      title: "Keep Me", pinned: null, pullRequest: null, t3Seen: "", orcaSeen: "",
    };
    const res = await runApply(
      [
        makeStep(tFatal, { replaces: oldLink }),
        makeStep(tNative, { nativeHistory: true }),
      ],
      async (input) => {
        if (input.session === tFatal.nativeId) throw new Error("socket disconnected");
        const err = new Error("AgentModelCatalogUnavailableError: the agent is not signed in for this account");
        err.name = "AgentModelCatalogUnavailableError";
        throw err;
      },
      { projects: [{ t3: "p1", orca: "r1", title: "App" }], threads: [oldLink] },
    );
    assert.deepEqual(res.outcome, { applied: 0, failed: 2 });
    // No half-committed title: null link was ever saved, and oldLink was not retired on failure.
    assert.deepEqual(res.links.threads, [oldLink]);
    for (const snap of res.savedSnapshots) {
      assert.ok(snap.threads.every((l) => l.title !== null));
    }
  });
});

describe("OrcaApi.addRepo dubious ownership fallback", () => {
  test("falls back to folder kind when Orca rejects git repo due to dubious ownership", async () => {
    const calls: unknown[] = [];
    const api = new OrcaApi({
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push([method, params]);
        if (params["kind"] === "git") {
          throw new Error("fatal: detected dubious ownership in repository at '/mnt/repo'");
        }
        return { repo: { id: "repo-folder-1" } };
      },
    } as never);
    const id = await api.addRepo("/mnt/repo", "Repo", true);
    assert.equal(id, "repo-folder-1");
    assert.equal(calls.length, 2);
    assert.equal((calls[0] as [string, Record<string, unknown>])[1]["kind"], "git");
    assert.equal((calls[1] as [string, Record<string, unknown>])[1]["kind"], "folder");
  });
});
