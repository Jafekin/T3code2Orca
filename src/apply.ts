import { isPortableAgent, t3DriverOf } from "./agents.ts";
import {
  revisionOf,
  type Links,
  type OrcaSession,
  type OrcaWorkspace,
  type T3Thread,
  type ThreadLink,
} from "./model.ts";
import type { OrcaApi } from "./orca/api.ts";
import type { PathMap } from "./pathmap.ts";
import { githubNumber, type Plan, type Step } from "./plan.ts";
import { copyConversation, findInT3 } from "./sessions/antigravity.ts";
import { messagesStamp, writeTextSession } from "./sessions/text.ts";
import {
  importedThreadId,
  type ImportedThread,
  type ImportSource,
  type T3Api,
} from "./t3/api.ts";
import { errorMessage } from "./util/misc.ts";
import { deepestContaining, realPath } from "./util/paths.ts";

export interface ApplyContext {
  t3: T3Api;
  orca: OrcaApi;
  links: Links;
  map: PathMap;
  /** Keeps the links on disk after every step, so an interrupted run loses none. */
  save: () => void;
  /** Stops between two steps. */
  signal: AbortSignal;
  onStep: (step: Step, failure: string | null, notes: string[]) => void;
}

/** How a conversation in Orca is named to T3 Code when its messages are imported. */
const importSource = (
  installationId: string,
  session: Pick<OrcaSession, "agent" | "id">,
  revision: number,
): ImportSource => ({
  environmentId: `orca:${installationId}`,
  threadId: `${session.agent}:${session.id}`,
  handoffId: `r${revision}`,
});

export const firstImportId = (installationId: string, session: OrcaSession): string =>
  importedThreadId(importSource(installationId, session, 1));

/** Runs the steps in order. A step that fails is reported and the others still run. */
export async function applyPlan(
  plan: Plan,
  context: ApplyContext,
): Promise<{ applied: number; failed: number }> {
  const run = new Run(plan, context);
  let applied = 0;
  let failed = 0;
  // Projects first: conversations go into them. Then T3 Code's own import, which can bring along
  // more than was asked for and so make a text import unnecessary.
  const order = ({ do: what }: Step) =>
    what === "orca.addRepo" || what === "t3.addProject" ? 0 : what === "t3.importRecent" ? 1 : 2;
  for (const step of [...plan.steps].sort((a, b) => order(a) - order(b))) {
    if (context.signal.aborted) break;
    const notes: string[] = [];
    let failure: string | null = null;
    try {
      await run.step(step, (note) => notes.push(note));
      applied++;
    } catch (error) {
      failure = errorMessage(error);
      failed++;
    }
    context.save();
    context.onStep(step, failure, notes);
  }
  return { applied, failed };
}

type Note = (text: string) => void;

class Run {
  private readonly t3: T3Api;
  private readonly orca: OrcaApi;
  private readonly links: Links;
  private readonly map: PathMap;
  private readonly repoOf: Map<string, string>;
  private readonly projectOf: Map<string, string>;
  private readonly workspaces = new Map<string, OrcaWorkspace[]>();
  /** What T3 Code's own import has made in this run, by the agent's id. */
  private imported = new Map<string, ImportedThread>();

  constructor(plan: Plan, context: ApplyContext) {
    this.t3 = context.t3;
    this.orca = context.orca;
    this.links = context.links;
    this.map = context.map;
    this.repoOf = new Map(plan.pairs);
    this.projectOf = new Map([...plan.pairs].map(([project, repo]) => [repo, project]));
  }

  async step(step: Step, note: Note): Promise<void> {
    switch (step.do) {
      case "orca.addRepo": {
        const repoId = await this.orca.addRepo(step.path, step.name, step.git);
        this.pair(step.project.id, repoId, step.project.title);
        return;
      }
      case "orca.renameRepo":
        await this.orca.renameRepo(step.repo.id, step.title);
        return this.pair(step.project.id, step.repo.id, step.title);
      case "orca.addThread":
        return this.addThreadToOrca(step, note);
      case "orca.refresh": {
        const { link, thread, path } = step;
        await this.write(link, thread, path);
        return;
      }
      case "orca.renameChat":
        await this.orca.renameChat(step.chatId, step.title);
        step.link.title = step.title;
        return;
      case "orca.updateWorkspace": {
        const { link, workspace, pinned, pullRequest } = step;
        await this.orca.updateWorkspace(workspace.id, {
          ...(pinned === undefined ? {} : { isPinned: pinned }),
          ...(pullRequest === undefined ? {} : { linkedPR: pullRequest }),
        });
        if (pinned !== undefined) link.pinned = pinned;
        if (pullRequest !== undefined) link.pullRequest = pullRequest;
        return;
      }
      case "t3.addProject": {
        const projectId = await this.t3.createProject(step.repo.name, step.root);
        this.pair(projectId, step.repo.id, step.repo.name);
        return;
      }
      case "t3.renameProject":
        await this.t3.renameProject(step.project.id, step.title);
        return this.pair(step.project.id, step.repo.id, step.title);
      case "t3.importRecent":
        return this.importRecent(step, note);
      case "t3.addThread":
        return this.addThreadToT3(step, note);
      case "t3.renameThread":
        await this.t3.renameThread(step.link.t3, step.title);
        step.link.title = step.title;
        return;
      case "t3.pinThread":
        await this.t3.pinThread(step.link.t3, step.pinned);
        step.link.pinned = step.pinned;
        return;
      case "t3.linkPullRequest":
        await this.t3.linkPullRequest(step.link.t3, step.pullRequest);
        step.link.pullRequest = step.pullRequest.number;
        return;
    }
  }

  private pair(t3: string, orca: string, title: string): void {
    this.repoOf.set(t3, orca);
    this.projectOf.set(orca, t3);
    const link = this.links.projects.find((entry) => entry.t3 === t3);
    if (link) Object.assign(link, { orca, title });
    else this.links.projects.push({ t3, orca, title });
  }

  // T3 Code → Orca

  private async addThreadToOrca(
    step: Extract<Step, { do: "orca.addThread" }>,
    note: Note,
  ): Promise<void> {
    const { thread, path, agent, session, kind } = step;
    const repoId = this.repoOf.get(step.project.id);
    if (!repoId) throw new Error("Its project is not in Orca.");
    let link = this.links.threads.find((entry) => entry.t3 === thread.id);
    if (!link) {
      link = {
        t3: thread.id,
        agent,
        session,
        kind,
        from: "t3",
        title: null,
        pinned: null,
        pullRequest: null,
        t3Seen: "",
        orcaSeen: "",
      };
      if (!step.listed) await this.write(link, thread, path);
      this.links.threads.push(link);
    }
    const workspace = await this.workspaceFor(repoId, path, step.worktree !== null);
    if (step.worktree === "own" && !workspace.main) await this.dressUp(workspace, thread, link);
    if (!step.open) {
      link.title ??= thread.title;
      return;
    }
    const chatId = await this.orca.openChat({ workspaceId: workspace.id, agent, session });
    link.opened = true;
    await this.orca.renameChat(chatId, thread.title).catch((error: unknown) => {
      note(`its title was not carried over: ${errorMessage(error)}`);
    });
    link.title = thread.title;
  }

  /** Gives a worktree what its thread has, without overwriting what a person set in Orca. */
  private async dressUp(
    workspace: OrcaWorkspace,
    thread: T3Thread,
    link: ThreadLink,
  ): Promise<void> {
    const pullRequest = githubNumber(thread);
    const updates = {
      ...(workspace.autoNamed ? { displayName: thread.title } : {}),
      ...(thread.pinned && !workspace.pinned ? { isPinned: true } : {}),
      ...(pullRequest !== null && workspace.pullRequest === null ? { linkedPR: pullRequest } : {}),
    };
    if (Object.keys(updates).length === 0) return;
    await this.orca.updateWorkspace(workspace.id, updates);
    if (updates.isPinned) link.pinned = true;
    if (updates.linkedPR) link.pullRequest = updates.linkedPR;
  }

  /** Writes or renews the files Orca gets a conversation from. */
  private async write(link: ThreadLink, thread: T3Thread, cwd: string): Promise<void> {
    const { session: id, agent } = link;
    const { title, branch } = thread;
    if (link.kind === "copy") {
      const { baseDir } = this.t3.connection;
      const from = baseDir && findInT3(baseDir, id);
      if (!from) throw new Error("T3 Code no longer has this conversation's files.");
      const made = await copyConversation({ from, id, title, cwd, replace: link.written });
      Object.assign(link, { written: made.copy, t3Seen: made.original, orcaSeen: "" });
      return;
    }
    if (!isPortableAgent(agent)) throw new Error(`Cannot write a ${agent} session.`);
    const messages = await this.t3.messages(thread.id);
    if (messages.length === 0) throw new Error("The thread has no messages to copy.");
    if (link.file && messagesStamp(link.file) !== link.written) {
      throw new Error("The copy was continued in Orca just now, so it was left as it is.");
    }
    const model = t3DriverOf(agent) === thread.driver ? thread.model : null;
    const session = { agent, id, cwd, branch, title, model, messages };
    const file = writeTextSession(session, link.file);
    const written = messagesStamp(file)!;
    Object.assign(link, { file, written, t3Seen: thread.updatedAt, orcaSeen: "" });
  }

  private async workspaceFor(
    repoId: string,
    path: string,
    worktree: boolean,
  ): Promise<OrcaWorkspace> {
    const read = async () => {
      const list = await this.orca.workspacesOf(repoId);
      this.workspaces.set(repoId, list);
      return list;
    };
    const find = (list: OrcaWorkspace[]) =>
      deepestContaining(list, (entry) => realPath(entry.path), realPath(path));
    let found = find(this.workspaces.get(repoId) ?? (await read()));
    if (worktree && found && !found.main && !found.visible) {
      await this.orca.showWorktree(repoId, found.path);
      found = find(await read());
    }
    const main = this.workspaces.get(repoId)?.find((entry) => entry.main);
    if (!found && !main) throw new Error(`Orca has no workspace for ${path}.`);
    return (found ?? main)!;
  }

  // Orca → T3 Code

  private projectFor(repoId: string): string {
    const projectId = this.projectOf.get(repoId);
    if (!projectId) throw new Error("Its project is not in T3 Code.");
    return projectId;
  }

  private async importRecent(
    step: Extract<Step, { do: "t3.importRecent" }>,
    note: Note,
  ): Promise<void> {
    const projectId = this.projectFor(step.repo.id);
    const root = this.map.toT3(step.repo.path)!;
    await this.t3.importRecent({ id: projectId, root });
    for (const link of step.refresh) link.orcaSeen = "";
    this.imported = await this.t3.importedThreads();
    await this.dropEchoes();
    const missing: OrcaSession[] = [];
    for (const session of step.sessions) {
      if (!(await this.linkImported(session))) missing.push(session);
    }
    if (missing.length === 0) return;
    note(`T3 Code's import left out ${missing.length}, added with their messages instead`);
    const failures: string[] = [];
    for (const session of missing) {
      await this.importText({ session, projectId, worktreePath: null, replaces: null }).catch(
        (error: unknown) => failures.push(`"${session.title}": ${errorMessage(error)}`),
      );
    }
    if (failures.length > 0) throw new Error(failures.join("; "));
  }

  /** T3 Code's import reads every session there is, also those this tool wrote for Orca. */
  private async dropEchoes(): Promise<void> {
    for (const { kind, from, session } of this.links.threads) {
      const echo = kind === "text" && from === "t3" ? this.imported.get(session) : undefined;
      if (echo && !echo.used) await this.t3.deleteThread(echo.id);
    }
  }

  /** Links a conversation T3 Code's own import has brought in. False when it has not. */
  private async linkImported(session: OrcaSession): Promise<boolean> {
    const thread = this.imported.get(session.id);
    if (!thread) return false;
    const link: ThreadLink = {
      t3: thread.id,
      agent: session.agent,
      session: session.id,
      kind: "shared",
      from: "orca",
      title: thread.title,
      pinned: null,
      pullRequest: null,
      t3Seen: "",
      orcaSeen: revisionOf(session),
      ...(session.chatId === null ? {} : { opened: true }),
    };
    this.links.threads.push(link);
    if ((session.chatId !== null || session.named) && session.title !== thread.title) {
      await this.t3.renameThread(thread.id, session.title);
      link.title = session.title;
    }
    // T3 Code files what it imports under the finished threads. An open chat is not finished.
    if (session.open && thread.settled) await this.t3.activateThread(thread.id);
    return true;
  }

  private async addThreadToT3(
    step: Extract<Step, { do: "t3.addThread" }>,
    note: Note,
  ): Promise<void> {
    const { session, worktreePath, replaces } = step;
    if (!replaces && (await this.linkImported(session))) return;
    const projectId = this.projectFor(step.repo.id);
    const omitted = await this.importText({ session, projectId, worktreePath, replaces });
    if (omitted > 0) note(`${omitted} messages in the middle did not fit`);
  }

  private async importText(input: {
    session: OrcaSession;
    projectId: string;
    worktreePath: string | null;
    replaces: ThreadLink | null;
  }): Promise<number> {
    const { session, projectId, worktreePath, replaces } = input;
    const messages = await this.orca.messages(session);
    if (messages.length === 0) throw new Error("The conversation has no messages to copy.");
    if (replaces) await this.assertUnused(replaces.t3);
    const revision = (replaces?.revision ?? 0) + 1;
    const provider = await this.providerFor(session);
    const { threadId, omitted } = await this.t3.importText({
      source: importSource(this.orca.connection.installationId, session, revision),
      ...{ projectId, title: session.title, worktreePath },
      // The main checkout's branch is whatever is checked out, not the thread's.
      branch: worktreePath === null ? null : session.branch,
      ...provider,
      messages,
    });
    if (!session.open) await this.t3.settleThread(threadId);
    if (replaces) {
      const older = replaces.t3;
      await this.assertUnused(older);
      Object.assign(replaces, { t3: threadId, revision, orcaSeen: revisionOf(session) });
      await this.t3.deleteThread(older);
      return omitted;
    }
    this.links.threads.push({
      t3: threadId,
      agent: session.agent,
      session: session.id,
      kind: "text",
      from: "orca",
      title: session.title,
      pinned: null,
      pullRequest: null,
      t3Seen: "",
      orcaSeen: revisionOf(session),
      revision,
      ...(session.chatId === null ? {} : { opened: true }),
    });
    return omitted;
  }

  /** A turn may have started in the copy since the plan was made. Then it is no longer a copy. */
  private async assertUnused(threadId: string): Promise<void> {
    if (await this.t3.hasRuns(threadId)) {
      throw new Error("The copy was continued in T3 Code just now, so it was left as it is.");
    }
  }

  /** The T3 Code provider that continues a conversation: the same agent when it is set up there. */
  private async providerFor(session: OrcaSession): Promise<{ instanceId: string; model: string }> {
    const providers = await this.t3.providers();
    const ready = providers.filter((entry) => entry.enabled && entry.installed !== false);
    const driver = t3DriverOf(session.agent);
    const same = ready.find((entry) => entry.driver === driver);
    const chosen = same ?? ready.find((entry) => entry.models.length > 0) ?? ready[0];
    if (!chosen) throw new Error("T3 Code has no agent set up to continue it.");
    const slugs = chosen.models.map((model) => model.slug);
    const keeps = same && session.model !== null;
    const model =
      (keeps && (slugs.length === 0 || slugs.includes(session.model!)) ? session.model : null) ??
      chosen.models.find((entry) => entry.isDefault)?.slug ??
      slugs[0] ??
      session.model ??
      "default";
    return { instanceId: chosen.instanceId, model };
  }
}
