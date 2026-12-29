import assert from "node:assert/strict";
import { test } from "node:test";

import { auditLinks } from "../src/audit.ts";
import { forkLabel } from "../src/forks.ts";
import type { Links, OrcaSide, T3Side } from "../src/model.ts";
import type { OrcaConnection } from "../src/orca/connection.ts";
import { forkMarker } from "../src/orca/timeline.ts";
import { describeRuns } from "../src/report.ts";

const at = "2026-12-29T00:00:00.000Z";
const cursor = { epoch: "v1", sequence: 4 };
const links = {
  projects: [{ t3: "p", orca: "r" }],
  threads: [{ t3: "t", kind: "shared", session: "private-handle", agent: "pi", chatId: "c",
    history: { chatId: "c", cursor, seen: at } }],
} as Links;
const source = {
  projects: [{ id: "p", title: "Source", root: "/source" }],
  threads: [{ id: "t", driver: "pi", title: "Title", projectId: "p", updatedAt: at,
    model: "m", effort: "high", runs: ["codex", "pi"].map((driver, i) => ({
      driver, ordinal: i + 1, model: "m", effort: "high", session: i, id: "private-run-" + i,
      instanceId: "private-instance-" + i, startedAt: at, status: "completed",
    })) }],
} as T3Side;
const target = {
  sessions: [{ id: "private-handle", agent: "pi", chatId: "c", title: "Title", workspaceId: "w" }],
  workspaces: [{ id: "w", repoId: "r", path: "/mapped" }],
} as OrcaSide;

async function check(change: boolean, misplaced = false, sameAgent = false, wrongLabel = false) {
  const content = "private user prompt";
  const from = structuredClone(source);
  if (sameAgent) from.threads[0]!.runs![0]!.driver = "pi";
  const transcript = async () => [0, 1].map((i) => ({
    item: { type: "user_message", runId: "private-run-" + i, updatedAt: at, text: content + i },
  }));
  const word = (i: number) => ({
    body: { kind: "message", role: "user", blocks: [{ type: "text", text: content + i }] },
    observedAt: Date.parse(at) + Number(change),
  });
  const connection = {
    call: async () => ({ page: { window: {}, hasOlder: false, liveCursor: cursor,
      items: [
        { itemId: "orca:t3-first", body: { kind: "status",
          text: (sameAgent ? "Pi" : "Codex") + " (private-instance-0) · m · high" } },
        word(0), ...(misplaced ? [word(1)] : []),
        sameAgent ? { itemId: "orca:t3-next", body: { kind: "status",
          text: "Pi (private-instance-1) · m · " + (wrongLabel ? "low" : "high") + " · new session" } }
        : { itemId: "orca:t3-next", body: { kind: "status", presentation: "harness-switched",
          text: "Switched from Codex to Pi (private-instance-1) · m · high",
          harnessSwitch: { fromAgent: change ? "claude" : "codex", toAgent: "pi", toModel: "m" } } },
        ...(!misplaced ? [word(1)] : []),
      ] } }),
  } as unknown as OrcaConnection;
  const currentOptions = async () => ({ model: "m", effort: change ? "low" : "high" });
  return auditLinks(links, from, target, { transcript }, { connection, currentOptions });
}

test("native audit compares the original words before portable labels and omits their content and ids", async () => {
  const same = await check(false);
  assert.deepEqual([same.native, same.matched, same.messages, same.multiHarness, same.switches], [1, 1, 2, 1, 1]);
  assert.deepEqual(same.details[0]?.runs.map((r) => r.session), [1, 2]);
  assert.doesNotMatch(JSON.stringify(same), /private/);
  const changed = await check(true);
  assert.equal(changed.matched, 0);
  const row = changed.details[0]!;
  assert.ok("differences" in row);
  assert.deepEqual(row.differences, ["effort", "messages", "switches"]);
});

test("audit catches a switch displaced by one message even when every word and agent matches", async () => {
  const report = await check(false, true);
  const row = report.details[0]!;
  assert.ok("differences" in row);
  assert.deepEqual(row.differences, ["switchPositions", "selectionLabels"]);
  assert.deepEqual(row.unmatchedSegments, [2]);
  assert.deepEqual(row.switchAfter, [1]);
  assert.deepEqual(row.orcaSwitchAfter, [2]);
  assert.deepEqual(row.runs.map((run) => [run.firstMessage, run.lastMessage]), [[1, 1], [2, 2]]);
});

test("audit checks the displayed effort after a session change inside the same harness", async () => {
  const same = await check(false, false, true);
  assert.deepEqual([same.matched, same.switches, same.sameHarnessChanges, same.segments], [1, 0, 1, 2]);
  const row = (await check(false, false, true, true)).details[0]!;
  assert.ok("differences" in row);
  assert.deepEqual(row.differences, ["selectionLabels"]);
  assert.deepEqual(row.unmatchedSegments, [2]);
  assert.doesNotMatch(JSON.stringify(row), /private/);
});

test("profile and session changes are distinguishable without exposing account names", () => {
  const first = source.threads[0]!.runs![0]!;
  const view = describeRuns([first, { ...first, instanceId: "private-other", session: 1 },
    { ...first, session: 2 }, first]);
  assert.deepEqual(view.map((r) => r.instance), [1, 2, 1, 1]);
  assert.deepEqual(view.map((r) => r.session), [1, 2, 3, 1]);
  assert.doesNotMatch(JSON.stringify(view), /private/);
});

test("a missing or unclaimed chat is never mistaken for a verified match", async () => {
  const unverified = structuredClone(links);
  unverified.threads.push({ ...unverified.threads[0]!, history: undefined });
  const report = await auditLinks(unverified, source, { ...target, sessions: [] },
    { transcript: async () => { throw Error("must not read"); } },
    { connection: {} as OrcaConnection, currentOptions: async () => undefined });
  assert.equal(report.matched, 0);
  assert.deepEqual(report.details.map((row) => row.state), ["missing", "not-inspected"]);
});

test("a source removed from T3 is reported separately from missing Orca history", async () => {
  const connection = { call: async () => ({ page: {
    items: [], window: {}, hasOlder: false, liveCursor: cursor,
  } }) } as unknown as OrcaConnection;
  const report = await auditLinks(links, { ...source, threads: [] }, target,
    { transcript: async () => { throw Error("the source is not available"); } },
    { connection, currentOptions: async () => undefined });
  const row = report.details[0]!;
  assert.deepEqual([report.matched, report.orcaOnly, row.state], [0, 1, "orca-only"]);
  assert.ok("retainedRevision" in row && row.retainedRevision);
});

test("the parent item, native backlink and side-chat marker are checked independently", async () => {
  const fork = { parentThreadId: "t", sideChat: true, sourceRunId: "private-run", sourceOrdinal: 3 };
  const from = structuredClone(source);
  from.threads[0]!.runs = [];
  from.threads.unshift({ ...from.threads[0]!, id: "private-child", fork });
  const into = structuredClone(target);
  into.sessions.push({ ...into.sessions[0]!, id: "private-other", chatId: "private-tab" });
  const listed = structuredClone(links);
  listed.threads.unshift({ ...listed.threads[0]!, t3: "private-child", chatId: "private-tab",
    session: "private-other", history: { cursor, chatId: "private-tab", seen: at },
    fork: { ...fork, chatId: "private-tab", workspaceId: "w", parentChatId: "c",
      sourceMessage: 1, sourceItemId: "private-word", childBoundary: { kind: "start" }, inheritedMessages: 0 } });
  const item = (text: string) => ({ itemId: "private-" + text, observedAt: Date.parse(at),
    body: { kind: "message", role: "user", blocks: [{ type: "text", text }] } });
  const words = (isChild: boolean) => isChild ? ["side"] : ["word", "later"];
  const check = async (parent: string, label: string, continued = false) => {
    const connection = { call: async (_: string, { sessionId }: { sessionId: string }) => {
      const child = sessionId !== "c";
      const markers = child ? [
        { itemId: "native", body: { kind: "status", presentation: "forked-from", forkedFrom: { sessionId: parent } } },
        { itemId: forkMarker("private-child"), body: { kind: "status", text: label } },
      ] : [];
      return { page: { window: {}, liveCursor: cursor,
        items: [...markers, ...words(child).map(item), ...(child && continued ? [item("new")] : [])] } };
    } } as unknown as OrcaConnection;
    return auditLinks(listed, from, into, {
      transcript: async (id) => words(id !== "t").map((text) => ({
        item: { type: "user_message", runId: "private-" + (text === "word" ? "run" : text), updatedAt: at, text },
      })),
    }, { connection, currentOptions: async () => ({ model: "m", effort: "high" }) });
  };
  const good = await check("c", forkLabel(fork, 1));
  assert.deepEqual([good.matched, good.linkedParents, good.anchored], [2, 1, 1]);
  assert.doesNotMatch(JSON.stringify(good), /private/);
  const continued = await check("c", forkLabel(fork, 1), true);
  assert.deepEqual([continued.matched, continued.linkedParents, continued.anchored], [1, 1, 1]);
  listed.threads[0]!.fork!.sourceItemId = "private-later";
  const row = (await check("wrong", "T3 侧聊")).details[0]!;
  assert.ok("differences" in row);
  assert.deepEqual(row.differences, ["forkBoundary", "forkParent", "forkSourcePosition"]);
});
