import assert from "node:assert/strict";
import { test } from "node:test";

import { providerFor } from "../src/apply.ts";
import type { HarnessRun, T3Thread } from "../src/model.ts";
import { OrcaApi } from "../src/orca/api.ts";
import type { OrcaConnection } from "../src/orca/connection.ts";
import { readChat } from "../src/orca/history.ts";
import { journalItems, withImportedTools } from "../src/orca/timeline.ts";
import { sha256 } from "../src/util/misc.ts";
import {
  effortOf, portableMessages, segments, sessionsOf, withAncestors,
  type ThreadProjection, type TranscriptItem,
} from "../src/t3/history.ts";

const at = (i: number) => new Date(1700000000000 + i * 1000).toISOString();
const run = (i: number, driver: string, overrides: Partial<HarnessRun> = {}): HarnessRun => ({
  id: `run-${i}`, driver, ordinal: i, instanceId: driver, session: i,
  model: `model-${i}`, effort: "high", status: "completed",
  startedAt: at(i * 5), completedAt: at(i * 5 + 4), ...overrides,
});
const row = (r: HarnessRun, index: number, type: string, extra: object = {}): TranscriptItem => ({
  item: {
    id: r.id + ":" + index, runId: r.id, type, updatedAt: at(r.ordinal * 5 + index + 1),
    startedAt: at(r.ordinal * 5 + index), ...extra,
  },
});
const chat = (runs: HarnessRun[]) => ({ id: "thread", runs } as T3Thread);
const talk = (r: HarnessRun) => [
  row(r, 0, "user_message", { text: "Prompt " + r.ordinal }),
  row(r, 1, "assistant_message", { text: "  Reply " + r.ordinal + "  " }),
];

test("use visible root turns, reserve aliases and ignore rollbacks, unused handles and subagents", () => {
  const handle = (id: string, driver: string, nativeId: string, ownerNodeId: string | null = null) => ({
    id, driver, nativeThreadRef: { nativeId }, ownerNodeId, updatedAt: at(1),
  });
  const runs = ["one", "placeholder", "child", "rolled", "hidden"].map((providerThreadId, i) => ({
    id: "run-" + i, ordinal: i, providerThreadId, status: i === 3 ? "rolled_back" : "completed",
  }));
  const p: ThreadProjection = {
    thread: { activeProviderThreadId: null },
    providerThreads: [
      handle("one", "pi", "/root/a_00000000-0000-0000-0000-000000000001.jsonl"),
      handle("placeholder", "pi", "00000000-0000-0000-0000-000000000001"),
      handle("child", "codex", "child", "owner"),
      handle("rolled", "claudeAgent", "rolled"),
      handle("hidden", "codex", "hidden"),
    ],
    runs: runs.toReversed(),
    visibleTurnItems: runs.slice(0, 4).flatMap((_, i) => talk(run(i, "pi"))),
  };
  const found = sessionsOf(p, "unknown");
  assert.equal(found.mixed, false);
  assert.deepEqual(found.runs?.map((r) => [r.ordinal, r.session]), [[0, 0], [1, 0]]);
  assert.equal(found.conversations.length, 3);
  assert.ok(!found.conversations.some((s) => s.nativeId === "child"));
});

test("a fork uses only inherited turns, even when the original parent no longer exists", () => {
  const inherited = run(3, "codex");
  const local = run(1, "claudeAgent");
  const visibleTurnItems = [
    ...talk(inherited).map((r) => ({
      ...r, sourceThreadId: "parent", visibility: "inherited",
      item: { ...r.item, providerThreadId: "provider-thread:provider:codex:native-thread:x" },
    })),
    row(local, 0, "handoff", {
      fromModelSelections: [{ instanceId: "codex", model: "from-handoff" }],
      summary: "This is not a conversation.",
    }),
    ...talk(local),
  ];
  const projection = {
    thread: { activeProviderThreadId: null }, providerThreads: [], visibleTurnItems,
    runs: [{ id: local.id, ordinal: 1, providerThreadId: null, providerInstanceId: "my-claude" }],
  };
  const entry = { ...sessionsOf(projection, "claudeAgent", new Map([["my-claude", "claudeAgent"]])), at: at(4) };
  const orphan = withAncestors(entry, {});
  assert.equal(orphan.mixed, true);
  assert.equal(orphan.runs?.[0]?.model, "from-handoff");
  assert.equal(orphan.runs?.[0]?.status, "inherited");
  assert.equal(orphan.runs?.[0]?.completedAt, undefined);
  assert.ok(!JSON.stringify(orphan).includes("not a conversation"));
  const parent = {
    ...entry, runs: [{ ...inherited, session: 0 }, run(4, "pi")],
    conversations: [{ driver: "codex", nativeId: "original" }],
  };
  const fork = withAncestors(entry, { parent });
  assert.deepEqual(fork.runs?.map((r) => r.model), ["model-3", null]);
  assert.equal(fork.runs?.[0]?.session, 0);
  assert.equal(fork.conversations.length, 1);
  assert.equal(entry.conversations.length, 0);
});

test("A to B to A, model changes, separate sessions and effort changes remain distinct", () => {
  const a = run(0, "codex");
  const runs = [a, run(1, "pi"), { ...a, id: "back" },
    { ...a, id: "again" }, { ...a, id: "effort", effort: "max" },
    { ...a, id: "model", effort: "max", model: "other" },
    { ...a, id: "new", effort: "max", model: "other", session: 2 }];
  const rows = runs.flatMap(talk);
  assert.equal(segments(runs).length, 6);
  const journal = journalItems(chat(runs), rows);
  const changes = journal.flatMap(({ body }) =>
    body.kind === "status" && body.harnessSwitch ? [body.harnessSwitch] : []);
  assert.deepEqual(changes, [
    { fromAgent: "codex", toAgent: "pi", toModel: "model-1" },
    { fromAgent: "pi", toAgent: "codex", toModel: "model-0" },
  ]);
  assert.equal(journal.filter((i) => i.body.kind === "turn").length, 7);
  assert.deepEqual(journalItems(chat(runs), rows.concat(rows[0]!)), journal);
  assert.equal(new Set(journal.map((i) => i.identity.clientMessageId)).size, journal.length);
  const portable = portableMessages(rows, runs);
  assert.equal(portable.length, 14);
  assert.equal(portable[0]?.text, "Prompt 0");
  assert.match(portable[5]!.text, /^\[Codex · model-0 · high\]\n\n  Reply 0  $/);
  assert.equal(portable[7]?.text, "  Reply 0  ");
  assert.match(portable.at(-1)!.text, /new session/);
});

test("journal preserves turn anchors, command failures and UTF-8 previews without sensitive events", () => {
  const r = run(0, "claudeAgent");
  const rows = [
    row(r, 0, "user_message", { text: "  exact\n", attachments: [{ name: "notes.txt" }] }),
    row(r, 1, "command_execution", { input: "false", exitCode: 1, output: "中".repeat(700000) }),
    row(r, 2, "file_change", { changes: [{ path: "a" }, { path: "b" }], diffStr: "+ok" }),
    row(r, 3, "assistant_message", { text: "Done." }),
    ...["secret_request", "reasoning", "handoff", "dynamic_tool"].map((type, i) =>
      row(r, i + 4, type, { text: "hidden", toolName: "mcp__t3-code__request_secret", output: "hidden" })),
  ];
  const items = journalItems(chat([r]), rows);
  assert.deepEqual(items.map((i) => i.body.kind), ["status", "message", "turn", "tool-call", "diff", "message"]);
  const [, message, turn, command, diff] = items;
  assert.equal(message!.observedAt, Date.parse(at(0)));
  assert.ok(message!.body.kind === "message" && message!.body.role === "user" && message!.body.blocks[0]!.text === "  exact\n\n[Attachment: notes.txt]");
  assert.ok(turn!.body.kind === "turn" && turn!.body.durationMs === 4000);
  assert.equal(turn!.body.userItemId, "orca:" + message!.identity.clientMessageId);
  assert.ok(command!.body.kind === "tool-call" && command!.body.state === "failed");
  assert.equal(command!.body.output?.byteLength, 2100000);
  assert.equal(command!.body.output?.truncated, true);
  assert.ok(!command!.body.output?.head.includes("�"));
  assert.deepEqual(command!.turnScope, { kind: "turn", turnItemId: "orca:" + turn!.identity.clientMessageId });
  assert.ok(diff!.body.kind === "diff" && diff!.body.paths?.length === 2);
  assert.ok(!JSON.stringify(items).includes("hidden"));
});

test("a notification starts a turn without fabricating a user message", () => {
  const r = run(2, "antigravity", { status: "interrupted" });
  const items = journalItems(chat([r]), [
    row(r, 0, "notification", { summary: "Child finished" }), talk(r)[1]!,
  ]);
  const turn = items.find((e) => e.body.kind === "turn")!.body;
  assert.ok(turn.kind === "turn" && !turn.userItemId && turn.state === "interrupted");
  assert.equal(items.filter((e) => e.body.kind === "message").length, 1);
  assert.throws(() => journalItems(chat([r]), [row(r, 3, "reasoning")]), /no visible messages/);
});

test("select the instance offering the model, and use only advertised effort values", () => {
  for (const [driver, agent, id] of [
    ["codex", "codex", "reasoningEffort"], ["claudeAgent", "claude", "effort"],
    ["pi", "pi", "thinking"], ["antigravity", "antigravity", "thought_level"],
  ] as const) {
    const config = { instanceId: "custom", enabled: true, driver };
    const capabilities = { optionDescriptors: [{ id, options: [{ id: "high" }] }] };
    const providers = [
      { ...config, instanceId: "other", models: [{ slug: "different" }] },
      { ...config, models: [{ slug: "test", capabilities }] },
    ];
    const selection = providerFor({ agent, model: "test", effort: "high" }, providers);
    assert.equal(selection.instanceId, "custom");
    assert.equal(effortOf(selection), "high");
    assert.equal(providerFor({ agent, model: "test", effort: "none" }, providers).options, undefined);
  }
});

const message = (role: string, text: string) => ({
  body: { kind: "message", role, blocks: [{ type: "text", text }] },
  observedAt: Date.parse(at(1)),
});
const switched = (fromAgent: string, toAgent: string) => ({
  body: { kind: "status", presentation: "harness-switched",
    harnessSwitch: { fromAgent, toAgent, toModel: "model" } },
  observedAt: Date.parse(at(2)),
});

test("a switch at a page boundary is read in source order and never inferred from message text", async () => {
  const liveCursor = { epoch: "same", sequence: 15 };
  const first = {
    hasOlder: true, liveCursor, window: { nextCursor: { ...liveCursor, sequence: 6 } },
    items: [
      switched("codex", "pi"), message("user", "Switched from Codex to Claude"),
      message("assistant", "B"), switched("pi", "codex"), message("user", "C"),
    ],
  };
  const last = {
    hasOlder: false, liveCursor, window: {},
    items: [message("user", "first"), message("reasoning", "private"), message("assistant", "A")],
  };
  const connection = {
    call: async (_: string, arg: { direction: string }) => ({
      page: arg.direction === "tail" ? first : last,
    }),
  } as unknown as OrcaConnection;
  const metadata = await readChat(connection, "chat", false);
  assert.equal(metadata.count, 5);
  assert.deepEqual(metadata.messages, []);
  assert.equal(metadata.switches.length, 2);
  assert.deepEqual(metadata.switchAfter, [2, 4]);
  assert.deepEqual((await readChat(connection, "chat", true)).switchAfter, [2, 4]);
  const api = new OrcaApi(connection);
  const session = { agent: "codex", id: "codex-id", file: "", chatId: "chat" };
  const messages = await api.messages({ ...session, journalRevision: metadata.revision });
  assert.deepEqual(messages.map((m) => m.text), [
    "first", "[Codex]\n\nA", "Switched from Codex to Claude", "[Pi · model]\n\nB", "[Codex · model]\n\nC",
  ]);
  await assert.rejects(api.messages({ ...session, journalRevision: "stale" }), /changed/);
  last.liveCursor = { ...liveCursor, sequence: 16 };
  await assert.rejects(readChat(connection, "chat", false), /changed/);
});

test("do not copy a partial journal when Orca repeats a cursor or drops it", async () => {
  for (const window of [{}, { oldest: { epoch: "e", sequence: 1 } }]) {
    const connection = { call: async () => ({
      page: { items: [], hasOlder: true, window },
    }) } as unknown as OrcaConnection;
    await assert.rejects(readChat(connection, "c", true), /partial copy/);
  }
});

test("Orca lists one chat once, using its live handle, workspace and full journal", async () => {
  const saved = { cwd: "/previous", title: "Same", modifiedAt: at(1), messageCount: 1,
    structuredSession: { sessionId: "chat", workspaceId: "w" } };
  const replies: Record<string, object> = {
    "repo.list": { repos: [{ id: "repo", kind: "folder", path: "/project" }] },
    "worktree.list": { worktrees: [{ id: "w", path: "/project" }] },
    "agent.list": { agents: [{ kind: "chat", agent: "pi", orcaSessionId: "chat", state: "idle" }] },
    "preflight.installedAgents": { agents: ["codex", "pi"], settings: null },
    "aiVault.listSessions": { sessions: [
      { ...saved, agent: "codex", sessionId: "before", modifiedAt: at(4) },
      { ...saved, agent: "pi", sessionId: "now" },
      { ...saved, agent: "pi", sessionId: "now", structuredSession: undefined },
      { ...saved, agent: "pi", sessionId: "child", subagent: true },
      { ...saved, agent: "pi", sessionId: "remote", executionHostId: "other" },
    ] },
    "agentSession.history": { page: { hasOlder: false, window: {},
      liveCursor: { epoch: "e", sequence: 3 }, items: [
        message("user", "hello"), switched("codex", "pi"), message("assistant", "there"),
      ] } },
    "agentSession.options": { current: { model: "pi-model", effort: "high" } },
  };
  const api = new OrcaApi({ call: async (key: string) => replies[key] } as unknown as OrcaConnection);
  const { sessions } = await api.read({ histories: true });
  assert.equal(sessions.length, 1);
  const s = sessions[0]!;
  assert.deepEqual([s.agent, s.id, s.cwd, s.effort, s.model, s.messageCount],
    ["pi", "now", "/project", "high", "pi-model", 2]);
  assert.deepEqual(s.aliases, ["codex:before"]);
  assert.equal(s.journalRevision, "e:3");
});

test("retain an inherited provider session with the same driver and a different native id", () => {
  const prior = run(4, "codex", { session: 0 });
  const parent = {
    at: at(1), driver: "codex", id: "parent", mixed: false,
    conversations: [{ driver: "codex", nativeId: "parent" }], runs: [prior],
  };
  const child = {
    ...parent, id: "child", conversations: [{ driver: "codex", nativeId: "child" }],
    ancestors: [{ threadId: "p", runId: prior.id }], runs: [run(5, "codex", { session: 0 })],
  };
  const view = withAncestors(child, { p: parent });
  assert.equal(view.mixed, true);
  assert.deepEqual(view.runs?.map((r) => r.session), [1, 0]);
  const journal = journalItems(chat(view.runs!), view.runs!.flatMap(talk));
  const labels = journal.map((i) => i.body).filter((b) => b.kind === "status");
  assert.ok(labels.at(-1)?.text.includes("new session"));
  assert.ok(labels.every((b) => !b.harnessSwitch));
});

test("fill only matching native previews, keep tool blocks and skip hidden or interactive content", () => {
  const r = run(0, "codex");
  const words = journalItems(chat([]), talk(r));
  const text = "完整内容".repeat(200);
  const digest = sha256(text);
  const original = { head: "preview", digest, truncated: true, byteLength: Buffer.byteLength(text) };
  const adopted: Parameters<typeof withImportedTools>[2] = [
    { body: { kind: "tool-call", name: "Bash", output: original, state: "completed" }, observedAt: 1 },
    { body: { kind: "diff", path: "x.ts", patch: original }, observedAt: 2 },
    { body: { kind: "message", role: "assistant", blocks: [{ type: "tool-call", name: "Read" }] }, observedAt: 3 },
    { body: { kind: "message", role: "tool", blocks: [{ type: "tool-result", output: "ok" }] }, observedAt: 4 },
    { body: { kind: "message", role: "user", blocks: [{ type: "text", text: "native prompt" }] }, observedAt: 5 },
    { body: { kind: "tool-call", name: "working", state: "running" }, observedAt: 6 },
    { body: { kind: "tool-call", name: "request_secret", state: "completed" }, observedAt: 7 },
    { body: { kind: "message", role: "tool", blocks: [{ type: "tool-result", output: "secret!" }] }, observedAt: 8 },
  ];
  const full = withImportedTools("t", words, adopted, new Map([[digest, text]]));
  assert.equal(full.length, 6);
  assert.deepEqual(full.slice(-2), words);
  assert.doesNotMatch(JSON.stringify(full), /native prompt|secret!|request_secret|working/);
  const [command, diff] = full.map((i) => i.body);
  assert.ok(command?.kind === "tool-call" && command.output?.head === text && !command.output.truncated);
  assert.ok(diff?.kind === "diff" && diff.patch.head === text);
  const wrong = withImportedTools("t", words, adopted, new Map([[digest, "x".repeat(original.byteLength)]]));
  const other = wrong[0]!.body;
  assert.ok(other.kind === "tool-call" && other.output?.head === "preview");
  assert.equal(original.truncated, true);
});
