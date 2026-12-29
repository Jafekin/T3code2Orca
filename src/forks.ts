import type { LinkedFork, ThreadFork } from "./model.ts";
import { sha256 } from "./util/misc.ts";

/** Stable across title changes, short enough to pass to the side command. */
export const forkKey = (threadId: string): string => sha256("t3-fork\n" + threadId).slice(0, 12);

export function sameSource(a: ThreadFork, b: ThreadFork): boolean {
  return a.parentThreadId === b.parentThreadId && a.rootThreadId === b.rootThreadId &&
    a.sideChat === b.sideChat && a.sideChatContextThreadId === b.sideChatContextThreadId &&
    a.sourceRunId === b.sourceRunId && a.sourceOrdinal === b.sourceOrdinal;
}

export function describeFork(threadId: string, fork: ThreadFork) {
  return {
    key: forkKey(threadId), parent: forkKey(fork.parentThreadId),
    root: fork.rootThreadId && forkKey(fork.rootThreadId),
    context: fork.sideChatContextThreadId && forkKey(fork.sideChatContextThreadId),
    kind: fork.sideChat ? "side" : "fork",
    anchor: fork.sourceRunId ? "run" : "thread", turn: fork.sourceOrdinal,
  };
}

export function forkLabel(fork: ThreadFork, sourceMessage?: number): string {
  const point = fork.sourceOrdinal ? `主对话第 ${fork.sourceOrdinal} 轮` :
    fork.sourceRunId ? "已记录来源轮次" : "仅记录主对话，未指定轮次";
  return [fork.sideChat ? "T3 侧聊" : "T3 分叉", point,
    sourceMessage && `第 ${sourceMessage} 条消息后`].filter(Boolean).join(" · ");
}

/** Only restore Orca's own backlink. "portable" would request a provider handoff. */
export function nativeFork(fork?: LinkedFork) {
  if (!fork?.parentChatId) return;
  return {
    sessionId: fork.parentChatId, ...(fork.sourceItemId ? { itemId: fork.sourceItemId } : {}),
    childBoundary: fork.childBoundary, plainName: true,
  };
}
