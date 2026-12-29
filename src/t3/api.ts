import { randomUUID } from "node:crypto";

import { conversationKey, orcaAgentOf } from "../agents.ts";
import type { HarnessRun, Message, PullRequest, T3Project, T3Side, T3Thread, ThreadFork } from "../model.ts";
import { mapLimit, sha256 } from "../util/misc.ts";
import { samePath } from "../util/paths.ts";
import { T3HttpError, type T3Connection } from "./connection.ts";
import {
  effortOf, portableMessages, sessionsOf, withAncestors,
  type ModelSelection, type NativeEntry, type ThreadProjection, type TranscriptItem,
} from "./history.ts";

const IMPORT_TIMEOUT_MS = 10 * 60_000;
/** T3 Code takes request bodies up to 1 MiB; this leaves room for the rest of the call. */
const MAX_IMPORT_BYTES = 900 * 1024;
const MAX_IMPORT_MESSAGES = 2_000;
const MAX_MESSAGE_CHARACTERS = 200_000;
const BUSY = new Set(["preparing", "queued", "starting", "running", "waiting"]);

interface ShellThread {
  id: string;
  projectId: string;
  title: string;
  worktreePath: string | null;
  branch: string | null;
  providerInstanceId: string;
  modelSelection?: ModelSelection;
  archivedAt: string | null;
  settledOverride: string | null;
  pinnedAt?: string | null;
  updatedAt: string;
  latestRunId: string | null;
  status: string;
  itemCount?: number;
  visibleItemCount?: number;
  lineage?: {
    relationshipToParent: string | null;
    parentThreadId?: string | null;
    rootThreadId?: string | null;
    sideChat?: boolean;
    sideChatContextThreadId?: string;
  };
  forkedFrom?: { type: string; threadId: string; runId?: string } | null;
  pullRequests?: (PullRequest & { source: string })[];
}

interface Shell {
  projects: {
    id: string;
    title: string;
    workspaceRoot: string;
    archivedAt?: string | null;
    repositoryIdentity?: { canonicalKey: string } | null;
  }[];
  threads: ShellThread[];
  archivedThreads?: ShellThread[];
}

export interface T3Provider {
  instanceId: string;
  driver: string;
  enabled: boolean;
  installed?: boolean;
  models: {
    slug: string;
    isDefault?: boolean | null;
    capabilities?: {
      optionDescriptors?: { id: string; options?: { id: string }[] }[];
    };
  }[];
}

/** What a thread's agent calls it, remembered until the thread changes. */
export type NativeCache = Record<string, NativeEntry>;

// The root, the immediate parent and the context of a side chat can all differ.
// Neither a title nor an inherited divider establishes the child's identity.
export function forkOf(row: Pick<ShellThread, "id" | "lineage" | "forkedFrom">, cache: NativeCache): ThreadFork | undefined {
  const { lineage, forkedFrom } = row;
  const parent = lineage?.parentThreadId;
  if (lineage?.relationshipToParent !== "fork" || !parent || parent === row.id) return;
  const run = forkedFrom?.type === "run" && forkedFrom.threadId === parent ? forkedFrom.runId : null;
  // T3 embeds the ordinal in run ids, even when the parent has since been deleted.
  const ordinal = run && (cache[parent]?.runs?.find((r) => r.id === run)?.ordinal ??
    Number(/:ordinal:(\d+)$/.exec(run)?.[1]));
  return {
    parentThreadId: parent, rootThreadId: lineage.rootThreadId ?? undefined,
    sideChat: lineage.sideChat === true, sideChatContextThreadId: lineage.sideChatContextThreadId,
    sourceRunId: run || null,
    sourceOrdinal: ordinal && Number.isSafeInteger(ordinal) && ordinal > 0 ? ordinal : undefined,
  };
}

const threadPath = (threadId: string): string =>
  `/api/orchestration/threads/${encodeURIComponent(threadId)}`;

/** Session identity without the per-run metadata used for rendering. */
export function nativeOf(projection: ThreadProjection, fallbackDriver: string) {
  const { driver, id, mixed, conversations } = sessionsOf(projection, fallbackDriver);
  return { driver, id, mixed, conversations };
}

export class T3Api {
  readonly connection: T3Connection;
  private providerList: T3Provider[] | null = null;
  private scratchRoot: string | null = null;
  private scanned = false;

  constructor(connection: T3Connection) {
    this.connection = connection;
  }

  async providers(): Promise<T3Provider[]> {
    if (!this.providerList) {
      const config = await this.connection.rpc<{
        providers?: T3Provider[];
        scratchWorkspaceRoot?: string;
      }>("server.getConfig", {});
      this.providerList = config.providers ?? [];
      this.scratchRoot = config.scratchWorkspaceRoot ?? null;
    }
    return this.providerList;
  }

  /**
   * Everything the planner compares. Looking up what a thread's agent calls it takes a request per
   * thread, so `natives` says for which: "all" includes archived threads and those of subagents, to
   * know every conversation T3 Code has. `cache` saves asking again for threads that did not change.
   */
  async read(options: {
    natives: "all" | "current" | "none";
    cache: NativeCache;
  }): Promise<T3Side> {
    const providers = await this.providers();
    const drivers = new Map(providers.map((provider) => [provider.instanceId, provider.driver]));
    const shell = await this.connection.get<Shell>("/api/orchestration/shell");
    const projects: T3Project[] = shell.projects.map((project) => ({
      id: project.id,
      title: project.title,
      root: project.workspaceRoot,
      remoteKey: project.repositoryIdentity?.canonicalKey ?? null,
      archived: Boolean(project.archivedAt),
      scratch: this.scratchRoot !== null && samePath(project.workspaceRoot, this.scratchRoot),
    }));
    const rows = [...shell.threads, ...(shell.archivedThreads ?? [])];
    const titles = new Map(rows.map((row) => [row.id, row.title]));
    await mapLimit(rows, 4, async (row) => {
      const subagent = row.lineage?.relationshipToParent === "subagent";
      const current = !subagent && row.archivedAt === null;
      const wanted = options.natives === "all" || (options.natives === "current" && current);
      if (wanted) await this.native(row, options.cache, drivers);
    });
    // A visible fork may have inherited turns from an archived parent.
    if (options.natives === "current") {
      const parents = new Set(rows.flatMap((row) =>
        row.archivedAt === null && row.lineage?.relationshipToParent !== "subagent"
          ? options.cache[row.id]?.ancestors?.map((a) => a.threadId) ?? [] : []));
      await mapLimit(rows.filter((row) => row.archivedAt && parents.has(row.id)), 4,
        (row) => this.native(row, options.cache, drivers));
    }
    const threads = rows.map((row): T3Thread => {
      const subagent = row.lineage?.relationshipToParent === "subagent";
      const wanted = options.natives === "all" ||
        (options.natives === "current" && row.archivedAt === null && !subagent);
      const entry = wanted ? options.cache[row.id] : undefined;
      const native = entry && withAncestors(entry, options.cache);
      const fork = forkOf(row, options.cache);
      if (fork) fork.parentTitle = titles.get(fork.parentThreadId);
      return {
        id: row.id,
        projectId: row.projectId,
        title: row.title,
        worktreePath: row.worktreePath,
        branch: row.branch,
        driver: native?.driver ?? drivers.get(row.providerInstanceId) ?? row.providerInstanceId,
        model: row.modelSelection?.model ?? null,
        effort: effortOf(row.modelSelection),
        runs: native?.runs,
        archived: row.archivedAt !== null,
        settled: row.settledOverride === "settled",
        pinned: Boolean(row.pinnedAt),
        updatedAt: row.updatedAt,
        hasRuns: row.latestRunId !== null,
        busy: BUSY.has(row.status),
        subagent,
        fork,
        empty: (row.visibleItemCount ?? row.itemCount) === 0,
        pullRequest: row.pullRequests?.find((pr) => pr.source !== "stack-dismissed") ?? null,
        nativeId: native?.id ?? null,
        mixed: native?.mixed ?? false,
        conversations: native?.conversations ?? [],
      };
    });
    const known = new Set(rows.map((row) => row.id));
    for (const id of Object.keys(options.cache)) if (!known.has(id)) delete options.cache[id];
    return { local: this.connection.local, label: this.connection.label, projects, threads };
  }

  /** The thread's sessions at its agents, which the thread row does not carry. */
  private async native(row: ShellThread, cache: NativeCache, drivers: Map<string, string>) {
    const cached = cache[row.id];
    if (cached?.at === row.updatedAt && cached.runs && cached.id &&
        !cached.ancestors?.some((a) => !a.fallback)) return;
    const { projection } = await this.connection.get<{ projection: ThreadProjection }>(
      threadPath(row.id),
    );
    const fallback = drivers.get(row.providerInstanceId) ?? row.providerInstanceId;
    cache[row.id] = { at: row.updatedAt, ...sessionsOf(projection, fallback, drivers) };
  }

  async messages(threadId: string, runs?: HarnessRun[]): Promise<Message[]> {
    return portableMessages(await this.transcript(threadId), runs);
  }

  async transcript(threadId: string): Promise<TranscriptItem[]> {
    try {
      const path = `${threadPath(threadId)}/transcript`;
      return (await this.connection.get<{ items: TranscriptItem[] }>(path)).items;
    } catch (error) {
      // Refused as one reply because of its size: read it in pages.
      if (!(error instanceof T3HttpError) || error.status !== 400) throw error;
    }
    const newest = await this.connection.get<{
      projection: { visibleTurnItems: TranscriptItem[] };
      historyCursor: string | null;
    }>(`${threadPath(threadId)}/bounded`);
    let items = newest.projection.visibleTurnItems;
    let cursor = newest.historyCursor;
    const seen = new Set<string>();
    while (cursor) {
      if (seen.has(cursor)) throw new Error("T3 Code repeated a history cursor. Refusing a partial copy.");
      seen.add(cursor);
      const page: { items: TranscriptItem[]; nextCursor: string | null } =
        await this.connection.get(
          `${threadPath(threadId)}/history?cursor=${encodeURIComponent(cursor)}`,
        );
      items = [...page.items, ...items];
      cursor = page.nextCursor;
    }
    return items;
  }

  async createProject(title: string, root: string): Promise<string> {
    const created = await this.connection.post<{ id: string }>("/api/projects/mutate", {
      type: "project.create",
      commandId: `t3code2orca:${randomUUID()}`,
      projectId: randomUUID(),
      title,
      workspaceRoot: root,
    });
    return created.id;
  }

  async renameProject(projectId: string, title: string): Promise<void> {
    await this.connection.post("/api/projects/mutate", {
      type: "project.update",
      commandId: `t3code2orca:${randomUUID()}`,
      projectId,
      title,
    });
  }

  /** T3 Code's own import: every Claude, Codex and Pi conversation of the project's last 30 days. */
  async importRecent(project: { id: string; root: string }): Promise<void> {
    // The import works from the last scan, so without a new one it misses newer conversations.
    if (!this.scanned) await this.connection.rpc("agentSessions.scan", {}, IMPORT_TIMEOUT_MS);
    this.scanned = true;
    await this.connection.rpc(
      "agentSessions.import",
      { projectId: project.id, expectedWorkspaceRoot: project.root },
      IMPORT_TIMEOUT_MS,
    );
  }

  /** The threads T3 Code's own import made, by the agent's id for the conversation. */
  async importedThreads(): Promise<Map<string, ImportedThread>> {
    const shell = await this.connection.get<Shell>("/api/orchestration/shell");
    const found = new Map<string, ImportedThread>();
    for (const row of shell.threads) {
      const match = /^import:([^:]+):(.+)$/.exec(row.id);
      if (!match) continue;
      const agent = orcaAgentOf(match[1]!) ?? match[1]!;
      const settled = row.settledOverride === "settled";
      const used = row.latestRunId !== null || BUSY.has(row.status);
      found.set(conversationKey(agent, match[2]!), { id: row.id, title: row.title, settled, used });
    }
    return found;
  }

  /** Creates a thread that holds `messages` as its history. The same `source` creates it once. */
  async importText(input: {
    source: ImportSource;
    projectId: string;
    title: string;
    instanceId: string;
    model: string;
    options?: { id: string; value: string }[];
    worktreePath: string | null;
    branch: string | null;
    messages: Message[];
  }): Promise<{ threadId: string; omitted: number }> {
    const messages = fitMessages(input.messages);
    const { threadId } = await this.connection.linkTool<{ threadId: string }>("t3_thread_import", {
      source: input.source,
      projectId: input.projectId,
      title: input.title.trim().slice(0, 500) || "Imported from Orca",
      modelSelection: { instanceId: input.instanceId, model: input.model, options: input.options },
      runtimeMode: "approval-required",
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      messages: messages.map(({ role, text, at }) => ({ role, text, createdAt: at })),
    });
    return { threadId, omitted: input.messages.length - messages.length };
  }

  async renameThread(threadId: string, title: string): Promise<void> {
    await this.connection.command({ type: "thread.metadata.update", threadId, title });
  }

  async pinThread(threadId: string, pinned: boolean): Promise<void> {
    await this.connection.command({ type: pinned ? "thread.pin" : "thread.unpin", threadId });
  }

  /** Moves an imported thread from the finished ones back to the active list. */
  async activateThread(threadId: string): Promise<void> {
    await this.connection.command({ type: "thread.unsettle", threadId, reason: "user" });
  }

  /** Files a thread under the finished ones, as T3 Code does with what it imports itself. */
  async settleThread(threadId: string): Promise<void> {
    await this.connection.command({ type: "thread.settle", threadId });
  }

  async linkPullRequest(threadId: string, pr: PullRequest): Promise<void> {
    const { host, repository, number, url } = pr;
    await this.connection.command({
      type: "thread.pull-request.link",
      threadId,
      ...{ host, repository, number, url },
      source: "manual",
    });
  }

  /** A transcript can take many requests to read. Publish only the idle revision we planned. */
  async assertUnchanged(threads: Pick<T3Thread, "id" | "updatedAt">[]): Promise<void> {
    const shell = await this.connection.get<Shell>("/api/orchestration/shell");
    const current = new Map([...shell.threads, ...(shell.archivedThreads ?? [])].map((r) => [r.id, r]));
    for (const { id, updatedAt } of threads) {
      const row = current.get(id);
      if (!row || BUSY.has(row.status) || row.updatedAt !== updatedAt) {
        throw new Error("A T3 Code thread changed during migration. Retry when it is idle.");
      }
    }
  }

  async isUnused(threadId: string): Promise<boolean> {
    const { threads } = await this.connection.get<Shell>("/api/orchestration/shell");
    const row = threads.find((thread) => thread.id === threadId);
    return row !== undefined && !row.archivedAt && row.latestRunId === null && !BUSY.has(row.status);
  }

  /** Deletes a thread. Only ever called for one this tool made and no turn ran in. */
  async deleteThread(threadId: string): Promise<void> {
    await this.connection.command({ type: "thread.delete", threadId });
  }
}

export interface ImportedThread {
  id: string;
  title: string;
  settled: boolean;
  /** A turn ran in it since. */
  used: boolean;
}

export interface ImportSource {
  environmentId: string;
  threadId: string;
  handoffId: string;
}

/** The id T3 Code gives the thread it imports from `source`, so a lost link can be found again. */
export const importedThreadId = (source: ImportSource): string =>
  `thread:import:${sha256(
    `${source.environmentId}\n${source.threadId}\n${source.handoffId}`,
  ).slice(0, 32)}`;

/** Keeps the opening request and as many of the newest messages as one import may hold. */
export function fitMessages(messages: readonly Message[]): Message[] {
  const cut = messages.map((message) => ({
    ...message,
    text: message.text.slice(0, MAX_MESSAGE_CHARACTERS),
  }));
  const size = (message: Message) => Buffer.byteLength(JSON.stringify(message)) + 16;
  const [first, ...rest] = cut;
  if (!first) return [];
  let room = MAX_IMPORT_BYTES - size(first);
  let start = rest.length;
  while (start > 0 && rest.length - start < MAX_IMPORT_MESSAGES - 1) {
    room -= size(rest[start - 1]!);
    if (room < 0) break;
    start--;
  }
  return [first, ...rest.slice(start)];
}
