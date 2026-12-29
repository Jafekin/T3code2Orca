// Reconstruct only displayable history. These are journal entries, never agent submissions,
// live tool invocations, approvals or pending questions.
import { agentName } from "../agents.ts";
import { forkLabel } from "../forks.ts";
import type { HarnessRun, HarnessSwitch, LinkedFork, T3Thread } from "../model.ts";
import {
  agentOfRun, runLabel, sameSelection, wordsOf, type TranscriptItem,
} from "../t3/history.ts";
import { sha256 } from "../util/misc.ts";

interface Output {
  head: string;
  byteLength: number;
  digest: string;
  truncated: boolean;
}

interface LegacyBlock {
  type: "tool-call" | "tool-result";
  name?: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
  callId?: string;
}

export type Body =
  | { kind: "message"; role: "user" | "assistant"; blocks: { type: "text"; text: string }[];
      state?: string; completedAt?: number }
  | { kind: "message"; role: "assistant" | "tool"; blocks: LegacyBlock[] }
  | { kind: "status"; text: string; presentation?: string; harnessSwitch?: HarnessSwitch; compaction?: object }
  | { kind: "tool-call"; name: string; state: string; endedAs?: string; input?: unknown; output?: Output }
  | { kind: "diff"; path: string; paths?: string[]; patch: Output }
  | {
      kind: "turn"; turnId: string; userItemId?: string; state: string; outcome: string;
      startedAt: number; completedAt: number; durationMs: number;
    };

export interface JournalItem {
  identity: { provider: "orca"; clientMessageId: string };
  body: Body;
  observedAt: number;
  turnScope: { kind: "thread" } | { kind: "turn"; turnItemId: string };
}

export type KeepOutput = (digest: string, text: string) => string;

// Orca caps saved tool output at 64 KiB, independently of the compression threshold.
// Keep both ends and a reference to the full local copy. Cut only at UTF-8 boundaries.
const PREVIEW_BYTES = 64 * 1024;
function preview(value: unknown, keep?: KeepOutput): Output {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const byteLength = Buffer.byteLength(text);
  const digest = sha256(text);
  const truncated = byteLength > PREVIEW_BYTES;
  if (!truncated) return { head: text, byteLength, truncated, digest };
  const file = keep?.(digest, text);
  const note = `\n… ${byteLength} bytes${file ? ` · Full output ${file}` : " in total"} …\n`;
  const half = Math.floor((PREVIEW_BYTES - Buffer.byteLength(note)) / 2);
  if (half < 1) throw new Error("The output path is too long.");
  const buf = Buffer.from(text);
  let tail = byteLength - half;
  while ((buf[tail]! & 0xc0) === 0x80) tail++;
  const first = new TextDecoder("utf8", { ignoreBOM: true }).decode(buf.subarray(0, half), { stream: true });
  return { head: first + note + buf.toString("utf8", tail), byteLength, truncated, digest };
}

const sensitive = (name?: string) =>
  /request[-_.]?secret|password[-_.]?manager|request[-_.]?credential/i.test(name ?? "");

function bodyOf(row: TranscriptItem, keep?: KeepOutput): Body | null {
  const i = row.item;
  const message = wordsOf(row);
  if (message) {
    const completedAt = i.completedAt && Date.parse(i.completedAt);
    return {
      kind: "message", role: message.role, blocks: [{ type: "text", text: message.text }],
      ...(i.status === "cancelled" ? { state: "cancelled" } : {}),
      ...(completedAt ? { completedAt } : {}),
    };
  }
  const tool = (name: string, input: unknown, output?: unknown): Body => {
    const stopped = i.status === "interrupted" || i.status === "cancelled";
    const failed = stopped || i.status === "failed" || i.toolNonExecutionKind ||
      (i.exitCode != null && i.exitCode !== 0);
    const bounded = input == null ? null : preview(input, keep);
    return {
      kind: "tool-call", name, state: failed ? "failed" : "completed",
      ...(stopped || i.toolNonExecutionKind ? { endedAs: i.toolNonExecutionKind ?? i.status } : {}),
      input: bounded?.truncated ? { preview: bounded } : input,
      ...(output == null ? {} : { output: preview(output, keep) }),
    };
  };
  switch (i.type) {
    case "command_execution":
      return tool("Bash", { command: i.input, exitCode: i.exitCode }, i.output);
    case "dynamic_tool":
      if (sensitive(i.toolName)) return null;
      return tool(i.toolName || i.title || "Tool", i.input, i.output);
    case "file_search":
      return tool("Search", { pattern: i.pattern }, i.results);
    case "web_search":
      return tool("WebSearch", { patterns: i.patterns }, i.results);
    case "file_change": {
      const paths = i.changes?.flatMap((change) => change.path ? [change.path] : []) ?? [];
      const path = i.fileName || paths[0];
      if (path && i.diffStr && (!i.status || i.status === "completed")) {
        return { kind: "diff", path, patch: preview(i.diffStr, keep), ...(paths.length > 1 ? { paths } : {}) };
      }
      return tool("Edit", {
        file_path: i.fileName, operation: i.operation, changes: i.changes,
        old_string: i.oldStr, new_string: i.newStr, patch: i.diffStr,
      });
    }
    case "user_input_request":
      return tool("AskUserQuestion", { questions: i.questions }, i.questionAnswer?.answers);
    case "subagent":
      return tool("Agent", { agent: i.driver, prompt: i.prompt }, i.result);
    case "todo_list":
      return tool("TodoWrite", { todos: i.steps });
    case "error":
      return { kind: "status", text: i.failure?.message || i.title || "Turn failed" };
    case "system_notice":
    case "run_interrupt_result":
      return { kind: "status", text: i.message || i.title || "Turn interrupted" };
    case "notification":
      return { kind: "status", text: i.summary || i.title || "Notification" };
    case "compaction":
      return {
        kind: "status", text: "Context compacted", presentation: "compaction",
        compaction: {
          ...(i.beforeTokenCount ? { tokensBefore: i.beforeTokenCount } : {}),
          ...(i.afterTokenCount ? { tokensAfter: i.afterTokenCount } : {}),
        },
      };
    case "fork":
      return { kind: "status", text: "Forked in T3 Code" };
    default:
      // In particular, no reasoning, secret requests, credentials or context-handoff summaries.
      return null;
  }
}

export function selection(run: HarnessRun, previous?: HarnessRun): Extract<Body, { kind: "status" }> {
  const fromAgent = previous && agentOfRun(previous);
  const toAgent = agentOfRun(run);
  if (fromAgent && fromAgent !== toAgent) {
    return {
      kind: "status", presentation: "harness-switched",
      text: `Switched from ${agentName(fromAgent)} to ${runLabel(run)}`,
      harnessSwitch: { fromAgent, toAgent, ...(run.model ? { toModel: run.model } : {}) },
    };
  }
  return { kind: "status", text: runLabel(run, previous) };
}

const clientId = (threadId: string, id: string) => `t3-${sha256(threadId + "\n" + id).slice(0, 32)}`;
export const turnIdOf = (runId: string) => `t3-${sha256(runId).slice(0, 32)}`;
export const forkMarker = (threadId: string) => `orca:${clientId(threadId, "fork")}`;

export function forkBoundary(threadId: string, items: JournalItem[]): Pick<LinkedFork, "inheritedMessages" | "childBoundary"> {
  const marker = forkMarker(threadId);
  const index = items.findIndex((i) => "orca:" + i.identity.clientMessageId === marker);
  if (index < 0) throw new Error("Could not locate the child's fork divider.");
  const before = items[index - 1];
  return {
    inheritedMessages: items.slice(0, index).filter(({ body }) => body.kind === "message").length,
    childBoundary: before ? { kind: "item", itemId: "orca:" + before.identity.clientMessageId } : { kind: "start" },
  };
}

export function journalItems(
  thread: T3Thread, rows: TranscriptItem[], keep?: KeepOutput, sourceMessage?: number,
): JournalItem[] {
  const runs = new Map(thread.runs?.map((r) => [r.id, r]));
  const fork = thread.fork;
  const dividers = fork ? rows.filter(({ item, visibility }) => item.type === "fork" &&
    visibility === "synthetic" && item.targetThreadId === thread.id) : [];
  const divider = dividers[0];
  if (fork) {
    const source = divider?.item.source;
    if (dividers.length > 1 || (source && (source.threadId !== fork.parentThreadId ||
        (source.runId ?? null) !== fork.sourceRunId)) ||
        (!divider && (!fork.sideChat || rows.some((r) => r.visibility === "inherited")))) {
      throw new Error("T3 Code's fork divider disagrees with the direct parent. Kept the previous history.");
    }
  }
  const items: JournalItem[] = [];
  const starts = new Map<string, string>();
  const userRuns = new Set(rows.flatMap(({ item }) =>
    item.runId && item.type === "user_message" && wordsOf({ item }) ? [item.runId] : []));
  const seen = new Set<string>();
  let previous: HarnessRun | undefined;
  const push = (id: string, body: Body, at: number, turnItemId?: string) => {
    const clientMessageId = clientId(thread.id, id);
    items.push({
      identity: { provider: "orca", clientMessageId }, body, observedAt: at,
      turnScope: turnItemId ? { kind: "turn", turnItemId } : { kind: "thread" },
    });
    return `orca:${clientMessageId}`;
  };
  for (const [index, row] of rows.entries()) {
    const { item } = row;
    const run = item.runId ? runs.get(item.runId) : undefined;
    if (run?.status === "rolled_back") continue;
    const body = bodyOf(row, keep);
    if (!body) continue;
    const key = `${row.sourceThreadId ?? thread.id}/${row.sourceItemId ?? item.id ?? index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const at = Date.parse(item.startedAt ?? item.updatedAt);
    if (!Number.isFinite(at)) throw new Error("Invalid timestamp in T3 Code history.");
    if (fork && (row === divider || (!divider && !items.length))) {
      push("fork", { kind: "status", text: forkLabel(fork, sourceMessage) }, at);
      if (row === divider) continue;
    }
    if (run && (!previous || !sameSelection(previous, run))) {
      push(`label/${key}`, selection(run, previous), at);
      previous = run;
    }
    const itemId = push(`item/${key}`, body, at, run && starts.get(run.id));
    const user = body.kind === "message" && body.role === "user";
    // Notifications can trigger a complete run without a user prompt. Orca supports an
    // unanchored turn for these. Never make up a prompt on behalf of the user.
    if (!run || starts.has(run.id) || (!user && userRuns.has(run.id))) continue;
    const start = run.startedAt ? Date.parse(run.startedAt) : at;
    const end = run.completedAt && Date.parse(run.completedAt);
    if (!end || !Number.isFinite(start)) continue;
    const success = run.status === "completed";
    const state = success ? "completed" : run.status === "failed" ? "failed" : "interrupted";
    const turnId = turnIdOf(run.id);
    const marker = push(`turn/${key}`, {
      kind: "turn", turnId, state, outcome: success ? "success" : state,
      ...(user ? { userItemId: itemId } : {}),
      startedAt: start, completedAt: end, durationMs: Math.max(0, end - start),
    }, start);
    starts.set(run.id, marker);
  }
  if (!items.some(({ body }) => body.kind === "message")) {
    throw new Error("T3 Code has no visible messages. Kept the agent's own history.");
  }
  return items;
}

/** A T3 welcome import contains words but no run objects. Its native chat may start after
 * a compaction, or have more tool events than T3 kept. Keep only passive tool details from
 * that chat, merged by time. Never re-import native prompts, reasoning or interactive cards. */
export function withImportedTools(
  threadId: string,
  words: JournalItem[],
  adopted: { body: Body; observedAt: number }[],
  originals: ReadonlyMap<string, string> = new Map(),
  keep?: KeepOutput,
): JournalItem[] {
  const details: JournalItem[] = [];
  let hideResult = false;
  const recover = (output: Output): Output => {
    const text = output.truncated && originals.get(output.digest);
    return text && Buffer.byteLength(text) === output.byteLength && sha256(text) === output.digest
      ? preview(text, keep) : output;
  };
  for (const { body, observedAt } of adopted) {
    let detail: Body;
    if (body.kind === "tool-call") {
      hideResult = sensitive(body.name);
      if (hideResult || !["completed", "failed"].includes(body.state)) continue;
      detail = body.output ? { ...body, output: recover(body.output) } : body;
    } else if (body.kind === "diff") {
      detail = { ...body, patch: recover(body.patch) };
    } else if (body.kind === "message" && (body.role === "assistant" || body.role === "tool")) {
      const blocks = body.blocks.filter((block): block is LegacyBlock => {
        if (block.type === "tool-call") hideResult = sensitive(block.name);
        return !hideResult && (block.type === "tool-call" || block.type === "tool-result");
      }) as LegacyBlock[];
      if (!blocks.length) continue;
      detail = { kind: "message", role: body.role, blocks };
    } else continue;
    const id = sha256(`${threadId}\nimport-tool/${details.length}`).slice(0, 32);
    details.push({
      identity: { provider: "orca", clientMessageId: `t3-${id}` }, body: detail,
      observedAt, turnScope: { kind: "thread" },
    });
  }
  // Keep each source's order even when two provider timestamps coincide or run backwards.
  const result: JournalItem[] = [];
  let j = 0;
  for (const word of words) {
    while (j < details.length && details[j]!.observedAt < word.observedAt) result.push(details[j++]!);
    result.push(word);
  }
  return result.concat(details.slice(j));
}
