import { randomUUID } from "node:crypto";

import type { Message, PullRequest, T3Project, T3Side, T3Thread } from "../model.ts";
import { mapLimit, sha256 } from "../util/misc.ts";
import { samePath } from "../util/paths.ts";
import { T3HttpError, type T3Connection } from "./connection.ts";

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
  modelSelection?: { model?: string };
  archivedAt: string | null;
  settledOverride: string | null;
  pinnedAt?: string | null;
  updatedAt: string;
  latestRunId: string | null;
  status: string;
  itemCount?: number;
  lineage?: { relationshipToParent: string | null };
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

interface ProviderThread {
  id: string;
  driver: string;
  ownerNodeId: string | null;
  updatedAt: string;
  nativeThreadRef: { nativeId: string | null } | null;
}

interface TranscriptItem {
  item: {
    type: string;
    text?: string;
    startedAt?: string | null;
    updatedAt: string;
    attachments?: { name?: string }[];
  };
}

export interface T3Provider {
  instanceId: string;
  driver: string;
  enabled: boolean;
  installed?: boolean;
  models: { slug: string; isDefault?: boolean | null }[];
}

/** What a thread's agent calls it, remembered until the thread changes. */
export type NativeCache = Record<string, { at: string; driver: string; id: string | null }>;

const threadPath = (threadId: string): string =>
  `/api/orchestration/threads/${encodeURIComponent(threadId)}`;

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
    const threads = await mapLimit(rows, 4, async (row): Promise<T3Thread> => {
      const subagent = row.lineage?.relationshipToParent === "subagent";
      const current = !subagent && row.archivedAt === null;
      const wanted = options.natives === "all" || (options.natives === "current" && current);
      const native = wanted ? await this.native(row, options.cache) : null;
      return {
        id: row.id,
        projectId: row.projectId,
        title: row.title,
        worktreePath: row.worktreePath,
        branch: row.branch,
        driver: native?.driver ?? drivers.get(row.providerInstanceId) ?? row.providerInstanceId,
        model: row.modelSelection?.model ?? null,
        archived: row.archivedAt !== null,
        settled: row.settledOverride === "settled",
        pinned: Boolean(row.pinnedAt),
        updatedAt: row.updatedAt,
        hasRuns: row.latestRunId !== null,
        busy: BUSY.has(row.status),
        subagent,
        empty: row.itemCount === 0,
        pullRequest: row.pullRequests?.find((pr) => pr.source !== "stack-dismissed") ?? null,
        nativeId: native?.id ?? null,
      };
    });
    const known = new Set(rows.map((row) => row.id));
    for (const id of Object.keys(options.cache)) if (!known.has(id)) delete options.cache[id];
    return { local: this.connection.local, label: this.connection.label, projects, threads };
  }

  /**
   * The thread's id at its agent. The thread row does not carry it: its provider thread keeps a
   * placeholder id from before the agent answered, with the real one beside it.
   */
  private async native(row: ShellThread, cache: NativeCache): Promise<NativeCache[string]> {
    const cached = cache[row.id];
    if (cached?.at === row.updatedAt) return cached;
    const { projection } = await this.connection.get<{
      projection: {
        thread: { activeProviderThreadId: string | null };
        providerThreads: ProviderThread[];
      };
    }>(threadPath(row.id));
    const own = projection.providerThreads
      .filter((thread) => thread.ownerNodeId === null && thread.nativeThreadRef?.nativeId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const active =
      own.find((thread) => thread.id === projection.thread.activeProviderThreadId) ?? own[0];
    const found = {
      at: row.updatedAt,
      driver: active?.driver ?? row.providerInstanceId,
      id: active?.nativeThreadRef?.nativeId ?? null,
    };
    if (active) cache[row.id] = found;
    return found;
  }

  /** The user's and the agent's words, oldest first. Tool calls and reasoning are left out. */
  async messages(threadId: string): Promise<Message[]> {
    const items = await this.transcript(threadId);
    return items.flatMap(({ item }): Message[] => {
      if (item.type !== "user_message" && item.type !== "assistant_message") return [];
      const files = (item.attachments ?? []).map((file) => `[Attachment: ${file.name ?? "file"}]`);
      const text = [item.text?.trim() ?? "", ...files].filter(Boolean).join("\n");
      if (text === "") return [];
      const role = item.type === "user_message" ? "user" : "assistant";
      return [{ role, text, at: item.startedAt ?? item.updatedAt }];
    });
  }

  private async transcript(threadId: string): Promise<TranscriptItem[]> {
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
    while (cursor) {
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
      const match = /^import:.+:([^:]+)$/.exec(row.id);
      if (!match) continue;
      const settled = row.settledOverride === "settled";
      const used = row.latestRunId !== null || BUSY.has(row.status);
      found.set(match[1]!, { id: row.id, title: row.title, settled, used });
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
    worktreePath: string | null;
    branch: string | null;
    messages: Message[];
  }): Promise<{ threadId: string; omitted: number }> {
    const messages = fitMessages(input.messages);
    const { threadId } = await this.connection.linkTool<{ threadId: string }>("t3_thread_import", {
      source: input.source,
      projectId: input.projectId,
      title: input.title.trim().slice(0, 500) || "Imported from Orca",
      modelSelection: { instanceId: input.instanceId, model: input.model },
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

  async hasRuns(threadId: string): Promise<boolean> {
    const { threads } = await this.connection.get<Shell>("/api/orchestration/shell");
    const row = threads.find((thread) => thread.id === threadId);
    return row !== undefined && (row.latestRunId !== null || BUSY.has(row.status));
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
