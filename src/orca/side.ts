// Orca models a side chat as a fork plus a horizontal tab split. Session ids, tab ids
// and tab group ids are distinct. Resolve them again after every change of layout.
import { describeFork } from "../forks.ts";
import type { Links } from "../model.ts";
import { errorMessage, mapLimit, sleep, UserError } from "../util/misc.ts";
import type { OrcaConnection } from "./connection.ts";
import { readChat } from "./history.ts";

type Layout =
  | { type: "leaf"; groupId: string }
  | { type: "split"; direction: "horizontal" | "vertical"; first: Layout; second: Layout };

interface Snapshot {
  worktree: string;
  tabs: { id: string; type: string; sessionId?: string }[];
  tabGroups?: { id: string; tabOrder: string[]; activeTabId?: string | null }[];
  tabGroupLayout?: Layout;
}

export function rightOf(tree: Layout, group: string): string | undefined {
  if (tree.type === "leaf") return;
  const contains = (node: Layout): boolean => node.type === "leaf"
    ? node.groupId === group : contains(node.first) || contains(node.second);
  if (!contains(tree.first)) return rightOf(tree.second, group);
  const nearer = rightOf(tree.first, group);
  if (nearer || tree.direction !== "horizontal") return nearer;
  let right = tree.second;
  while (right.type === "split") right = right.first;
  return right.groupId;
}

function pairs(links: Links) {
  const byThread = new Map(links.threads.map((link) => [link.t3, link]));
  return links.threads.flatMap((child) => {
    const fork = child.fork;
    if (!fork?.sideChat || child.chatId !== fork.chatId) return [];
    const parent = byThread.get(fork.parentThreadId);
    const parentId = parent && parent.chatId !== child.chatId && parent.chatId === fork.parentChatId
      ? parent.chatId : undefined;
    return [{
      child: fork.chatId, parent: parentId, workspace: fork.workspaceId, parentWorkspace: fork.parentWorkspaceId,
      row: {
        ...describeFork(child.t3, fork), sourceMessage: fork.sourceMessage,
        title: child.title, parentTitle: parent?.title ?? fork.parentTitle ?? null,
      },
    }];
  });
}
type Pair = ReturnType<typeof pairs>[number];

function locate(frame: Snapshot, id: string) {
  const matches = frame.tabs.flatMap((tab) => {
    if (tab.type !== "agent-session" || tab.sessionId !== id) return [];
    const group = frame.tabGroups?.find((g) => g.tabOrder.includes(tab.id));
    return [{ tab, group }];
  });
  if (matches.length > 1) throw new UserError("More than one open tab for this chat. Kept the layout.");
  return matches[0];
}

function placement(frame: Snapshot | Error | undefined, pair: Pair) {
  if (!pair.parent) return { layout: "pending" };
  if (pair.parentWorkspace && pair.parentWorkspace !== pair.workspace) return { layout: "different-workspaces" };
  if (frame instanceof Error) throw frame;
  if (!frame || frame.worktree !== pair.workspace) throw new UserError("Could not verify the Orca workspace.");
  const child = locate(frame, pair.child);
  const parent = locate(frame, pair.parent);
  if (!child || !parent) return { layout: "closed" };
  const tree = frame.tabGroupLayout;
  if (!tree || !parent.group || !child.group) return { layout: "unknown" };
  const right = rightOf(tree, parent.group.id);
  const layout = right === child.group.id ? "parallel" :
    parent.group.id === child.group.id ? "together" : "separate";
  const visible = parent.tab.id === parent.group.activeTabId && child.tab.id === child.group.activeTabId;
  return { layout, visible, worktree: "id:" + frame.worktree, tabId: child.tab.id,
    targetGroupId: right ?? parent.group.id, split: !right };
}

// A global tab scan can stall on a repository the user has removed. Query only
// workspaces that actually own a pair and isolate failures to that workspace.
const tabs = (c: OrcaConnection, id: string) =>
  c.call<Snapshot>("session.tabs.list", { worktree: "id:" + id });

async function snapshots(c: OrcaConnection, list: Pair[]) {
  const ids = new Set(list.flatMap((p) => p.parent ? [p.workspace] : []));
  const frames = new Map<string, Snapshot | Error>();
  await mapLimit([...ids], 4, async (id) => {
    try { frames.set(id, await tabs(c, id)); }
    catch (error) { frames.set(id, new Error(errorMessage(error))); }
  });
  return frames;
}

// Link creation order can differ from the user's tab order. Each move appends to the
// destination, so move the original left-to-right sequence within each workspace.
function inTabOrder(list: Pair[], frames: Map<string, Snapshot | Error>) {
  const positions = new Map<string, number>();
  for (const frame of frames.values()) {
    if (frame instanceof Error) continue;
    const ids = new Map(frame.tabs.map((tab) => [tab.id, tab.sessionId]));
    for (const group of frame.tabGroups ?? []) {
      for (const id of group.tabOrder) {
        const sessionId = ids.get(id);
        if (sessionId) positions.set(sessionId, positions.size);
      }
    }
  }
  const index = (pair: Pair) => positions.get(pair.child) ?? positions.size;
  return list.toSorted((a, b) => index(a) - index(b));
}

async function reveal(c: OrcaConnection, sessionId: string) {
  const result = await c.call<{ ok: boolean; sessionId?: string }>("agentSession.reveal", { sessionId });
  if (!result.ok || result.sessionId !== sessionId) throw new Error("Orca could not reveal this chat.");
}

async function arrange(c: OrcaConnection, pair: Pair, explicit: boolean) {
  const parent = pair.parent;
  if (!parent) throw new UserError("The parent has not been migrated. Retry --native-history when it is idle.");
  // The saved link alone must never cause an unrelated tab to be moved.
  const { forks } = await readChat(c, pair.child, false);
  if (forks.length !== 1 || forks[0]?.sessionId !== parent || forks[0].missing) {
    throw new UserError("Orca does not confirm this chat's parent. Kept the layout.");
  }
  const current = () => tabs(c, pair.workspace);
  let frame = await current();
  if (explicit) {
    if (!locate(frame, parent)) await reveal(c, parent);
    if (!locate(frame, pair.child)) await reveal(c, pair.child);
    frame = await current();
  }
  const before = placement(frame, pair);
  if (!explicit && before.layout !== "together") return "kept";
  if (!before.worktree) throw new UserError("Both chats must be in the same Orca workspace.");
  if (before.layout !== "parallel") {
    const result = await c.call<{ moved: boolean }>("session.tabs.move", {
      worktree: before.worktree, tabId: before.tabId, targetGroupId: before.targetGroupId,
      ...(before.split ? { kind: "split", splitDirection: "right" } : { kind: "move-to-group" }),
    });
    if (!result.moved) throw new Error("Orca declined to move the side chat.");
  }
  // A move alone can leave the wrong parent selected. Only an explicit open changes focus.
  if (explicit) {
    await reveal(c, parent);
    await reveal(c, pair.child);
  }
  // The desktop renderer can publish its updated selection just after the RPC.
  let after = placement(await current(), pair);
  for (let attempt = 0; attempt < 8 && (after.layout !== "parallel" || (explicit && !after.visible)); attempt++) {
    await sleep(100);
    after = placement(await current(), pair);
  }
  if (after.layout !== "parallel") throw new Error("Orca did not retain the right-hand tab group.");
  if (explicit && !after.visible) throw new Error("Both chats are open, but Orca did not select the pair.");
  return explicit ? "opened" : "moved";
}

export interface SideOptions {
  key?: string;
  arrange?: boolean;
  dryRun?: boolean;
  /** During migration, only arrange newly established links. */
  only?: ReadonlySet<string>;
}

export async function sideChats(c: OrcaConnection, states: Links[], options: SideOptions = {}) {
  const { key, only, dryRun } = options;
  const list = states.flatMap(pairs).filter((p) =>
    (!only || only.has(p.child)) && (key === undefined || p.row.key === key));
  if (key !== undefined && list.length !== 1) throw new UserError("Unknown or ambiguous side chat key.");
  if (!list.length) return { chats: [], failed: 0 };
  const start = await snapshots(c, list);
  const changes = new Map<string, { action: string; error?: string }>();
  for (const pair of options.arrange ? inTabOrder(list, start) : list) {
    try {
      const { layout } = placement(start.get(pair.workspace), pair);
      const explicit = key !== undefined;
      if (!explicit && (!options.arrange || layout !== "together")) continue;
      if (explicit && layout === "pending") {
        throw new UserError("The parent has not been migrated. Retry --native-history when it is idle.");
      }
      if (explicit && layout === "different-workspaces") throw new UserError("The chats are in different workspaces.");
      const action = dryRun ? (explicit ? "would-open" : "would-move") : await arrange(c, pair, explicit);
      changes.set(pair.child, { action });
    } catch (error) {
      changes.set(pair.child, { action: "failed", error: errorMessage(error) });
    }
  }
  const end = !dryRun && changes.size ? await snapshots(c, list) : start;
  const chats = list.map((pair) => {
    let layout = "unknown", visible = false;
    try {
      const state = placement(end.get(pair.workspace), pair);
      layout = state.layout;
      visible = state.visible ?? false;
    } catch (error) {
      changes.set(pair.child, { action: "failed", error: errorMessage(error) });
    }
    return { ...pair.row, layout, visible, ...changes.get(pair.child) };
  });
  return { chats, failed: chats.filter((r) => r.error).length };
}
