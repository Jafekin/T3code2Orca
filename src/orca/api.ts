import { randomUUID } from "node:crypto";

import { conversationKey } from "../agents.ts";
import type { Message, OrcaRepo, OrcaSession, OrcaSide, OrcaWorkspace } from "../model.ts";
import { readTranscript } from "../sessions/antigravity.ts";
import { errorMessage, mapLimit, sha256 } from "../util/misc.ts";
import { samePath } from "../util/paths.ts";
import type { OrcaConnection } from "./connection.ts";
import { readChat, toMessage, type Block, type Cursor } from "./history.ts";

/** Listing reads every agent's session files; Orca allows minutes for it on a busy machine. */
const SCAN_TIMEOUT_MS = 5 * 60_000;

interface RepoRow {
  id: string;
  path: string;
  displayName: string;
  kind?: string;
  connectionId?: string | null;
  executionHostId?: string | null;
  gitRemoteIdentity?: { canonicalKey: string } | null;
  importedExternalWorktreePaths?: string[];
}

interface WorktreeRow {
  id: string;
  path: string;
  displayName: string;
  displayNameMode?: string;
  isMainWorktree: boolean;
  isPinned: boolean;
  linkedPR: number | null;
  visible?: boolean;
}

interface SessionRow {
  agent: string;
  sessionId: string;
  title: string;
  titleKind?: string;
  cwd: string | null;
  branch: string | null;
  model: string | null;
  updatedAt: string | null;
  filePath: string;
  modifiedAt: string;
  messageCount: number;
  subagent: unknown;
  structuredSession?: { sessionId: string; workspaceId?: string };
  executionHostId?: string;
}

interface AgentRow {
  orcaSessionId: string | null;
  kind: string;
  agent?: string;
  state: string;
}

interface ChatInput {
  workspaceId: string;
  agent: string;
  session: string;
  options?: { model?: string; effort?: string };
}

interface Refusal {
  code: string;
  message: string;
  details?: { reason?: string; owner?: { sessionId?: string } };
}

/** Why Orca did not open a chat for a conversation. */
export class ChatRefused extends Error {
  readonly reason: string;
  constructor(refusal: Refusal) {
    const reason = refusal.details?.reason ?? refusal.code;
    super(`${refusal.message} (${reason})`);
    this.name = "ChatRefused";
    this.reason = reason;
  }
}

const isLocal = (repo: RepoRow): boolean =>
  !repo.connectionId && (repo.executionHostId ?? "local") === "local";

export class OrcaApi {
  readonly connection: OrcaConnection;

  constructor(connection: OrcaConnection) {
    this.connection = connection;
  }

  async read(options: { histories?: boolean } = {}): Promise<OrcaSide> {
    const { repos: rows } = await this.connection.call<{ repos: RepoRow[] }>("repo.list", {});
    const local = rows.filter(isLocal);
    const [workspaces, sessions, agents] = await Promise.all([
      mapLimit(local, 4, (repo) => this.workspaces(repo)),
      this.sessions(),
      this.installedAgents(),
    ]);
    const repos = local.map(
      (repo): OrcaRepo => ({
        id: repo.id,
        name: repo.displayName,
        path: repo.path,
        git: repo.kind !== "folder",
        remoteKey: repo.gitRemoteIdentity?.canonicalKey ?? null,
      }),
    );
    const all = workspaces.flat();
    const locations = new Map(all.map((w) => [w.id, w.path]));
    for (const session of sessions) {
      // A provider can remember a folder from before a move or a harness switch.
      if (session.workspaceId) session.cwd = locations.get(session.workspaceId) ?? session.cwd;
    }
    if (options.histories) {
      await mapLimit(sessions, 3, async (session) => {
        if (!session.chatId || session.busy) return;
        try {
          const chat = await readChat(this.connection, session.chatId, false);
          session.journalRevision = chat.revision;
          if (chat.switches.length) {
            session.switches = chat.switches;
            session.messageCount = chat.count;
          }
          const current = await this.currentOptions(session.chatId).catch(() => null);
          session.model = current?.model ?? chat.switches.at(-1)?.toModel ?? session.model;
          session.effort = current?.effort ?? null;
        } catch {
          session.historyUnavailable = true;
        }
      });
    }
    return { label: this.connection.label, repos, workspaces: all, sessions, agents };
  }

  async currentOptions(sessionId: string) {
    const { current } = await this.connection.call<{
      current?: { model?: string; effort?: string };
    }>("agentSession.options", { sessionId });
    return current;
  }

  /** Every checkout of the repository, including those the sidebar hides. */
  private async workspaces(repo: RepoRow): Promise<OrcaWorkspace[]> {
    const method = repo.kind === "folder" ? "worktree.list" : "worktree.detectedList";
    const { worktrees } = await this.connection.call<{ worktrees: WorktreeRow[] }>(method, {
      repo: `id:${repo.id}`,
    });
    return worktrees.map((row) => ({
      id: row.id,
      repoId: repo.id,
      path: row.path,
      name: row.displayName,
      autoNamed: row.displayNameMode === "automatic",
      main: row.isMainWorktree,
      visible: row.visible ?? true,
      pinned: row.isPinned,
      pullRequest: row.linkedPR,
    }));
  }

  private async sessions(): Promise<OrcaSession[]> {
    const [{ sessions }, { agents }] = await Promise.all([
      this.connection.call<{ sessions: SessionRow[] }>(
        "aiVault.listSessions",
        { unlimited: true, force: true },
        SCAN_TIMEOUT_MS,
      ),
      this.connection.call<{ agents: AgentRow[] }>("agent.list", {}),
    ]);
    const open = new Map(
      agents.filter((row) => row.kind === "chat").map((row) => [row.orcaSessionId, row]),
    );
    const rows = sessions
      .filter((row) => !row.subagent && (row.executionHostId ?? "local") === "local")
      .map((row): OrcaSession => {
        const chatId = row.structuredSession?.sessionId ?? null;
        const state = chatId === null ? undefined : open.get(chatId)?.state;
        return {
          agent: row.agent,
          id: row.sessionId,
          title: row.title,
          named: row.titleKind === "named",
          cwd: row.cwd,
          branch: row.branch,
          model: row.model,
          updatedAt: row.updatedAt ?? row.modifiedAt,
          file: row.filePath,
          savedAt: row.modifiedAt,
          messageCount: row.messageCount,
          chatId,
          workspaceId: row.structuredSession?.workspaceId,
          open: state !== undefined,
          busy: state === "working" || state === "waiting" || state === "queued",
        };
      });
    // One physical transcript can be listed by path and UUID (Pi), or as a compressed and a
    // plain copy (Codex). A chat can also have several provider handles. Keep the live handle.
    const priority = (s: OrcaSession) =>
      Number(!!s.chatId) + Number(!!s.chatId && open.get(s.chatId)?.agent === s.agent);
    rows.sort((a, b) => priority(b) - priority(a) || b.updatedAt.localeCompare(a.updatedAt) ||
      b.messageCount - a.messageCount);
    const byChat = new Map<string, OrcaSession>();
    const byKey = new Map<string, OrcaSession>();
    const unique: OrcaSession[] = [];
    for (const row of rows) {
      const key = conversationKey(row.agent, row.id);
      const existing = (row.chatId && byChat.get(row.chatId)) || byKey.get(key);
      if (!existing) unique.push(row);
      else if (conversationKey(existing.agent, existing.id) !== key) {
        (existing.aliases ??= []).push(key);
      }
      byKey.set(key, existing ?? row);
      if (row.chatId) byChat.set(row.chatId, existing ?? row);
    }
    return unique;
  }

  private async installedAgents(): Promise<string[]> {
    const { agents, settings } = await this.connection.call<{
      agents: string[];
      settings: { disabledTuiAgents?: string[] } | null;
    }>("preflight.installedAgents", {});
    const disabled = new Set(settings?.disabledTuiAgents ?? []);
    return agents.filter((agent) => !disabled.has(agent));
  }

  async addRepo(path: string, name: string, git: boolean): Promise<string> {
    try {
      const { repo } = await this.connection.call<{ repo: RepoRow }>("repo.add", {
        path,
        kind: git ? "git" : "folder",
        displayName: name,
      });
      return repo.id;
    } catch (error) {
      if (git && /dubious ownership|not a git repository/i.test(errorMessage(error))) {
        const { repo } = await this.connection.call<{ repo: RepoRow }>("repo.add", {
          path,
          kind: "folder",
          displayName: name,
        });
        return repo.id;
      }
      throw error;
    }
  }

  async renameRepo(repoId: string, displayName: string): Promise<void> {
    await this.connection.call("repo.update", {
      repo: `id:${repoId}`,
      updates: { displayName },
    });
  }

  /** The workspaces of one repository, read again after a change. */
  async workspacesOf(repoId: string): Promise<OrcaWorkspace[]> {
    const { repo } = await this.connection.call<{ repo: RepoRow }>("repo.show", {
      repo: `id:${repoId}`,
    });
    return this.workspaces(repo);
  }

  /** Lists one checkout in the sidebar, leaving the repository's other hidden ones hidden. */
  async showWorktree(repoId: string, path: string): Promise<void> {
    const { repo } = await this.connection.call<{ repo: RepoRow }>("repo.show", {
      repo: `id:${repoId}`,
    });
    const imported = repo.importedExternalWorktreePaths ?? [];
    if (imported.some((existing) => samePath(existing, path))) return;
    await this.connection.call("repo.update", {
      repo: `id:${repoId}`,
      updates: {
        importedExternalWorktreePaths: [...imported, path],
        importedExternalWorktreePathsBase: imported,
      },
    });
  }

  async updateWorkspace(
    workspaceId: string,
    updates: { displayName?: string; isPinned?: boolean; linkedPR?: number },
  ): Promise<void> {
    await this.connection.call("worktree.set", { worktree: `id:${workspaceId}`, ...updates });
  }

  /**
   * Opens a saved agent conversation as a chat tab. The agent does not start until the first
   * message. Returns the existing chat when Orca already has one for it.
   */
  async openChat(input: ChatInput): Promise<string> {
    return (await this.createChat(input)).id;
  }

  /** A cursor is returned only if this call founded the chat. Never rewrite another owner's chat. */
  async createChat(input: ChatInput): Promise<{ id: string; cursor?: Cursor; existing?: boolean }> {
    const channel = await this.connection.paired();
    const fields = {
      worktree: `id:${input.workspaceId}`,
      agent: input.agent === "opencode2" ? "opencode" : input.agent,
      resumeFrom: { providerSessionId: input.session },
      ...(input.options ? { options: input.options } : {}),
    };
    const sessionId = randomUUID();
    const reply = await channel.call<
      { ok: true; value: { sessionId: string; page?: { liveCursor?: Cursor } } }
      | { ok: false; refusal: Refusal }
    >("agentSession.create", {
      envelope: {
        sessionId,
        clientOperationId: `${Date.now()}-${randomUUID().replaceAll("-", "")}`,
        expectedRuntimeFence: null,
        payloadFingerprint: fingerprint("agentSession.create", sessionId, fields),
      },
      ...fields,
    });
    if (reply.ok) {
      const id = reply.value.sessionId;
      return id === sessionId ? { id, cursor: reply.value.page?.liveCursor } : { id, existing: true };
    }
    const owner = reply.refusal.details?.owner?.sessionId;
    if (reply.refusal.details?.reason === "conversationHeldElsewhere" && owner) {
      return { id: owner, existing: true };
    }
    throw new ChatRefused(reply.refusal);
  }

  async closeChat(sessionId: string): Promise<void> {
    await this.connection.call("agentSession.close", { sessionId });
  }

  async renameChat(chatId: string, name: string): Promise<void> {
    await this.connection.call("agentSession.rename", { sessionId: chatId, name });
  }

  /** The user's and the agent's words, oldest first. Tool calls and reasoning are left out. */
  async messages(
    session: Pick<OrcaSession, "agent" | "id" | "file" | "chatId" | "journalRevision">,
  ): Promise<Message[]> {
    if (session.chatId !== null) {
      const chat = await readChat(this.connection, session.chatId, true);
      if (session.journalRevision && chat.revision !== session.journalRevision) {
        throw new Error("Orca changed after planning. Run again to copy its new history.");
      }
      return chat.messages;
    }
    // Orca lists Antigravity conversations, but reads one only once it is a chat.
    if (session.agent === "antigravity") return readTranscript(session.file);
    return this.sessionMessages(session);
  }

  private async sessionMessages(
    session: Pick<OrcaSession, "agent" | "id" | "file">,
  ): Promise<Message[]> {
    interface Page {
      messages?: { role: string; blocks: Block[]; timestamp: number | null }[];
      hasMore?: boolean;
      beforeOffset?: number;
      error?: string;
    }
    let messages: Message[] = [];
    let beforeOffset: number | undefined;
    for (;;) {
      const page: Page = await this.connection.call("nativeChat.readSession", {
        agent: session.agent,
        sessionId: session.id,
        transcriptPath: session.file,
        limit: 500,
        ...(beforeOffset === undefined ? {} : { beforeOffset }),
        capabilities: { transcriptSourceOrder: 1 },
      });
      if (!page.messages) throw new Error(page.error ?? "Orca could not read the conversation.");
      messages = [
        ...page.messages.flatMap(({ role, blocks, timestamp }) =>
          toMessage(role, blocks, timestamp),
        ),
        ...messages,
      ];
      const next = page.beforeOffset;
      const advances = next !== undefined && (beforeOffset === undefined || next < beforeOffset);
      if (!page.hasMore) return messages;
      if (!advances) throw new Error("Orca repeated a session cursor. Refusing a partial copy.");
      beforeOffset = next;
    }
  }
}

/** The digest Orca checks a request against: sorted keys, no undefined fields. */
export function fingerprint(
  method: string,
  sessionId: string,
  fields: Record<string, unknown>,
): string {
  return sha256(canonical({ method, sessionId, fields }));
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
}
