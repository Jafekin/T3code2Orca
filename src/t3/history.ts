// T3's visible transcript is the authority on ordering. A provider file can contain a context
// handoff, omit earlier runs, include a rolled-back run or contain only the local part of a fork.
import { agentName, conversationKey, orcaAgentOf } from "../agents.ts";
import { labeledMessages } from "../messages.ts";
import type { HarnessRun, Message, T3Thread } from "../model.ts";

export interface ModelSelection {
  instanceId?: string;
  model?: string;
  options?: { id: string; value: unknown }[];
}

interface ProviderThread {
  id: string;
  driver: string;
  providerInstanceId?: string;
  ownerNodeId: string | null;
  updatedAt: string;
  nativeThreadRef: { nativeId: string | null } | null;
}

export interface ThreadProjection {
  thread: { activeProviderThreadId: string | null };
  providerThreads: ProviderThread[];
  runs?: {
    id?: string;
    ordinal: number;
    providerThreadId: string | null;
    providerInstanceId?: string;
    modelSelection?: ModelSelection | null;
    status?: string;
    startedAt?: string | null;
    requestedAt?: string;
    completedAt?: string | null;
  }[];
  visibleTurnItems?: TranscriptItem[];
}

export interface TranscriptItem {
  sourceThreadId?: string | null;
  sourceItemId?: string | null;
  visibility?: string;
  item: {
    id?: string;
    targetThreadId?: string;
    source?: { type: string; threadId: string; runId?: string };
    runId?: string | null;
    providerThreadId?: string | null;
    modelSwitch?: { from: ModelSelection; to: ModelSelection } | null;
    fromModelSelections?: ModelSelection[];
    toProviderInstanceId?: string;
    toModel?: string;
    type: string;
    text?: string;
    startedAt?: string | null;
    updatedAt: string;
    completedAt?: string | null;
    attachments?: { name?: string }[];
    status?: string;
    title?: string | null;
    toolName?: string;
    toolNonExecutionKind?: string | null;
    input?: unknown;
    output?: unknown;
    exitCode?: number | null;
    fileName?: string;
    diffStr?: string;
    changes?: { path?: string; operation?: string }[];
    operation?: string;
    newStr?: string;
    oldStr?: string;
    pattern?: string;
    patterns?: string[];
    results?: unknown;
    failure?: { message?: string };
    beforeTokenCount?: number;
    afterTokenCount?: number;
    prompt?: string;
    result?: string;
    driver?: string;
    steps?: unknown[];
    message?: string;
    summary?: string;
    outcome?: string;
    questions?: { id: string; header?: string; question?: string }[];
    questionAnswer?: { answers?: Record<string, unknown> } | null;
  };
}

export const isEffortOption = (id: string): boolean =>
  ["reasoningEffort", "effort", "thinking", "thought_level"].includes(id);

export function effortOf(selection?: ModelSelection | null): string | null {
  const effort = selection?.options?.find(({ id }) => isEffortOption(id))?.value;
  return typeof effort === "string" && effort.trim() ? effort : null;
}

export interface NativeEntry {
  at: string;
  driver: string;
  id: string | null;
  mixed: boolean;
  conversations: T3Thread["conversations"];
  /** Absent in old caches. Never cache message or tool bodies. */
  runs?: HarnessRun[];
  ancestors?: Ancestor[];
}

interface Ancestor {
  threadId: string;
  runId: string;
  /** Only the provider selection, never a handoff summary or a raw provider handle. */
  fallback?: HarnessRun;
}

/** An orphaned fork still carries provider keys and before/after model selections. Use
 * those explicit records to identify inherited runs, without inventing a session, effort
 * or completion time. A surviving parent's actual run always takes precedence. */
function inheritedRuns(rows: TranscriptItem[], drivers: ReadonlyMap<string, string>): Ancestor[] {
  const ancestors = new Map<string, Ancestor>();
  const selected = new Map<string, ModelSelection>();
  const instances = new Map<string, string>();
  const lastByInstance = new Map<string, string>();
  const remember = (id: string | undefined, change: ModelSelection | undefined) => {
    if (!id || !change) return;
    const previous = selected.get(id);
    selected.set(id, { ...previous, ...change });
  };
  for (const { item, sourceThreadId, visibility } of rows) {
    const id = item.runId;
    if (!id) continue;
    const change = item.modelSwitch;
    const from = change ? [change.from] : item.type === "handoff" ? item.fromModelSelections : [];
    for (const before of from ?? []) {
      const previous = before.instanceId && lastByInstance.get(before.instanceId);
      if (previous !== id) remember(previous, before);
    }
    if (visibility !== "inherited" || !sourceThreadId) continue;
    const to = change?.to ?? (item.type === "handoff"
      ? { model: item.toModel, instanceId: item.toProviderInstanceId } : undefined);
    remember(id, to);
    const provider = /^provider-thread:provider:([^:]+):(?:provider-instance:([^:]+):)?native-thread:/
      .exec(item.providerThreadId ?? "");
    const instance = to?.instanceId ?? instances.get(id) ?? provider?.[2] ?? provider?.[1];
    if (instance) {
      instances.set(id, instance);
      lastByInstance.set(instance, id);
    }
    if (!wordsOf({ item }) || ancestors.has(id)) continue;
    ancestors.set(id, { threadId: sourceThreadId, runId: id });
  }
  let previous: HarnessRun | undefined;
  for (const ancestor of ancestors.values()) {
    const id = ancestor.runId;
    const hint = selected.get(id);
    const instanceId = hint?.instanceId ?? instances.get(id);
    if (!instanceId) continue;
    const match = /:ordinal:(\d+)$/.exec(id);
    const model = hint?.model ?? (previous?.instanceId === instanceId ? previous.model : null);
    previous = ancestor.fallback = {
      id, ordinal: match ? Number(match[1]) : (previous?.ordinal ?? 0) + 1,
      driver: drivers.get(instanceId) ?? instanceId, instanceId, model,
      effort: effortOf(hint), session: null, status: "inherited", inherited: true,
    };
  }
  return [...ancestors.values()];
}

const sessionKey = (driver: string, id: string) => conversationKey(orcaAgentOf(driver) ?? driver, id);

export function sessionsOf(
  projection: ThreadProjection,
  fallbackDriver: string,
  drivers: ReadonlyMap<string, string> = new Map(),
): Omit<NativeEntry, "at"> {
  const byId = new Map(projection.providerThreads.map((pt) => [pt.id, pt]));
  const own = projection.providerThreads
    .filter((pt) => pt.ownerNodeId == null && pt.nativeThreadRef?.nativeId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const activeId = projection.thread.activeProviderThreadId;
  const active = activeId && byId.get(activeId);
  const visible = projection.visibleTurnItems;
  const seen = new Set<string>();
  for (const { item, visibility } of visible ?? []) {
    if (!item.runId || !["user_message", "assistant_message"].includes(item.type)) continue;
    if (visibility !== "inherited") seen.add(item.runId);
  }

  const conversations: NativeEntry["conversations"] = [];
  const indices = new Map<string, number>();
  const index = (pt?: ProviderThread) => {
    const nativeId = pt?.nativeThreadRef?.nativeId;
    if (!pt || !nativeId) return null;
    const key = sessionKey(pt.driver, nativeId);
    if (!indices.has(key)) {
      indices.set(key, conversations.length);
      conversations.push({ driver: pt.driver, nativeId });
    }
    return indices.get(key)!;
  };
  const runs: HarnessRun[] = [];
  let last: ProviderThread | undefined;
  for (const run of [...(projection.runs ?? [])].sort((a, b) => a.ordinal - b.ordinal)) {
    if (run.status === "rolled_back" || (visible && run.id && !seen.has(run.id))) continue;
    const pt = run.providerThreadId ? byId.get(run.providerThreadId) : undefined;
    if (pt?.ownerNodeId != null) continue;
    const selection = run.modelSelection;
    const instanceId = selection?.instanceId ?? run.providerInstanceId ?? pt?.providerInstanceId;
    if (!pt && !instanceId) continue;
    const driver = pt?.driver ?? drivers.get(instanceId!) ?? instanceId!;
    runs.push({
      id: run.id ?? String(run.ordinal),
      ordinal: run.ordinal,
      driver,
      instanceId: instanceId ?? driver,
      model: selection?.model ?? null,
      effort: effortOf(selection),
      session: index(pt),
      status: run.status ?? "completed",
      startedAt: run.startedAt ?? run.requestedAt,
      completedAt: run.completedAt ?? undefined,
    });
    if (pt?.nativeThreadRef?.nativeId) last = pt;
  }
  // A provider can publish both a placeholder and the real thread. Prefer a visible run to
  // an unused placeholder, but keep every native id reserved against a later reverse import.
  const candidate = active && active.ownerNodeId == null && active.nativeThreadRef?.nativeId
    ? active : undefined;
  const activeWasUsed = candidate && indices.has(sessionKey(candidate.driver, candidate.nativeThreadRef!.nativeId!));
  const current = last && !activeWasUsed ? last : candidate ?? last ?? own[0];
  for (const pt of own) index(pt);
  const driver = current?.driver ?? runs.at(-1)?.driver ?? fallbackDriver;
  const id = current?.nativeThreadRef?.nativeId ?? null;
  const mixed = runs.some((run) =>
    run.driver !== driver || (run.session !== null && run.session !== index(current)),
  );
  const ancestors = visible?.some((v) => v.visibility === "inherited")
    ? inheritedRuns(visible, drivers) : [];
  return { driver, id, mixed, conversations, runs, ancestors };
}

/** Include just the parent runs visible at the fork point. Parents can have continued since. */
export function withAncestors(entry: NativeEntry, cache: Record<string, NativeEntry>): NativeEntry {
  if (!entry.ancestors?.length) return entry;
  const conversations = [...entry.conversations];
  const inherited: HarnessRun[] = [];
  for (const { threadId, runId, fallback } of entry.ancestors) {
    const parent = cache[threadId];
    const run = parent?.runs?.find((candidate) => candidate.id === runId);
    if (!parent || !run) {
      if (fallback) inherited.push(fallback);
      continue;
    }
    const source = run.session === null ? null : parent.conversations[run.session];
    let session = null;
    if (source) {
      const key = sessionKey(source.driver, source.nativeId);
      session = conversations.findIndex((s) => sessionKey(s.driver, s.nativeId) === key);
      if (session < 0) session = conversations.push(source) - 1;
    }
    inherited.push({ ...run, session, inherited: true });
  }
  const current = entry.id && sessionKey(entry.driver, entry.id);
  return {
    ...entry,
    conversations,
    runs: [...inherited, ...(entry.runs ?? [])],
    mixed: entry.mixed || inherited.some((r) => {
      const source = r.session === null ? null : conversations[r.session];
      return r.driver !== entry.driver || !!source && sessionKey(source.driver, source.nativeId) !== current;
    }),
  };
}

export const agentOfRun = (run: HarnessRun): string => orcaAgentOf(run.driver) ?? run.driver;

export function sameSelection(a: HarnessRun, b: HarnessRun): boolean {
  return a.driver === b.driver && a.instanceId === b.instanceId && a.session === b.session &&
    a.model === b.model && a.effort === b.effort;
}

/** Keep A → B → A. A Set of driver names loses both the return and changes within one driver. */
export function segments(runs: readonly HarnessRun[]): HarnessRun[] {
  return runs.filter((run, i) => !i || !sameSelection(runs[i - 1]!, run));
}

export function runLabel(run: HarnessRun, previous?: HarnessRun): string {
  const name = agentName(agentOfRun(run));
  const instance = run.instanceId === run.driver ? "" : ` (${run.instanceId})`;
  const changed = previous && previous.driver === run.driver && previous.session !== null &&
    run.session !== null && previous.session !== run.session;
  return [name + instance, run.model, run.effort, changed && "new session"].filter(Boolean).join(" · ");
}

export function wordsOf({ item }: TranscriptItem): Message | null {
  if (item.type !== "user_message" && item.type !== "assistant_message") return null;
  const files = (item.attachments ?? []).map((file) => `[Attachment: ${file.name ?? "file"}]`);
  const text = [item.text ?? "", ...files].filter(Boolean).join("\n");
  if (!text.trim()) return null;
  const role = item.type === "user_message" ? "user" : "assistant";
  return { role, text, at: item.startedAt ?? item.updatedAt };
}

export function portableMessages(items: TranscriptItem[], runs: HarnessRun[] = []): Message[] {
  const annotate = segments(runs).length > 1;
  const byId = new Map(runs.map((r) => [r.id, r]));
  let previous: HarnessRun | undefined;
  const rows: { message: Message; label?: string }[] = [];
  for (const row of items) {
    const message = wordsOf(row);
    if (!message) continue;
    const run = row.item.runId ? byId.get(row.item.runId) : undefined;
    if (run?.status === "rolled_back") continue;
    const changed = run && (!previous || !sameSelection(previous, run));
    const label = annotate && run && changed ? runLabel(run, previous) : undefined;
    if (run) previous = run;
    rows.push({ message, label });
  }
  return labeledMessages(rows);
}
