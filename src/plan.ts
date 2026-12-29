// Decides what a run changes. Pure: it compares two snapshots with the saved links and returns
// steps, so the same plan can be shown, tested and applied.

import {
  agentName,
  conversationKey,
  importsIntoT3,
  isPortableAgent,
  opensAsOrcaChat,
  orcaAgentOf,
  T3_IMPORT_WINDOW_MS,
  type PortableAgent,
} from "./agents.ts";
import { sameSource } from "./forks.ts";
import {
  revisionOf,
  type LinkKind,
  type Links,
  type OrcaRepo,
  type OrcaSession,
  type OrcaSide,
  type OrcaWorkspace,
  type PullRequest,
  type T3Project,
  type T3Side,
  type T3Thread,
  type ThreadLink,
} from "./model.ts";
import type { HistoryBackfill } from "./orca/native.ts";
import type { PathMap } from "./pathmap.ts";
import { relocatedId } from "./sessions/relocate.ts";
import { deepestContaining, pathKey, samePath } from "./util/paths.ts";

export type Direction = "t3-to-orca" | "orca-to-t3";
export type Prefer = "t3" | "orca" | "skip";

export interface PlanOptions {
  directions: ReadonlySet<Direction>;
  /** Titles, ids or folders of the projects to work on. Empty means all of them. */
  projects: readonly string[];
  /** Leaves conversations alone that were last used before this time. */
  since: number | null;
  /** The same for Orca's, which lists everything any agent ever saved. */
  sessionsSince: number;
  /** Which T3 Code threads open as chat tabs; the others stay in Orca's Session History. */
  open: "active" | "all" | "none";
  archived: boolean;
  /** Which side wins when both changed the same thing. */
  prefer: Prefer;
  /** Always copy messages instead of sharing the agent's session. */
  textOnly: boolean;
  /** Use Orca's offline writer to align the journal after adopting the active provider. */
  nativeHistory?: boolean;
  /** The agent that continues a conversation whose own agent cannot. */
  textAgent: PortableAgent | null;
  now: number;
}

/** Questions about files, answered by the caller so that planning itself reads nothing. */
export interface FileFacts {
  /** The path without symlinks, when it is on this machine. */
  canonical: (path: string) => string;
  /** A folder that exists on Orca's machine, and whether it is the root of a Git checkout. */
  folder: (path: string) => { exists: boolean; git: boolean; warning?: string };
  /** Stamp of T3 Code's private copy of an Antigravity conversation. */
  privateStamp: (id: string) => string | null;
  /** Whether what this tool wrote for Orca is still just that. */
  untouched: (link: ThreadLink) => boolean;
  /** The session id a text copy of a thread gets. */
  textId: (threadId: string) => string;
  /** The id of the thread a session's first text import makes. */
  importedId: (session: OrcaSession) => string;
  /** Why Orca will refuse to open this agent's conversations as chats, or null. */
  chatBlocker: (agent: string) => string | null;
  /** Whether an already-copied Antigravity transcript still contains unstripped T3 wrappers. */
  pollutedCopy?: (link: ThreadLink) => boolean;
  /** Whether an existing Orca chat without `link.history` is an untouched adopted chat eligible for offline backfill. */
  canBackfillHistory?: (link: ThreadLink, chatId: string) => boolean;
}

export type Step =
  | { do: "orca.addRepo"; project: T3Project; path: string; name: string; git: boolean; warning?: string }
  | { do: "orca.renameRepo"; repo: OrcaRepo; project: T3Project; title: string }
  | {
      do: "orca.addThread";
      thread: T3Thread;
      project: T3Project;
      /** The folder on Orca's machine it works in. */
      path: string;
      /** Whether that is a worktree, and one no other thread uses. */
      worktree: "own" | "shared" | null;
      kind: LinkKind;
      agent: string;
      session: string;
      /** Orca lists the conversation already, so nothing needs to be written first. */
      listed: boolean;
      open: boolean;
      /** Create a journal even for a settled thread, then close only the tab we just made. */
      nativeHistory: boolean;
      sourceFile?: string;
      /** The link of an earlier copy that never became a chat, which this one replaces. */
      replaces: ThreadLink | null;
    }
  | { do: "orca.history"; thread: T3Thread; project: T3Project; refreshPath?: string; backfill?: HistoryBackfill }
  | { do: "orca.refresh"; thread: T3Thread; path: string; link: ThreadLink }
  | { do: "orca.renameChat"; link: ThreadLink; chatId: string; title: string }
  | {
      do: "orca.updateWorkspace";
      link: ThreadLink;
      workspace: OrcaWorkspace;
      pinned?: boolean;
      pullRequest?: number;
    }
  | { do: "t3.addProject"; repo: OrcaRepo; root: string }
  | { do: "t3.renameProject"; project: T3Project; repo: OrcaRepo; title: string }
  | {
      do: "t3.importRecent";
      repo: OrcaRepo;
      sessions: OrcaSession[];
      /** Imported threads whose conversation went on in Orca. */
      refresh: ThreadLink[];
      /** Conversations `since` leaves out that T3 Code's import brings along anyway. */
      extra: number;
    }
  | {
      do: "t3.addThread";
      session: OrcaSession;
      repo: OrcaRepo;
      worktreePath: string | null;
      /** The link of the older text copy this one replaces. */
      replaces: ThreadLink | null;
    }
  | { do: "t3.renameThread"; link: ThreadLink; title: string }
  | { do: "t3.pinThread"; link: ThreadLink; thread: T3Thread; pinned: boolean }
  | {
      do: "t3.linkPullRequest";
      link: ThreadLink;
      thread: T3Thread;
      pullRequest: PullRequest;
    };

export interface Plan {
  steps: Step[];
  /** Why something was left out, and how often. */
  skipped: Map<string, number>;
  /** Actionable details about skipped projects or environment caveats. */
  notices: string[];
  /** T3 project id → Orca repo id, for projects both sides have. */
  pairs: Map<string, string>;
}

interface Pair {
  project: T3Project | null;
  repo: OrcaRepo | null;
}

export function makePlan(
  t3: T3Side,
  orca: OrcaSide,
  links: Links,
  map: PathMap,
  options: PlanOptions,
  files: FileFacts,
): Plan {
  return new Planner(t3, orca, links, map, options, files).run();
}

/** The pull request number Orca can link: it takes a bare number for GitHub only. */
export const githubNumber = (thread: T3Thread): number | null =>
  thread.pullRequest?.host === "github.com" ? thread.pullRequest.number : null;

const CONTINUED = "continued on both sides; each keeps its own version";

function parseJournalRevision(revision: string | undefined): { epoch: string; sequence: number } | null {
  if (!revision) return null;
  const sep = revision.lastIndexOf(":");
  if (sep <= 0) return null;
  const epoch = revision.slice(0, sep);
  const sequence = Number(revision.slice(sep + 1));
  return epoch && Number.isSafeInteger(sequence) && sequence >= 0 ? { epoch, sequence } : null;
}

class Planner {
  private readonly steps: Step[] = [];
  private readonly skipped = new Map<string, number>();
  private readonly notices: string[] = [];
  private readonly pairs = new Map<string, string>();
  private readonly toOrca: boolean;
  private readonly toT3: boolean;
  private readonly sessionsByKey = new Map<string, OrcaSession>();
  private readonly linkByThread = new Map<string, ThreadLink>();
  private readonly linkByKey = new Map<string, ThreadLink>();
  private readonly sessionsByChat = new Map<string, OrcaSession>();
  private readonly plannedSessions = new Set<string>();
  /** A project-wide import here would also import fragments of a multi-harness chat. */
  private readonly avoidBulk = new Set<string>();
  /** Conversations of every T3 Code thread, also archived ones and those of subagents. */
  private readonly keysInT3 = new Set<string>();
  /** Threads this plan adds to Orca, whose step carries everything about them. */
  private readonly adding = new Set<string>();
  /** A changed native handle or journal must also block linked file refreshes. */
  private readonly protectedThreads = new Set<string>();
  /** Links freshly recovered in this run (distinct from persisted dirty `title: null` links). */
  private readonly recovered = new Set<ThreadLink>();
  private readonly t3: T3Side;
  private readonly orca: OrcaSide;
  private readonly links: Links;
  private readonly map: PathMap;
  private readonly options: PlanOptions;
  private readonly files: FileFacts;

  constructor(
    t3: T3Side,
    orca: OrcaSide,
    links: Links,
    map: PathMap,
    options: PlanOptions,
    files: FileFacts,
  ) {
    this.t3 = t3;
    this.orca = orca;
    this.links = links;
    this.map = map;
    this.options = options;
    this.files = files;
    this.toOrca = options.directions.has("t3-to-orca");
    this.toT3 = options.directions.has("orca-to-t3");
    for (const session of orca.sessions) {
      this.sessionsByKey.set(conversationKey(session.agent, session.id), session);
      if (session.chatId) this.sessionsByChat.set(session.chatId, session);
      for (const alias of session.aliases ?? []) this.keysInT3.add(alias);
      if ((session.switches?.length || session.historyUnavailable) && session.cwd) {
        const place = this.placeOf(session.cwd);
        if (place) this.avoidBulk.add(place.repo.id);
      }
    }
    for (const link of links.threads) {
      const chat = link.chatId && this.sessionsByChat.get(link.chatId);
      // An Orca chat can change its provider id in place. Neither id is a new conversation.
      if (chat && conversationKey(chat.agent, chat.id) !== conversationKey(link.agent, link.session)) {
        const old = conversationKey(link.agent, link.session);
        link.aliases = [...new Set([...(link.aliases ?? []), old])];
        link.agent = chat.agent;
        link.session = chat.id;
        if (link.from === "t3") {
          delete link.file;
          delete link.written;
          delete link.history;
          link.kind = "shared";
        }
      }
      for (const alias of link.aliases ?? []) this.keysInT3.add(alias);
      this.indexLink(link);
    }
    for (const thread of t3.threads) {
      const key = this.keyOf(thread);
      if (key !== null) this.keysInT3.add(key);
      // Also the sessions of the agents it switched away from, which Orca lists as well.
      for (const { driver, nativeId } of thread.conversations) {
        const agent = orcaAgentOf(driver);
        if (agent === null) continue;
        const alias = conversationKey(agent, nativeId);
        this.keysInT3.add(alias);
        const cwd = thread.mixed && this.toT3 && this.sessionsByKey.get(alias)?.cwd;
        const place = cwd && this.placeOf(cwd);
        if (place) this.avoidBulk.add(place.repo.id);
      }
    }
  }

  run(): Plan {
    const pairs = this.pairProjects();
    const byProject = new Map(pairs.flatMap((pair) => (pair.project ? [[pair.project.id, pair]] : [])));
    const byRepo = new Map(pairs.flatMap((pair) => (pair.repo ? [[pair.repo.id, pair]] : [])));
    this.recoverLinks(byProject);
    this.planThreads(byProject);
    this.planSessions(byRepo);
    this.planLinked(byProject);
    return { steps: this.steps, skipped: this.skipped, notices: this.notices, pairs: this.pairs };
  }

  private skip(reason: string): void {
    this.skipped.set(reason, (this.skipped.get(reason) ?? 0) + 1);
  }

  private notice(message: string): void {
    if (!this.notices.includes(message)) this.notices.push(message);
  }

  // Projects

  private pairProjects(): Pair[] {
    const { canonical } = this.files;
    const free = new Map(this.orca.repos.map((repo) => [repo.id, repo]));
    const pairs: Pair[] = [];
    for (const project of this.t3.projects) {
      const link = this.links.projects.find((entry) => entry.t3 === project.id);
      const path = this.map.toOrca(project.root);
      const repo =
        (link && free.get(link.orca)) ??
        (path === null
          ? undefined
          : [...free.values()].find((entry) => samePath(canonical(entry.path), canonical(path))));
      if (repo) free.delete(repo.id);
      if (!this.inScope(project, repo ?? null)) continue;
      if (repo) {
        this.pairs.set(project.id, repo.id);
        pairs.push({ project, repo });
        this.mergeProjectTitle(project, repo);
      } else if (this.toOrca && this.addsRepo(project, path, link !== undefined)) {
        pairs.push({ project, repo: null });
      }
    }
    for (const repo of free.values()) {
      if (!this.toT3 || !this.inScope(null, repo)) continue;
      if (!this.named && this.links.projects.some((entry) => entry.orca === repo.id)) {
        this.skip("project was removed from T3 Code");
        this.notice(
          `Skipped project ${JSON.stringify(repo.name)} (${repo.path}) — it was previously removed from T3 Code. Pass --project ${JSON.stringify(repo.name)} to restore it.`,
        );
        continue;
      }
      const root = this.map.toT3(repo.path);
      if (root === null) {
        this.skip("Orca project has no known folder on the T3 Code machine (use --map)");
        continue;
      }
      this.steps.push({ do: "t3.addProject", repo, root });
      pairs.push({ project: null, repo });
    }
    return pairs;
  }

  /** Projects were asked for by name, which also brings back one that was removed. */
  private get named(): boolean {
    return this.options.projects.length > 0;
  }

  private inScope(project: T3Project | null, repo: OrcaRepo | null): boolean {
    if (!this.named) {
      if (!project?.archived || this.options.archived) return true;
      this.skip("project is archived in T3 Code");
      this.notice(
        `Skipped archived project ${JSON.stringify(project.title)} (${project.root}) — pass --archived or --project ${JSON.stringify(project.title)} to include it.`,
      );
      return false;
    }
    return this.options.projects.some((wanted) => {
      const names = [project?.id, project?.title, repo?.id, repo?.name];
      const paths = [project?.root, repo?.path];
      return (
        names.some((name) => name?.toLowerCase() === wanted.toLowerCase()) ||
        paths.some((path) => path !== undefined && samePath(path, wanted))
      );
    });
  }

  private addsRepo(project: T3Project, path: string | null, wasLinked: boolean): boolean {
    if (wasLinked && !this.named) {
      this.skip("project was removed from Orca");
      this.notice(
        `Skipped project ${JSON.stringify(project.title)} (${project.root}) — it was previously removed from Orca. Pass --project ${JSON.stringify(project.title)} to restore it.`,
      );
      return false;
    }
    if (path === null) {
      this.skip("T3 Code project has no known folder on this machine (clone it, or use --map)");
      return false;
    }
    const { exists, git, warning } = this.files.folder(path);
    if (!exists) {
      this.skip("project folder no longer exists");
      return false;
    }
    const used = this.t3.threads.some((thread) => thread.projectId === project.id && !thread.empty);
    if (project.scratch && !used) return false;
    const name = project.scratch ? "T3 Scratch" : project.title;
    if (warning) this.notice(warning);
    this.steps.push({ do: "orca.addRepo", project, path, name, git, ...(warning ? { warning } : {}) });
    return true;
  }

  private mergeProjectTitle(project: T3Project, repo: OrcaRepo): void {
    const link = this.links.projects.find((entry) => entry.t3 === project.id);
    if (link) link.orca = repo.id;
    if (project.scratch) return;
    if (project.title === repo.name) {
      if (link) link.title = project.title;
      else this.links.projects.push({ t3: project.id, orca: repo.id, title: project.title });
      return;
    }
    const winner = this.merge(link?.title ?? null, project.title, repo.name);
    if (winner === "t3") {
      this.steps.push({ do: "orca.renameRepo", repo, project, title: project.title });
    } else if (winner === "orca") {
      this.steps.push({ do: "t3.renameProject", project, repo, title: repo.name });
    }
  }

  /**
   * Which side's value to carry over: the one that changed since both last agreed. When both did,
   * or nothing is known yet, `prefer` decides. Null when there is nothing to do this run.
   */
  private merge<T>(base: T | null, t3: T, orca: T): "t3" | "orca" | null {
    if (t3 === orca) return null;
    const { prefer } = this.options;
    const winner =
      base !== null && orca === base
        ? "t3"
        : base !== null && t3 === base
          ? "orca"
          : prefer === "skip"
            ? null
            : prefer;
    if (winner === null) this.skip("both sides changed it (--prefer decides)");
    return (winner === "t3" && !this.toOrca) || (winner === "orca" && !this.toT3) ? null : winner;
  }

  // Conversations

  private linkOfSession(session: OrcaSession): ThreadLink | undefined {
    return this.linkByKey.get(conversationKey(session.agent, session.id));
  }

  private indexLink(link: ThreadLink): void {
    this.linkByThread.set(link.t3, link);
    this.linkByKey.set(conversationKey(link.agent, link.session), link);
  }

  /** Links conversations both sides already have, from an earlier run or because they share it. */
  private recoverLinks(byProject: Map<string, Pair>): void {
    const { textId, importedId } = this.files;
    const byText = new Map(this.orca.sessions
      .filter((session) => isPortableAgent(session.agent))
      .map((session) => [session.id, session]));
    const byImport = new Map(this.orca.sessions.map((session) => [importedId(session), session]));
    const threads = this.t3.threads.filter(
      (thread) => !thread.subagent && !thread.busy && byProject.has(thread.projectId),
    );
    // Copies first: T3 Code can also have imported the session of one, as another thread.
    for (const thread of threads) {
      const agent = orcaAgentOf(thread.driver);
      if (agent === "pi" || agent === "claude") {
        const key = conversationKey(agent, relocatedId(textId(thread.id)));
        this.addLink(thread, this.sessionsByKey.get(key), "relocated", "t3");
      }
      this.addLink(thread, byText.get(textId(thread.id)), "text", "t3");
      this.addLink(thread, byImport.get(thread.id), "text", "orca");
    }
    for (const thread of threads) {
      if (!this.t3.local || this.options.textOnly) continue;
      const key = this.keyOf(thread);
      const session = key === null ? undefined : this.sessionsByKey.get(key);
      // Only a fresh chat can adopt a partial native session and receive the full history.
      if (thread.mixed && (!this.options.nativeHistory || session?.chatId ||
          !session || !this.available(session.agent))) continue;
      if (session?.switches?.length || session?.historyUnavailable) continue;
      const copied = session?.agent === "antigravity" && this.t3.local;
      const from = thread.id.startsWith("import:") && !this.options.nativeHistory ? "orca" : "t3";
      this.addLink(thread, session, copied ? "copy" : "shared", from);
    }
  }

  private keyOf({ driver, nativeId }: T3Thread): string | null {
    const agent = orcaAgentOf(driver);
    return agent !== null && nativeId !== null ? conversationKey(agent, nativeId) : null;
  }

  private addLink(
    thread: T3Thread,
    session: OrcaSession | undefined,
    kind: LinkKind,
    from: "t3" | "orca",
  ): void {
    if (!session || this.linkByThread.has(thread.id) || this.linkOfSession(session)) return;
    const link: ThreadLink = {
      t3: thread.id,
      agent: session.agent,
      session: session.id,
      ...{ kind, from, title: null, pinned: null, pullRequest: null, t3Seen: "", orcaSeen: "" },
      ...(kind === "shared" && session.agent === "codex" && thread.id.startsWith("import:") &&
          this.options.nativeHistory ? { sourceFile: session.file } : {}),
      ...(session.chatId ? { chatId: session.chatId, opened: true } : {}),
    };
    this.links.threads.push(link);
    this.recovered.add(link);
    this.indexLink(link);
  }

  private planThreads(byProject: Map<string, Pair>): void {
    if (!this.toOrca) return;
    const { options } = this;
    const users = this.worktreeUsers(byProject);
    const branches: { project: T3Project; thread: T3Thread; link: ThreadLink; detailed: boolean }[] = [];
    for (const thread of this.t3.threads) {
      const project = byProject.get(thread.projectId)?.project;
      if (!project || thread.subagent || (thread.empty && thread.nativeId === null)) continue;
      if (thread.archived && !options.archived) continue;
      if (options.since !== null && Date.parse(thread.updatedAt) < options.since) continue;
      let link = this.linkByThread.get(thread.id);
      const session = link && this.sessionsByKey.get(conversationKey(link.agent, link.session));
      const wantsChat =
        options.open === "all" || (options.open === "active" && !thread.settled && !thread.archived);
      const detailed = Boolean(options.nativeHistory && !thread.empty &&
        (!link || link.from === "t3") && (thread.runs?.length || thread.id.startsWith("import:")) &&
        (thread.driver !== "antigravity" || thread.runs?.some((r) => r.completedAt)));
      const key = this.keyOf(thread);
      if (detailed && !link && key && this.sessionsByKey.get(key)?.chatId) {
        this.skip("a native session already belongs to an Orca chat; kept that chat intact");
        continue;
      }
      if (session?.busy) {
        this.skip("chat is running a turn in Orca (the next run picks it up)");
        continue;
      }
      let replaces: ThreadLink | null = null;
      let sourceFile: string | undefined;
      if (link) {
        const history = link.history;
        if (history && session) {
          const source = history.source !== undefined ? history.source :
            link.kind === "shared" || link.kind === "copy" ? conversationKey(link.agent, link.session) : key;
          const current = thread.nativeId
            ? conversationKey(orcaAgentOf(thread.driver) ?? thread.driver, thread.nativeId) : null;
          const cursor = `${history.cursor.epoch}:${history.cursor.sequence}`;
          if (source !== current || session.chatId !== history.chatId || session.historyUnavailable ||
              (session.journalRevision && session.journalRevision !== cursor)) {
            this.protectedThreads.add(thread.id);
            this.skip("the linked harness or Orca history changed; kept both conversations");
            continue;
          }
          if (!thread.busy) {
            if (thread.fork && options.nativeHistory) branches.push({ project, thread, link, detailed });
            else this.updateHistory(project, thread, link, detailed);
          }
          continue;
        }
        if (session?.chatId) {
          link.opened = true;
          link.chatId ??= session.chatId;
        }
        const isSavedDirty = !this.recovered.has(link) && link.from === "t3" && link.title === null;
        const zombieAntigravity =
          link.from === "t3" &&
          link.kind === "copy" &&
          link.agent === "antigravity" &&
          !link.chatId &&
          !link.opened &&
          !this.orca.agents.includes("antigravity");

        if (zombieAntigravity) {
          if (this.options.textAgent && !thread.empty) {
            replaces = link;
            link = undefined;
          } else {
            this.notice(
              "Existing Antigravity copies cannot be opened because Antigravity CLI (agy) is not installed, and no textAgent (Claude/Codex) is available to convert them.",
            );
            this.skip(
              "Antigravity (agy) is not installed in Orca, and neither Claude nor Codex is available to continue it",
            );
            continue;
          }
        } else if (isSavedDirty && !session) {
          // Half-committed dirty link (title: null) with missing target session: re-migrate cleanly.
          replaces = link;
          link = undefined;
        } else if (
          isSavedDirty &&
          link.kind === "copy" &&
          link.agent === "antigravity" &&
          !link.chatId &&
          !link.opened &&
          Boolean(this.files.pollutedCopy?.(link)) &&
          this.files.untouched(link) &&
          this.files.privateStamp(link.session) !== null
        ) {
          replaces = link;
          link = undefined;
        } else {
          // Backfill native history on an existing v0.2.1 Orca chat that has no `link.history` yet.
          const canBackfillExistingChat =
            detailed &&
            !history &&
            link.from === "t3" &&
            !this.recovered.has(link) &&
            Boolean(session?.chatId) &&
            (!link.chatId || link.chatId === session!.chatId) &&
            !session!.switches?.length &&
            !session!.historyUnavailable &&
            !(link.kind === "copy" && !link.written);
          if (canBackfillExistingChat && session?.chatId) {
            const cursor = parseJournalRevision(session.journalRevision);
            const orcaMoved = link.orcaSeen !== "" && revisionOf(session) !== link.orcaSeen;
            const untouched = link.kind === "shared" || this.files.untouched(link);
            const eligible =
              cursor !== null &&
              !orcaMoved &&
              untouched &&
              (this.files.canBackfillHistory?.(link, session.chatId) ?? true);
            if (eligible && cursor) {
              if (thread.busy) {
                this.skip("thread is running a turn in T3 Code (the next run picks it up)");
                continue;
              }
              const driver = orcaAgentOf(thread.driver) ?? thread.driver;
              const source = thread.nativeId ? conversationKey(driver, thread.nativeId) : null;
              link.chatId = session.chatId;
              this.steps.push({
                do: "orca.history",
                project,
                thread,
                backfill: { chatId: session.chatId, source, cursor },
              });
              continue;
            }
            if (cursor !== null) {
              this.protectedThreads.add(thread.id);
              this.skip("the Orca chat already has user activity; kept its existing history");
              continue;
            }
          }

          // Existing linked thread whose Orca DB has no chat row (`session.chatId === null`)
          // when `--native-history` is requested: adopt cleanly and write native history.
          const missingNativeChat =
            detailed &&
            !history &&
            link.from === "t3" &&
            Boolean(session) &&
            session!.chatId === null &&
            !(link.kind === "copy" && !link.written);

          // Honour an explicit folder move without changing the original transcript.
          const mapped = session?.cwd && this.map.toOrca(session.cwd);
          if (detailed && link.kind === "shared" && !link.opened && session?.cwd && mapped &&
              (link.agent === "claude" || link.agent === "pi") &&
              !samePath(this.files.canonical(session.cwd), this.files.canonical(mapped))) {
            sourceFile = session.file;
          }
          if (sourceFile || (this.outdated(thread, link) && !(detailed && this.available(link.agent)))) {
            replaces = link;
            link = undefined;
          } else if (missingNativeChat) {
            if (!this.canOpen(link.agent)) continue;
          } else if (isSavedDirty && session && !link.chatId && !link.opened) {
            // Half-committed dirty link whose session exists: finalize cleanly (and open if wanted).
          } else if ((!wantsChat && !detailed) || !session || link.opened || !this.canOpen(link.agent)) {
            continue;
          }
        }
      }
      // Another thread stands for this conversation already.
      const holder = key === null ? undefined : this.linkByKey.get(key);
      if (!link && holder !== undefined && holder !== replaces && !thread.mixed) continue;
      if (thread.busy) {
        this.skip("thread is running a turn in T3 Code (the next run picks it up)");
        continue;
      }
      const path = this.folderOf(thread, project);
      if (path === null) {
        this.skip("thread's folder does not exist on this machine");
        continue;
      }
      const copy = sourceFile && session
        ? { agent: session.agent, kind: "relocated" as const, session: relocatedId(this.files.textId(thread.id)) }
        : link ?? this.copyOf(thread, detailed);
      if (!copy) {
        if (orcaAgentOf(thread.driver) === "antigravity" && !this.orca.agents.includes("antigravity")) {
          this.skip(
            "Antigravity (agy) is not installed in Orca, and neither Claude nor Codex is available to continue it",
          );
        } else {
          this.skip("neither Claude nor Codex is there to continue this agent's conversation");
        }
        continue;
      }
      if (copy.kind === "text" && thread.empty) {
        this.skip("thread has no messages to copy");
        continue;
      }
      const worktree =
        !project.scratch &&
        thread.worktreePath !== null &&
        path === this.map.toOrca(thread.worktreePath) &&
        !samePath(thread.worktreePath, project.root);
      const alone = users.get(pathKey(this.files.canonical(path)))?.length === 1;
      const copyKey = conversationKey(copy.agent, copy.session);
      if (this.plannedSessions.has(copyKey)) continue;
      this.plannedSessions.add(copyKey);
      const adopt = (wantsChat || detailed) && this.canOpen(copy.agent);
      const nativeHistory = detailed && adopt && !(link?.kind === "copy" && !link.written);
      if (detailed && adopt && !nativeHistory) {
        this.skip("kept an Antigravity session whose original copy could not be verified");
      }
      this.adding.add(thread.id);
      this.steps.push({
        do: "orca.addThread",
        thread,
        project,
        path,
        worktree: worktree ? (alone ? "own" : "shared") : null,
        kind: copy.kind,
        agent: copy.agent,
        session: copy.session,
        listed: link !== undefined,
        open: wantsChat && adopt && !link?.opened,
        nativeHistory,
        sourceFile,
        replaces,
      });
      if (nativeHistory) this.steps.push({ do: "orca.history", project, thread });
    }
    // A previously missing parent can arrive in this run, even after its child in the shell.
    // Reconcile the child once, without opening a tab or requiring a new T3 message.
    const pending = new Set(this.steps.flatMap((step) => step.do === "orca.history" ? [step.thread.id] : []));
    for (const { project, thread, link, detailed } of branches) {
      const fork = thread.fork!;
      const parent = this.linkByThread.get(fork.parentThreadId);
      const available = !!parent?.history?.seen && parent.history.chatId === parent.chatId &&
        this.sessionsByChat.has(parent.history.chatId);
      const importing = pending.has(fork.parentThreadId);
      const repair = !link.fork || !sameSource(link.fork, fork) ||
        (!link.fork.parentChatId && (available || importing)) ||
        (!!fork.sourceRunId && !link.fork.sourceItemId && importing);
      this.updateHistory(project, thread, link, detailed, repair);
    }
  }

  /** A native mirror and its journal must advance together. Never let a portable sync
   * repopulate the active Antigravity log directory ahead of the offline writer. */
  private updateHistory(
    project: T3Project, thread: T3Thread, link: ThreadLink, detailed: boolean, repair = false,
  ): void {
    const revision = link.kind === "copy" ? this.files.privateStamp(link.session) : thread.updatedAt;
    const refresh = link.kind !== "shared" && !!link.t3Seen && revision !== link.t3Seen;
    if (!refresh && !repair && link.history!.seen === thread.updatedAt) return;
    if (!this.options.nativeHistory) return this.skip("update native history with to-orca --native-history");
    if (!detailed || !revision) return this.skip("missing source history; kept the existing native chat");
    if (link.kind !== "shared" && !this.files.untouched(link)) return this.skip(CONTINUED);
    const path = refresh ? this.folderOf(thread, project) : undefined;
    if (path === null) return this.skip("thread's folder does not exist on this machine");
    this.steps.push({ do: "orca.history", project, thread, ...(path ? { refreshPath: path } : {}) });
  }

  /**
   * A copy of a mixed thread made before those went as text: its current agent's own session, which
   * starts with a summary of the turns before. While it is not a chat, a full copy takes its place.
   */
  private outdated(thread: T3Thread, link: ThreadLink): boolean {
    return thread.mixed && (link.kind === "shared" || link.kind === "copy") &&
      link.from === "t3" && !link.opened;
  }

  private available(agent: string): boolean {
    return opensAsOrcaChat(agent) && this.orca.agents.includes(agent) &&
      this.files.chatBlocker(agent) === null;
  }

  private canOpen(agent: string): boolean {
    if (!opensAsOrcaChat(agent)) return false;
    if (!this.orca.agents.includes(agent)) {
      this.skip(`chat not opened in Orca: ${agentName(agent)} is not installed there`);
      return false;
    }
    const blocker = this.files.chatBlocker(agent);
    if (blocker === null) return true;
    this.skip(`chat not opened in Orca: ${blocker}`);
    return false;
  }

  /** Where a thread's conversation belongs on Orca's machine: its project when its own is gone. */
  private folderOf(thread: T3Thread, project: T3Project): string | null {
    const own = this.map.toOrca(thread.worktreePath ?? project.root);
    if (own !== null && this.files.folder(own).exists) return own;
    const root = this.map.toOrca(project.root);
    return root !== null && this.files.folder(root).exists ? root : null;
  }

  /**
   * The best copy Orca can get of a thread it does not list yet. A mixed thread goes as text: only
   * T3 Code has all of its turns.
   */
  private copyOf(thread: T3Thread, detailed: boolean): Pick<ThreadLink, "kind" | "agent" | "session"> | null {
    const own = orcaAgentOf(thread.driver);
    if (
      own === "antigravity" &&
      this.orca.agents.includes(own) &&
      (!thread.mixed || (detailed && this.available(own))) &&
      thread.nativeId &&
      this.t3.local &&
      !this.options.textOnly &&
      this.files.privateStamp(thread.nativeId) !== null
    ) {
      return { kind: "copy", agent: own, session: thread.nativeId };
    }
    const agent = own && isPortableAgent(own) && (this.orca.agents.includes(own) || !this.options.textAgent)
      ? own : this.options.textAgent;
    return agent && { kind: "text", agent, session: this.files.textId(thread.id) };
  }

  private planSessions(byRepo: Map<string, Pair>): void {
    if (!this.toT3) return;
    const { options } = this;
    const recent = new Map<string, { sessions: OrcaSession[]; extra: number }>();
    for (const session of this.orca.sessions) {
      if (this.linkOfSession(session)) continue;
      if (this.keysInT3.has(conversationKey(session.agent, session.id))) continue;
      const place = session.cwd === null ? null : this.placeOf(session.cwd);
      if (!place || !byRepo.has(place.repo.id)) continue;
      if (session.historyUnavailable) {
        this.skip("Orca chat history could not be read completely");
        continue;
      }
      if (session.messageCount === 0) continue;
      const usedAt = Date.parse(session.updatedAt);
      const sharable =
        this.t3.local &&
        !options.textOnly &&
        !this.avoidBulk.has(place.repo.id) &&
        !session.switches?.length &&
        importsIntoT3(session.agent) &&
        Date.parse(session.savedAt) >= options.now - T3_IMPORT_WINDOW_MS;
      const group = recent.get(place.repo.id) ?? { sessions: [], extra: 0 };
      if (usedAt < options.sessionsSince) {
        if (sharable) recent.set(place.repo.id, { ...group, extra: group.extra + 1 });
      } else if (session.busy) {
        this.skip("chat is running a turn in Orca (the next run picks it up)");
      } else if (sharable) {
        recent.set(place.repo.id, { ...group, sessions: [...group.sessions, session] });
      } else {
        this.steps.push({
          do: "t3.addThread",
          session,
          repo: place.repo,
          worktreePath: this.worktreeInT3(place.workspace, place.repo),
          replaces: null,
        });
      }
    }
    for (const [repoId, { sessions, extra }] of recent) {
      if (sessions.length === 0) continue;
      const repo = byRepo.get(repoId)!.repo!;
      this.steps.push({ do: "t3.importRecent", repo, sessions, refresh: [], extra });
    }
  }

  private placeOf(cwd: string): { repo: OrcaRepo; workspace: OrcaWorkspace } | null {
    const path = this.files.canonical(cwd);
    const workspace = deepestContaining(
      this.orca.workspaces,
      (entry) => this.files.canonical(entry.path),
      path,
    );
    const repo = workspace && this.orca.repos.find((entry) => entry.id === workspace.repoId);
    return repo && workspace ? { repo, workspace } : null;
  }

  private worktreeInT3(workspace: OrcaWorkspace, repo: OrcaRepo): string | null {
    return workspace.main || !repo.git ? null : this.map.toT3(workspace.path);
  }

  /** Carries changes between conversations both sides have. */
  private planLinked(byProject: Map<string, Pair>): void {
    const threads = new Map(this.t3.threads.map((thread) => [thread.id, thread]));
    const workspaces = this.ownWorkspaces(byProject);
    const refresh = new Map<string, ThreadLink[]>();
    for (const link of this.links.threads) {
      const thread = threads.get(link.t3);
      const session = this.sessionsByKey.get(conversationKey(link.agent, link.session));
      const pair = thread && byProject.get(thread.projectId);
      // One side deleted it, or its project is out of scope: the other side keeps its copy.
      if (!thread || !session || !pair?.repo || this.adding.has(thread.id) ||
          this.protectedThreads.has(thread.id)) continue;
      if (thread.archived && !this.options.archived) continue;
      if (this.options.since !== null && Math.max(Date.parse(thread.updatedAt),
        Date.parse(session.updatedAt)) < this.options.since) continue;
      if (thread.busy || session.busy || session.historyUnavailable) continue;
      if (session.chatId) link.chatId ??= session.chatId;
      this.mergeTitle(link, thread, session);
      this.mergeWorkspace(link, thread, workspaces.get(thread.id));
      this.mergeContent(link, thread, session, pair, refresh);
    }
    for (const [repoId, stale] of refresh) {
      const step = this.steps.find(
        (entry) => entry.do === "t3.importRecent" && entry.repo.id === repoId,
      );
      if (step?.do === "t3.importRecent") step.refresh = stale;
      else {
        const repo = this.orca.repos.find((entry) => entry.id === repoId)!;
        this.steps.push({ do: "t3.importRecent", repo, sessions: [], refresh: stale, extra: 0 });
      }
    }
  }

  private mergeTitle(link: ThreadLink, thread: T3Thread, session: OrcaSession): void {
    // Without a chat, a title Orca cut from the first prompt is nobody's choice.
    const orcaTitle = session.chatId !== null || session.named ? session.title : thread.title;
    if (thread.title === orcaTitle) {
      if (link.title === null && !this.recovered.has(link) && link.from === "t3" &&
          session.chatId !== null && this.toOrca) {
        this.steps.push({ do: "orca.renameChat", link, chatId: session.chatId, title: thread.title });
        return;
      }
      link.title = thread.title;
      return;
    }
    const winner = this.merge(link.title, thread.title, orcaTitle);
    if (winner === "orca") {
      this.steps.push({ do: "t3.renameThread", link, title: orcaTitle });
    } else if (winner === "t3" && session.chatId !== null) {
      // Only a chat has a name Orca can change.
      const { chatId } = session;
      this.steps.push({ do: "orca.renameChat", link, chatId, title: thread.title });
    }
  }

  private mergeContent(
    link: ThreadLink,
    thread: T3Thread,
    session: OrcaSession,
    pair: Pair,
    refresh: Map<string, ThreadLink[]>,
  ): void {
    // Shared sessions have no mirror to publish and may still feed T3's own welcome import.
    if (link.history && link.kind !== "shared") return;
    const revision = revisionOf(session);
    if (link.orcaSeen === "") link.orcaSeen = revision;
    const orcaMoved = revision !== link.orcaSeen;
    if (link.kind === "shared") {
      // Orca reads the shared session itself. T3 Code shows what it imported until told again.
      if (!orcaMoved || !this.toT3) return;
      if (thread.hasRuns || !importsIntoT3(link.agent) || !this.t3.local) {
        link.orcaSeen = revision;
        return;
      }
      if (this.avoidBulk.has(pair.repo!.id)) {
        this.skip("kept an existing T3 Code import to avoid importing individual harness fragments");
        return;
      }
      const stale = refresh.get(pair.repo!.id) ?? [];
      stale.push(link);
      refresh.set(pair.repo!.id, stale);
      return;
    }
    const t3Revision =
      link.kind === "copy" ? (this.files.privateStamp(link.session) ?? "") : thread.updatedAt;
    if (link.t3Seen === "") link.t3Seen = t3Revision;
    const upgrade = link.kind === "text" && link.from === "t3" && link.file &&
      thread.mixed && thread.runs?.length && link.textVersion !== 2;
    const polluted =
      link.kind === "copy" &&
      link.from === "t3" &&
      link.agent === "antigravity" &&
      t3Revision !== "" &&
      Boolean(this.files.pollutedCopy?.(link));
    const t3Moved = t3Revision !== link.t3Seen || upgrade || polluted;
    if (link.from === "t3") {
      if (!t3Moved || !this.toOrca) return;
      if (orcaMoved || !this.files.untouched(link)) return this.skip(CONTINUED);
      const path = this.folderOf(thread, pair.project!);
      if (path !== null) this.steps.push({ do: "orca.refresh", thread, path, link });
    } else if (orcaMoved && this.toT3) {
      if (thread.hasRuns) return this.skip(CONTINUED);
      const place = session.cwd === null ? null : this.placeOf(session.cwd);
      this.steps.push({
        do: "t3.addThread",
        session,
        repo: pair.repo!,
        worktreePath: place && this.worktreeInT3(place.workspace, place.repo),
        replaces: link,
      });
    }
  }

  /**
   * Orca pins a workspace and links it to a pull request; T3 Code does so with a thread. The two
   * mean the same only where a worktree belongs to a single thread.
   */
  private ownWorkspaces(byProject: Map<string, Pair>): Map<string, OrcaWorkspace> {
    const users = this.worktreeUsers(byProject);
    const found = new Map<string, OrcaWorkspace>();
    for (const workspace of this.orca.workspaces) {
      const threads = users.get(pathKey(this.files.canonical(workspace.path)));
      if (!workspace.main && threads?.length === 1) found.set(threads[0]!, workspace);
    }
    return found;
  }

  /** The threads working in each worktree, by the key of its folder on Orca's machine. */
  private worktreeUsers(byProject: Map<string, Pair>): Map<string, string[]> {
    const users = new Map<string, string[]>();
    for (const thread of this.t3.threads) {
      if (!thread.worktreePath || thread.subagent || thread.archived) continue;
      const path = byProject.has(thread.projectId) ? this.map.toOrca(thread.worktreePath) : null;
      if (path === null) continue;
      const key = pathKey(this.files.canonical(path));
      users.set(key, [...(users.get(key) ?? []), thread.id]);
    }
    return users;
  }

  private mergeWorkspace(
    link: ThreadLink,
    thread: T3Thread,
    workspace: OrcaWorkspace | undefined,
  ): void {
    if (!workspace) return;
    const change: { pinned?: boolean; pullRequest?: number } = {};
    // Before both sides agreed once, a pin on either one counts.
    const pinned = this.merge(link.pinned ?? false, thread.pinned, workspace.pinned);
    if (thread.pinned === workspace.pinned) link.pinned = thread.pinned;
    else if (pinned === "t3") change.pinned = thread.pinned;
    else if (pinned === "orca") {
      this.steps.push({ do: "t3.pinThread", link, thread, pinned: workspace.pinned });
    }
    const t3Number = githubNumber(thread);
    if (t3Number === workspace.pullRequest) link.pullRequest = t3Number;
    else if (t3Number !== null && t3Number !== link.pullRequest) {
      if (this.toOrca) change.pullRequest = t3Number;
    } else if (workspace.pullRequest !== null && workspace.pullRequest !== link.pullRequest) {
      const pullRequest = this.pullRequestOf(workspace);
      if (this.toT3 && pullRequest) {
        this.steps.push({ do: "t3.linkPullRequest", link, thread, pullRequest });
      }
    }
    if (change.pinned !== undefined || change.pullRequest !== undefined) {
      this.steps.push({ do: "orca.updateWorkspace", link, workspace, ...change });
    }
  }

  private pullRequestOf(workspace: OrcaWorkspace): PullRequest | null {
    const repo = this.orca.repos.find((entry) => entry.id === workspace.repoId);
    const match = /^github\.com\/([^/]+\/[^/]+)$/i.exec(repo?.remoteKey ?? "");
    if (!match || workspace.pullRequest === null) return null;
    const repository = match[1]!;
    const number = workspace.pullRequest;
    const url = `https://github.com/${repository}/pull/${number}`;
    return { host: "github.com", repository, number, url };
  }
}
