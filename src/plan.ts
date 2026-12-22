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
import type { PathMap } from "./pathmap.ts";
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
  /** The agent that continues a conversation whose own agent cannot. */
  textAgent: PortableAgent | null;
  now: number;
}

/** Questions about files, answered by the caller so that planning itself reads nothing. */
export interface FileFacts {
  /** The path without symlinks, when it is on this machine. */
  canonical: (path: string) => string;
  /** A folder that exists on Orca's machine, and whether it is the root of a Git checkout. */
  folder: (path: string) => { exists: boolean; git: boolean };
  /** Stamp of T3 Code's private copy of an Antigravity conversation. */
  privateStamp: (id: string) => string | null;
  /** Whether what this tool wrote for Orca is still just that. */
  untouched: (link: ThreadLink) => boolean;
  /** The session id a text copy of a thread gets. */
  textId: (threadId: string) => string;
  /** The id of the thread a session's first text import makes. */
  importedId: (session: OrcaSession) => string;
}

export type Step =
  | { do: "orca.addRepo"; project: T3Project; path: string; name: string; git: boolean }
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
    }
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

class Planner {
  private readonly steps: Step[] = [];
  private readonly skipped = new Map<string, number>();
  private readonly pairs = new Map<string, string>();
  private readonly toOrca: boolean;
  private readonly toT3: boolean;
  private readonly sessionsByKey = new Map<string, OrcaSession>();
  private readonly linkByThread = new Map<string, ThreadLink>();
  private readonly linkByKey = new Map<string, ThreadLink>();
  /** Conversations of every T3 Code thread, also archived ones and those of subagents. */
  private readonly keysInT3 = new Set<string>();
  /** Threads this plan adds to Orca, whose step carries everything about them. */
  private readonly adding = new Set<string>();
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
    }
    for (const link of links.threads) this.indexLink(link);
    for (const thread of t3.threads) {
      const key = this.keyOf(thread);
      if (key !== null) this.keysInT3.add(key);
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
    return { steps: this.steps, skipped: this.skipped, pairs: this.pairs };
  }

  private skip(reason: string): void {
    this.skipped.set(reason, (this.skipped.get(reason) ?? 0) + 1);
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
      if (!project?.archived) return true;
      this.skip("project is archived in T3 Code");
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
      return false;
    }
    if (path === null) {
      this.skip("T3 Code project has no known folder on this machine (clone it, or use --map)");
      return false;
    }
    const { exists, git } = this.files.folder(path);
    if (!exists) {
      this.skip("project folder no longer exists");
      return false;
    }
    const used = this.t3.threads.some((thread) => thread.projectId === project.id && !thread.empty);
    if (project.scratch && !used) return false;
    const name = project.scratch ? "T3 Scratch" : project.title;
    this.steps.push({ do: "orca.addRepo", project, path, name, git });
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
    const byText = new Map(this.orca.sessions.map((session) => [session.id, session]));
    const byImport = new Map(this.orca.sessions.map((session) => [importedId(session), session]));
    const threads = this.t3.threads.filter(
      (thread) => !thread.subagent && byProject.has(thread.projectId),
    );
    // Copies first: T3 Code can also have imported the session of one, as another thread.
    for (const thread of threads) {
      this.addLink(thread, byText.get(textId(thread.id)), "text", "t3");
      this.addLink(thread, byImport.get(thread.id), "text", "orca");
    }
    for (const thread of threads) {
      const key = this.keyOf(thread);
      const session = key === null ? undefined : this.sessionsByKey.get(key);
      const copied = session?.agent === "antigravity" && this.t3.local;
      const from = thread.id.startsWith("import:") ? "orca" : "t3";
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
    };
    this.links.threads.push(link);
    this.indexLink(link);
  }

  private planThreads(byProject: Map<string, Pair>): void {
    if (!this.toOrca) return;
    const { options } = this;
    const users = this.worktreeUsers(byProject);
    for (const thread of this.t3.threads) {
      const project = byProject.get(thread.projectId)?.project;
      if (!project || thread.subagent || (thread.empty && thread.nativeId === null)) continue;
      if (thread.archived && !options.archived) continue;
      if (options.since !== null && Date.parse(thread.updatedAt) < options.since) continue;
      const link = this.linkByThread.get(thread.id);
      const session = link && this.sessionsByKey.get(conversationKey(link.agent, link.session));
      const wantsChat =
        options.open === "all" || (options.open === "active" && !thread.settled && !thread.archived);
      if (link) {
        if (session?.chatId) link.opened = true;
        if (!wantsChat || !session || link.opened || !this.canOpen(link.agent)) continue;
      }
      // Another thread stands for this conversation already.
      const key = this.keyOf(thread);
      if (!link && key !== null && this.linkByKey.has(key)) continue;
      if (thread.busy) {
        this.skip("thread is running a turn in T3 Code (the next run picks it up)");
        continue;
      }
      const path = this.folderOf(thread, project);
      if (path === null) {
        this.skip("thread's folder does not exist on this machine");
        continue;
      }
      const copy = link ?? this.copyOf(thread);
      if (!copy) {
        this.skip("neither Claude nor Codex is there to continue this agent's conversation");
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
        open: wantsChat && this.canOpen(copy.agent),
      });
    }
  }

  private canOpen(agent: string): boolean {
    if (!opensAsOrcaChat(agent)) return false;
    if (this.orca.agents.includes(agent)) return true;
    this.skip(`chat not opened in Orca: ${agentName(agent)} is not installed there`);
    return false;
  }

  /** Where a thread's conversation belongs on Orca's machine: its project when its own is gone. */
  private folderOf(thread: T3Thread, project: T3Project): string | null {
    const own = this.map.toOrca(thread.worktreePath ?? project.root);
    if (own !== null && this.files.folder(own).exists) return own;
    const root = this.map.toOrca(project.root);
    return root !== null && this.files.folder(root).exists ? root : null;
  }

  /** The best copy Orca can get of a thread it does not list yet. */
  private copyOf(thread: T3Thread): Pick<ThreadLink, "kind" | "agent" | "session"> | null {
    const own = orcaAgentOf(thread.driver);
    if (
      own === "antigravity" &&
      thread.nativeId &&
      this.t3.local &&
      !this.options.textOnly &&
      this.files.privateStamp(thread.nativeId) !== null
    ) {
      return { kind: "copy", agent: own, session: thread.nativeId };
    }
    const agent = own && isPortableAgent(own) ? own : this.options.textAgent;
    return agent && { kind: "text", agent, session: this.files.textId(thread.id) };
  }

  private planSessions(byRepo: Map<string, Pair>): void {
    if (!this.toT3) return;
    const { options } = this;
    const recent = new Map<string, { sessions: OrcaSession[]; extra: number }>();
    for (const session of this.orca.sessions) {
      if (this.linkOfSession(session) || session.messageCount === 0) continue;
      if (this.keysInT3.has(conversationKey(session.agent, session.id))) continue;
      const place = session.cwd === null ? null : this.placeOf(session.cwd);
      if (!place || !byRepo.has(place.repo.id)) continue;
      const usedAt = Date.parse(session.updatedAt);
      const sharable =
        this.t3.local &&
        !options.textOnly &&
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
      if (!thread || !session || !pair?.repo || this.adding.has(thread.id)) continue;
      this.mergeTitle(link, thread, session);
      this.mergeWorkspace(link, thread, workspaces.get(thread.id));
      if (thread.busy || session.busy) continue;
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
      const stale = refresh.get(pair.repo!.id) ?? [];
      stale.push(link);
      refresh.set(pair.repo!.id, stale);
      return;
    }
    const t3Revision =
      link.kind === "copy" ? (this.files.privateStamp(link.session) ?? "") : thread.updatedAt;
    if (link.t3Seen === "") link.t3Seen = t3Revision;
    const t3Moved = t3Revision !== link.t3Seen;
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
