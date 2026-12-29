import assert from "node:assert/strict";
import { test } from "node:test";

import { nativeOf, T3Api } from "../src/t3/api.ts";
import { T3HttpError, type T3Connection } from "../src/t3/connection.ts";

const providerThread = (id: string, driver: string, nativeId: string | null, updatedAt: string) => ({
  id,
  driver,
  ownerNodeId: null,
  updatedAt,
  nativeThreadRef: { nativeId },
});

const runs = (...threads: string[]) =>
  threads.map((providerThreadId, index) => ({ ordinal: index + 1, providerThreadId }));

test("a thread's agent session, whichever provider thread names it", () => {
  const found = nativeOf(
    {
      thread: { activeProviderThreadId: "real" },
      providerThreads: [
        // The placeholder from before the agent answered, then the real one.
        providerThread("placeholder", "antigravity", "conversation", "2026-12-22T09:00:59Z"),
        providerThread("real", "antigravity", "conversation", "2026-12-22T09:23:19Z"),
      ],
      runs: runs("real", "real"),
    },
    "antigravity",
  );
  assert.deepEqual(found, {
    driver: "antigravity",
    id: "conversation",
    mixed: false,
    conversations: [{ driver: "antigravity", nativeId: "conversation" }],
  });
});

test("a thread that switched agents is mixed, its sessions in the order it used them", () => {
  const antigravity = providerThread("a", "antigravity", "first", "2026-12-22T09:23:19Z");
  const claude = providerThread("c", "claudeAgent", "second", "2026-12-22T16:47:47Z");
  const switched = nativeOf(
    {
      thread: { activeProviderThreadId: "c" },
      providerThreads: [claude, antigravity],
      runs: runs("a", "c", "c"),
    },
    "claudeAgent",
  );
  assert.deepEqual(switched, {
    driver: "claudeAgent",
    id: "second",
    mixed: true,
    conversations: [
      { driver: "antigravity", nativeId: "first" },
      { driver: "claudeAgent", nativeId: "second" },
    ],
  });
  // Back to the first agent: the turns in between are a summary to it.
  const back = nativeOf(
    {
      thread: { activeProviderThreadId: "a" },
      providerThreads: [claude, antigravity],
      runs: runs("a", "c", "a"),
    },
    "antigravity",
  );
  assert.deepEqual([back.id, back.mixed], ["first", true]);
});

test("a thread without a session of its agent, or without turns", () => {
  assert.deepEqual(
    nativeOf({ thread: { activeProviderThreadId: null }, providerThreads: [] }, "codex"),
    { driver: "codex", id: null, mixed: false, conversations: [] },
  );
});

test("a stale active handle left by a rollback does not win over the last visible session", () => {
  const kept = providerThread("kept", "codex", "current", "2026-12-22T09:00:00Z");
  const old = providerThread("stale", "pi", "rolled", "2026-12-22T10:00:00Z");
  const view = nativeOf({
    thread: { activeProviderThreadId: old.id },
    providerThreads: [kept, old],
    runs: [{ ordinal: 1, providerThreadId: "kept" },
      { ordinal: 2, providerThreadId: "stale", status: "rolled_back" }],
  }, "pi");
  assert.equal(view.driver, "codex");
  assert.equal(view.id, "current");
  assert.equal(view.mixed, false);
  assert.equal(view.conversations.length, 2);
});

test("read oversized histories oldest first, reject a cursor loop and propagate unrelated errors", async () => {
  const item = (id: string) => ({ item: { id, type: "user_message", text: id,
    updatedAt: "2026-01-01T00:00:00Z" } });
  const api = (repeat: boolean, status = 400) => new T3Api({
    get: async (path: string) => {
      if (path.endsWith("/transcript")) throw new T3HttpError(status, path, "unavailable");
      if (path.endsWith("/bounded")) return { projection: { visibleTurnItems: [item("3")] },
        historyCursor: "a/b?" };
      if (path.endsWith("cursor=a%2Fb%3F")) return { items: [item("2")], nextCursor: "last" };
      assert.match(path, /cursor=last$/);
      return { items: [item("1")], nextCursor: repeat ? "a/b?" : null };
    },
  } as unknown as T3Connection);
  const rows = await api(false).transcript("session");
  assert.deepEqual(rows.map((r) => r.item.id), ["1", "2", "3"]);
  await assert.rejects(api(true).transcript("session"), /repeated a history cursor/);
  await assert.rejects(api(false, 503).transcript("session"), /503/);
});

test("check a batch at publication and keep archived, missing or busy chats out of deletion", async () => {
  const when = "2026-01-01T00:00:00Z";
  const row = { id: "one", latestRunId: null, status: "idle", updatedAt: when };
  const other = { ...row, id: "old", archivedAt: when };
  const api = new T3Api({ get: async () => ({ threads: [row], archivedThreads: [other] }) } as unknown as T3Connection);
  await api.assertUnchanged([row, other]);
  assert.equal(await api.isUnused(row.id), true);
  assert.equal(await api.isUnused(other.id), false);
  assert.equal(await api.isUnused("gone"), false);
  await assert.rejects(api.assertUnchanged([{ id: "gone", updatedAt: when }]), /changed/);
  await assert.rejects(api.assertUnchanged([{ id: row.id, updatedAt: "yesterday" }]), /changed/);
  row.status = "queued";
  assert.equal(await api.isUnused(row.id), false);
  await assert.rejects(api.assertUnchanged([row]), /changed/);
});

test("the same welcome import key is used for a Pi file path and its native id", async () => {
  const id = "00000000-0000-0000-0000-000000000001";
  const threads = ["import:pi:/session/time_" + id + ".jsonl", "import:claudeAgent:c", "ordinary"]
    .map((id) => ({ id, latestRunId: null, settledOverride: "settled" }));
  const api = new T3Api({ get: async () => ({ threads }) } as unknown as T3Connection);
  const imports = await api.importedThreads();
  assert.deepEqual([...imports.keys()], ["pi:" + id, "claude:c"]);
});
