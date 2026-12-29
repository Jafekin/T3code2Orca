import assert from "node:assert/strict";
import { test } from "node:test";

import { describeFork, forkKey, nativeFork } from "../src/forks.ts";
import type { Links, T3Thread, ThreadFork } from "../src/model.ts";
import type { OrcaConnection } from "../src/orca/connection.ts";
import { readChat } from "../src/orca/history.ts";
import { rightOf, sideChats } from "../src/orca/side.ts";
import { forkBoundary, journalItems } from "../src/orca/timeline.ts";
import { forkOf } from "../src/t3/api.ts";
import type { TranscriptItem } from "../src/t3/history.ts";

const parent = "private-parent";
const id = "private-child";
const root = "private-root";
const runId = parent + ":ordinal:4";
const lineage = { relationshipToParent: "fork", parentThreadId: parent, rootThreadId: root };
const forkedFrom = { type: "run", threadId: parent, runId };
const side: ThreadFork = { ...lineage, sideChat: true, sourceRunId: runId, sourceOrdinal: 4 };
const at = "2026-12-27T09:00:00Z";
const word = (text: string, visibility = "local"): TranscriptItem => ({
  visibility, item: { id: text, type: "user_message", text, updatedAt: at },
});
const divider: TranscriptItem = {
  visibility: "synthetic",
  item: { type: "fork", id: "here", targetThreadId: id, source: forkedFrom, updatedAt: at },
};

test("side identity is explicit, even for a nested fork or deleted parent", () => {
  const nested = forkOf({ id, lineage: { ...lineage, sideChatContextThreadId: "context" }, forkedFrom }, {});
  assert.ok(nested);
  assert.equal(nested.sideChat, false);
  assert.equal(nested.sideChatContextThreadId, "context");
  assert.equal(nested.parentThreadId, parent);
  assert.equal(nested.sourceRunId, runId);
  assert.equal(nested.sourceOrdinal, 4);
  const summary = describeFork(id, nested);
  assert.equal(summary.root, forkKey(root));
  assert.equal(summary.parent, forkKey(parent));
  assert.doesNotMatch(JSON.stringify(summary), /private|ordinal/);
  assert.equal(forkOf({ id, lineage: { ...lineage, relationshipToParent: "subagent", sideChat: true } }, {}), undefined);
  assert.equal(forkOf({ id, lineage: { ...lineage, parentThreadId: id } }, {}), undefined);
  assert.equal(forkOf({ id, lineage, forkedFrom: { ...forkedFrom, threadId: root } }, {})?.sourceRunId, null);
});

test("a context-only side chat has no fabricated source turn and no inherited messages", () => {
  const fork = forkOf({ id, lineage: { ...lineage, sideChat: true }, forkedFrom: null }, {})!;
  const items = journalItems({ id, fork } as T3Thread, [word("local")]);
  assert.deepEqual(items.map((i) => i.body.kind), ["status", "message"]);
  assert.equal(fork.sourceRunId, null);
  assert.equal(fork.sourceOrdinal, undefined);
  assert.match(JSON.stringify(items[0]?.body), /侧聊.*未指定轮次/);
  const boundary = forkBoundary(id, items);
  assert.deepEqual(boundary, { inheritedMessages: 0, childBoundary: { kind: "start" } });
  const record = { ...fork, ...boundary, chatId: "child", workspaceId: "w" };
  assert.equal(nativeFork(record), undefined);
  assert.deepEqual(nativeFork({ ...record, parentChatId: "parent" }),
    { sessionId: "parent", plainName: true, childBoundary: { kind: "start" } });
});

test("only the direct child's synthetic divider marks the end of inherited history", () => {
  const branch = { id, fork: { ...side, sideChat: false } } as T3Thread;
  const inherited = { visibility: "inherited",
    item: { ...divider.item, id: "earlier", targetThreadId: parent, source: { ...forkedFrom, threadId: root } } };
  const rows = [word("a", "inherited"), inherited, word("b", "inherited"), divider, word("own")];
  const items = journalItems(branch, rows, undefined, 9);
  assert.deepEqual(forkBoundary(id, items), {
    childBoundary: { kind: "item", itemId: "orca:" + items[2]!.identity.clientMessageId },
    inheritedMessages: 2,
  });
  assert.match(JSON.stringify(items[3]?.body), /分叉.*第 4 轮.*第 9 条/);
  assert.equal(items.filter((r) => r.body.kind === "message").length, 3);
  assert.throws(() => journalItems(branch, rows.filter((r) => r !== divider)), /divider/);
  assert.throws(() => journalItems(branch, [...rows, divider]), /divider/);
  assert.throws(() => journalItems({ ...branch, fork: { ...side, parentThreadId: root } }, rows), /divider/);
});

test("a synthesized Orca parent link has a page-independent offset and adds no words", async () => {
  const msg = (n: number) => ({ itemId: "item" + n, observedAt: n,
    body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: String(n) }] } });
  const marker = { itemId: "native", body: { kind: "status", presentation: "forked-from",
    forkedFrom: { sessionId: parent } } };
  const cursor = { epoch: "c", sequence: 3 };
  const pages = [[msg(3), marker, msg(4)], [msg(1), msg(2)]];
  const c = { call: async () => ({ page: { items: pages.shift(), hasOlder: pages.length > 0,
    window: { nextCursor: cursor }, liveCursor: cursor } }) } as unknown as OrcaConnection;
  const result = await readChat(c, "c", true);
  assert.deepEqual(result.forks, [{ sessionId: parent, offset: 3, missing: false }]);
  assert.deepEqual(result.wordIds, ["item1", "item2", "item3", "item4"]);
  assert.equal(result.markers.length, 0);
});

const leaf = (groupId: string) => ({ type: "leaf" as const, groupId });
const split = (first: Parameters<typeof rightOf>[0], second: Parameters<typeof rightOf>[0],
  direction: "horizontal" | "vertical" = "horizontal") => ({ type: "split" as const, direction, first, second });

test("reuse the nearest right-hand group without flattening nested panes", () => {
  const tree = split(split(leaf("a"), leaf("b")), split(leaf("c"), leaf("d"), "vertical"));
  assert.equal(rightOf(tree, "a"), "b");
  assert.equal(rightOf(tree, "b"), "c");
  assert.equal(rightOf(tree, "c"), undefined);
  assert.equal(rightOf(tree, "d"), undefined);
  assert.equal(rightOf(tree, "absent"), undefined);
});

const saved = {
  kind: "shared", agent: "codex", from: "t3", title: "same", pinned: null,
  pullRequest: null, orcaSeen: "", t3Seen: "",
} as const;
const state: Links = {
  projects: [], threads: [
    { ...saved, t3: parent, chatId: "p", session: "p" },
    ...["second", id, "closed", "ordinary"].map((key) => ({
      ...saved, t3: key, chatId: key, session: key, fork: {
        ...side, sideChat: key !== "ordinary", chatId: key, parentChatId: "p", workspaceId: "w",
        inheritedMessages: 0, childBoundary: { kind: "start" as const },
      },
    })),
  ],
};

function fakeRuntime(actualParent = "p") {
  const tabOrder = ["p", id, "ordinary", "second"].map((s) => "tab-" + s);
  const groups = [{ id: "left", tabOrder, activeTabId: "tab-p" }];
  const frame = {
    worktree: "w", tabGroupLayout: leaf("left") as Parameters<typeof rightOf>[0], tabGroups: groups,
    tabs: tabOrder.map((t) => ({ type: "agent-session", id: t, sessionId: t.slice(4) })),
  };
  const moves: string[] = [];
  const c = {
    call: async (method: string, params: Record<string, string>) => {
      if (method === "session.tabs.list" && params.worktree === "id:w") return structuredClone(frame);
      if (method === "agentSession.history") return { page: { window: {}, items: [
        { body: { kind: "status", presentation: "forked-from", forkedFrom: { sessionId: actualParent } } },
      ] } };
      if (method !== "session.tabs.move") throw Error("No automatic reveals or submissions");
      assert.equal(params.worktree, "id:w");
      const tab = params.tabId!;
      assert.ok(tabOrder.includes(tab));
      if (params.kind === "split") {
        assert.equal(params.targetGroupId, "left");
        assert.equal(params.splitDirection, "right");
        frame.tabGroupLayout = split(leaf("left"), leaf("right"));
        groups.push({ id: "right", tabOrder: [], activeTabId: tab });
      } else assert.equal(params.targetGroupId, "right");
      tabOrder.splice(tabOrder.indexOf(tab), 1);
      groups[1]!.tabOrder.push(tab);
      moves.push(params.kind!);
      return { moved: true };
    },
  } as unknown as OrcaConnection;
  return { c, groups, moves };
}

test("arrange only open side chats, keep other tabs, reuse the split and leave a repeat inert", async () => {
  const { c, groups, moves } = fakeRuntime();
  const flags = { arrange: true };
  const preview = await sideChats(c, [state], { ...flags, dryRun: true });
  assert.equal(preview.chats.length, 3);
  assert.deepEqual(moves, []);
  assert.equal(preview.chats.filter((r) => r.action === "would-move").length, 2);
  const result = await sideChats(c, [state], flags);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.chats.map((r) => r.layout), ["parallel", "parallel", "closed"]);
  assert.deepEqual(groups.map((g) => g.tabOrder), [["tab-p", "tab-ordinary"], ["tab-" + id, "tab-second"]]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  await sideChats(c, [state], flags);
  assert.deepEqual(moves, ["split", "move-to-group"]);
});

test("a missing or different parent, even with identical titles, cannot trigger a move", async () => {
  const { c, moves } = fakeRuntime("ordinary");
  const result = await sideChats(c, [state], { arrange: true });
  assert.equal(result.failed, 2);
  await assert.rejects(sideChats(c, [state, state], { key: forkKey(id) }), /ambiguous/);
  await assert.rejects(sideChats(c, [state], { key: "unknown" }), /Unknown/);
  assert.deepEqual(moves, []);
});
