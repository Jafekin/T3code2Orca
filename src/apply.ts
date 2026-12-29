import { conversationKey, isPortableAgent, orcaAgentOf, t3DriverOf } from "./agents.ts";
import {
  revisionOf,
  type Links,
  type OrcaSession,
  type OrcaWorkspace,
  type T3Thread,
  type ThreadLink,
} from "./model.ts";
import { ChatRefused, type OrcaApi } from "./orca/api.ts";
import type { HistoryJob, HistoryResult } from "./orca/native.ts";
import type { PathMap } from "./pathmap.ts";
import { githubNumber, type Plan, type Step } from "./plan.ts";
import { copyConversation, findInT3, removeCopy } from "./sessions/antigravity.ts";
import { relocateSession } from "./sessions/relocate.ts";
import { messagesStamp, writeTextSession } from "./sessions/text.ts";
import {
  importedThreadId,
  type ImportedThread,
  type ImportSource,
  type T3Api,
  type T3Provider,
} from "./t3/api.ts";
import { isEffortOption } from "./t3/history.ts";
import { errorMessage } from "./util/misc.ts";
import { deepestContaining, realPath } from "./util/paths.ts";

export interface ApplyContext {
  t3: T3Api;
  orca: OrcaApi;
  links: Links;
  map: PathMap;
  /** Keeps the links on disk after every step, so an interrupted run loses none. */
  save: () => void;
  writeHistory?: (jobs: HistoryJob[]) => Promise<Map<string, HistoryResult>>;
  /** Stops between two steps. */
  signal: AbortSignal;
  onStep: (step: Step, failure: string | null, notes: string[]) => void;
}

/** How a conversation in Orca is named to T3 Code when its messages are imported. */
const importSource = (
  installationId: string,
  session: Pick<OrcaSession, "agent" | "id" | "chatId" | "switches">,
  revision: number,
): ImportSource => ({
  environmentId: `orca:${installationId}`,
  threadId: session.chatId && session.switches?.length
    ? `chat:${session.chatId}`
    : `${session.agent}:${session.id}`,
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
  const histories: Extract<Step, { do: "orca.history" }>[] = [];
  const failedCopies = new Set<string>();
  for (const step of [...plan.steps].sort((a, b) => order(a) - order(b))) {
    if (context.signal.aborted) break;
    if (step.do === "orca.history") {
      histories.push(step);
      continue;
    }
    const notes: string[] = [];
    let failure: string | null = null;
    try {
      await run.step(step, (note) => notes.push(note));
      applied++;
    } catch (error) {
      failure = errorMessage(error);
      if (step.do === "orca.addThread" || step.do === "orca.refresh") failedCopies.add(step.thread.id);
      failed++;
    }
    context.save();
    context.onStep(step, failure, notes);
  }
  // The writer runs only after the last runtime RPC. Unfinished imports retain the original
  // cursor and will be picked up again without creating another tab.
  if (histories.length && !context.signal.aborted) {
    const byThread = new Map(context.links.threads.map((link) => [link.t3, link]));
    const jobs = histories.flatMap(({ thread, refreshPath, backfill }) => {
      if (failedCopies.has(thread.id)) return [];
      const link = byThread.get(thread.id);
      const parent = thread.fork && byThread.get(thread.fork.parentThreadId);
      return link && (link.history || backfill) ? [{ thread, link, parent, refreshPath, backfill }] : [];
    });
    const results = jobs.length && context.writeHistory
      ? await context.writeHistory(jobs).catch((error: unknown) =>
          new Map(jobs.map(({ thread }) => [thread.id, { error: errorMessage(error) }] as const)))
      : new Map<string, HistoryResult>();
    context.save();
    for (const step of histories) {
      const result: HistoryResult | undefined = results.get(step.thread.id);
      const failure = result ? result.error ?? null : failedCopies.has(step.thread.id)
        ? "The session copy failed. Kept the previous history."
        : "Could not claim a fresh Orca chat for this history.";
      if (failure) failed++;
      else applied++;
      context.onStep(step, failure, failure ? [] : [
        `${result?.count} journal items, ${result?.switches} harness switches verified`,
      ]);
    }
  }
  return { applied, failed };
}

const UNOPENABLE_REFUSAL_REASONS = new Set([
  "notSignedIn",
  "cliMissing",
  "hostUnsupported",
  "agentCommandNotRunnable",
]);

function isAgentUnopenableError(error: unknown): boolean {
  if (error instanceof ChatRefused && UNOPENABLE_REFUSAL_REASONS.has(error.reason)) return true;
  if (!(error instanceof Error)) return false;
  return (
    error.name === "AgentModelCatalogUnavailableError" ||
    /AgentModelCatalogUnavailableError|model catalog unavailable|the agent is not signed in|the agent CLI is not installed|agent Command setting is not a runnable program/i.test(
      error.message,
    )
  );
}

function isOptionOrCatalogError(error: unknown): boolean {
  if (error instanceof ChatRefused && (error.reason === "optionRejected" || error.reason === "pickUnavailable")) {
    return true;
  }
  return isAgentUnopenableError(error);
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
        if (step.warning) note(step.warning);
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
    const workspace = await this.workspaceFor(repoId, path, step.worktree !== null);
    const linked = (entry: ThreadLink) => entry.t3 === thread.id && entry !== step.replaces;
    const existing = this.links.threads.find(linked);
    const isNew = !existing;
    const link: ThreadLink = existing ?? {
      t3: thread.id,
      agent,
      session,
      kind,
      from: "t3",
      ...(step.sourceFile ? { sourceFile: step.sourceFile } : {}),
      title: null,
      pinned: null,
      pullRequest: null,
      t3Seen: "",
      orcaSeen: "",
    };
    const commitLink = () => {
      if (!isNew) return;
      if (step.replaces) this.retire(step.replaces, note, link);
      if (!this.links.threads.includes(link)) this.links.threads.push(link);
    };

    if (isNew && !step.listed) await this.write(link, thread, path, step.replaces);
    if (!step.open && !step.nativeHistory) {
      if (step.worktree === "own" && !workspace.main) await this.dressUp(workspace, thread, link);
      link.title ??= thread.title;
      commitLink();
      return;
    }

    const open = { workspaceId: workspace.id, agent, session };
    const options = t3DriverOf(agent) === thread.driver && thread.model
      ? { model: thread.model, ...(thread.effort ? { effort: thread.effort } : {}) }
      : undefined;
    let chat: Awaited<ReturnType<OrcaApi["createChat"]>>;
    try {
      chat = await this.orca.createChat({ ...open, options }).catch((error: unknown) => {
        if (!options || !isOptionOrCatalogError(error)) throw error;
        note("Orca could not use this model selection. Its own default was kept.");
        return this.orca.createChat(open);
      });
    } catch (error) {
      // If the agent cannot open chats (e.g. agy not signed in / model catalog unavailable)
      // and we only needed a portable chat tab, keep a clean Session History link instead of
      // failing the entire migration or persisting a half-committed `title: null` link.
      if (!step.nativeHistory && isAgentUnopenableError(error)) {
        if (step.worktree === "own" && !workspace.main) await this.dressUp(workspace, thread, link);
        link.title ??= thread.title;
        commitLink();
        note(`Chat was not opened in Orca (${errorMessage(error)}); kept in Session History.`);
        return;
      }
      // On any fatal error (or native-history failure where a chat is required), never persist
      // a newly created half-committed link with `title: null`.
      throw error;
    }

    if (step.worktree === "own" && !workspace.main) await this.dressUp(workspace, thread, link);
    const chatId = chat.id;
    link.opened = true;
    link.chatId = chatId;
    if (chat.existing) {
      link.title ??= thread.title;
      commitLink();
      note("Orca already owns this chat. Kept its name, history and open state.");
      return;
    }
    if (chat.cursor && link.from === "t3" && step.nativeHistory) {
      const driver = orcaAgentOf(thread.driver) ?? thread.driver;
      const source = thread.nativeId ? conversationKey(driver, thread.nativeId) : null;
      link.history = { chatId, source, seen: "", cursor: chat.cursor };
    }
    await this.orca.renameChat(chatId, thread.title).catch((error: unknown) => {
      note(`its title was not carried over: ${errorMessage(error)}`);
    });
    link.title = thread.title;
    commitLink();
    if (!step.open && chat.cursor) await this.orca.closeChat(chatId);
  }

  /** Forgets the copy a full one replaced, and removes it while it is just what this tool wrote. */
  private retire(old: ThreadLink, note: Note, replacement?: ThreadLink): void {
    const index = this.links.threads.indexOf(old);
    if (index >= 0) this.links.threads.splice(index, 1);
    if (old.kind !== "copy" || old.written === undefined) return;
    if (replacement && replacement.kind === "copy" && replacement.session === old.session) return;
    if (!removeCopy(old.session, old.written)) {
      note("its earlier Antigravity copy was used since, so it stays in Session History");
    }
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
  private async write(
    link: ThreadLink,
    thread: T3Thread,
    cwd: string,
    replaces?: ThreadLink | null,
  ): Promise<void> {
    const { session: id, agent } = link;
    const { title, branch } = thread;
    if (link.kind === "relocated") {
      if (!thread.nativeId || !link.sourceFile) throw new Error("Missing original transcript.");
      const made = relocateSession({
        agent, session: id, cwd, nativeId: thread.nativeId, sourceFile: link.sourceFile,
        file: link.file, written: link.written,
      });
      Object.assign(link, made, { t3Seen: thread.updatedAt, orcaSeen: "" });
      return;
    }
    if (link.kind === "copy") {
      const { baseDir } = this.t3.connection;
      const from = baseDir && findInT3(baseDir, id);
      if (!from) throw new Error("T3 Code no longer has this conversation's files.");
      const replace =
        link.written ?? (replaces?.kind === "copy" && replaces.session === id ? replaces.written : undefined);
      const made = await copyConversation({ from, id, title, cwd, replace });
      Object.assign(link, { written: made.copy, t3Seen: made.original, orcaSeen: "" });
      return;
    }
    if (!isPortableAgent(agent)) throw new Error(`Cannot write a ${agent} session.`);
    const messages = await this.t3.messages(thread.id, thread.runs);
    if (messages.length === 0) throw new Error("The thread has no messages to copy.");
    if (!link.file && replaces?.kind === "text" && replaces.session === id && replaces.file &&
        messagesStamp(replaces.file) === replaces.written) {
      link.file = replaces.file;
      link.written = replaces.written;
    }
    if (link.file && messagesStamp(link.file) !== link.written) {
      throw new Error("The copy was continued in Orca just now, so it was left as it is.");
    }
    const model = t3DriverOf(agent) === thread.driver ? thread.model : null;
    const session = { agent, id, cwd, branch, title, model, messages, preserveTurns: thread.mixed };
    const file = writeTextSession(session, link.file, !link.file);
    const written = messagesStamp(file)!;
    Object.assign(link, { file, written, textVersion: 2, t3Seen: thread.updatedAt, orcaSeen: "" });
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
    const previous = await this.t3.importedThreads();
    await this.t3.importRecent({ id: projectId, root });
    for (const link of step.refresh) link.orcaSeen = "";
    this.imported = await this.t3.importedThreads();
    await this.dropEchoes(previous);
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
  private async dropEchoes(previous: Map<string, ImportedThread>): Promise<void> {
    for (const { kind, from, session, agent, file, written } of this.links.threads) {
      if (from !== "t3" || !file || !written || (kind !== "text" && kind !== "relocated")) continue;
      const key = conversationKey(agent, session);
      const echo = this.imported.get(key);
      if (!echo || echo.used || previous.has(key)) continue;
      if (this.links.threads.some((l) => l.t3 === echo.id) || !(await this.t3.isUnused(echo.id))) continue;
      await this.t3.deleteThread(echo.id);
      this.imported.delete(key);
    }
  }

  /** Links a conversation T3 Code's own import has brought in. False when it has not. */
  private async linkImported(session: OrcaSession): Promise<boolean> {
    if (session.switches?.length) return false;
    const thread = this.imported.get(conversationKey(session.agent, session.id));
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
      ...(session.chatId === null ? {} : { opened: true, chatId: session.chatId }),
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
    if (replaces) {
      const previous = importSource(this.orca.connection.installationId, session, replaces.revision ?? 1);
      const keys = [previous.threadId, `${session.agent}:${session.id}`, ...(replaces.aliases ?? [])];
      if (replaces.from !== "orca" || replaces.kind !== "text" ||
          !keys.some((threadId) => importedThreadId({ ...previous, threadId }) === replaces.t3)) {
        throw new Error("Could not verify ownership of the previous T3 Code import. Kept both sides.");
      }
      await this.assertUnused(replaces.t3);
    }
    const revision = (replaces?.revision ?? 0) + 1;
    const provider = providerFor(session, await this.t3.providers());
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
      if (threadId === older) throw new Error("T3 Code returned the previous thread. Kept it.");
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
      ...(session.chatId === null ? {} : { opened: true, chatId: session.chatId }),
    });
    return omitted;
  }

  /** A turn may have started in the copy since the plan was made. Then it is no longer a copy. */
  private async assertUnused(threadId: string): Promise<void> {
    if (!(await this.t3.isUnused(threadId))) {
      throw new Error("The copy was continued in T3 Code just now, so it was left as it is.");
    }
  }
}

/** Prefer the provider instance advertising the selected model. Send an effort only when
 * this exact model supports it, using that driver's own option id. */
export function providerFor(
  session: Pick<OrcaSession, "agent" | "model" | "effort">, providers: T3Provider[],
) {
  const ready = providers.filter((entry) => entry.enabled && entry.installed !== false);
  const driver = t3DriverOf(session.agent);
  const matching = ready.filter((entry) => entry.driver === driver);
  const same = matching.find((entry) => entry.models.some((m) => m.slug === session.model))
    ?? matching[0];
  const chosen = same ?? ready.find((entry) => entry.models.length > 0) ?? ready[0];
  if (!chosen) throw new Error("T3 Code has no agent set up to continue it.");
  const exact = same?.models.find((m) => m.slug === session.model);
  const model = exact?.slug ?? (same && !same.models.length ? session.model : null) ??
    chosen.models.find((entry) => entry.isDefault)?.slug ??
    chosen.models[0]?.slug ?? session.model ?? "default";
  const effort = session.effort;
  const descriptor = exact?.capabilities?.optionDescriptors?.find((opt) =>
    isEffortOption(opt.id) && opt.options?.some((o) => o.id === effort));
  return {
    instanceId: chosen.instanceId, model,
    ...(effort && descriptor ? { options: [{ id: descriptor.id, value: effort }] } : {}),
  };
}
