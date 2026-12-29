// Read-only comparison against what both runtimes return. The report includes titles and
// workspace paths, but never the prompts, replies or native session handles being compared.
import { conversationKey, orcaAgentOf } from "./agents.ts";
import { describeFork, forkLabel, sameSource } from "./forks.ts";
import type { Links, Message, OrcaSide, T3Side } from "./model.ts";
import type { OrcaApi } from "./orca/api.ts";
import { readChat } from "./orca/history.ts";
import { forkMarker, selection } from "./orca/timeline.ts";
import { describeRuns } from "./report.ts";
import type { T3Api } from "./t3/api.ts";
import { agentOfRun, segments, wordsOf } from "./t3/history.ts";
import { mapLimit } from "./util/misc.ts";

export async function auditLinks(
  links: Links, t3: T3Side, orca: OrcaSide,
  source: Pick<T3Api, "transcript">, target: Pick<OrcaApi, "connection" | "currentOptions">,
) {
  const byChat = new Map(orca.sessions.filter((s) => s.chatId).map((s) => [s.chatId, s]));
  const byThread = new Map(t3.threads.map((t) => [t.id, t]));
  const byProject = new Map(t3.projects.map((p) => [p.id, p]));
  const byWorkspace = new Map(orca.workspaces.map((w) => [w.id, w]));
  const byLink = new Map(links.threads.map((l) => [l.t3, l]));
  // Compare both ends after all pages have arrived. Do not retain any parent message text.
  const endpoints = new Map<string, Map<string, { position: number; itemId?: string }>>();
  const details = await mapLimit(links.threads, 3, async (link) => {
    const thread = byThread.get(link.t3);
    const session = link.chatId && byChat.get(link.chatId);
    const project = thread && byProject.get(thread.projectId);
    const workspace = session && session.workspaceId && byWorkspace.get(session.workspaceId);
    const runs = thread?.runs ?? [];
    const fork = thread?.fork;
    const parent = fork && byThread.get(fork.parentThreadId);
    const parentId = fork && byLink.get(fork.parentThreadId)?.chatId;
    const selections = segments(runs);
    const switches = runs.flatMap((r, i) => {
      const from = runs[i - 1];
      return from && agentOfRun(from) !== agentOfRun(r)
        ? [{ fromAgent: agentOfRun(from), toAgent: agentOfRun(r), toModel: r.model, run: r.id }] : [];
    });
    const base = {
      project: project?.scratch ? "T3 Scratch" : project?.title,
      title: thread?.title ?? link.title,
      kind: link.kind, agent: link.agent, model: thread?.model, effort: thread?.effort,
      sourcePath: thread?.worktreePath ?? project?.root,
      workspacePath: workspace ? workspace.path : undefined,
      branch: thread?.branch, pullRequest: thread?.pullRequest?.url, pinned: thread?.pinned,
      settled: thread?.settled, open: session ? session.open : undefined,
      runs: describeRuns(runs), switches: switches.length, segments: selections.length,
      sameHarnessChanges: Math.max(0, selections.length - 1 - switches.length),
      ...(fork && {
        fork: {
          ...describeFork(link.t3, fork), sourceMessage: link.fork?.sourceMessage,
          inheritedMessages: link.fork?.inheritedMessages,
          parentState: parentId && byChat.has(parentId) ? "linked" :
            !parent ? "missing" : parent.busy ? "busy" : "pending",
        },
      }),
    };
    if (!link.history) return { ...base, state: "not-inspected" };
    if (thread?.busy || (session && session.busy)) return { ...base, state: "busy" };
    if (!thread && session && session.chatId === link.history.chatId) {
      // A source can be removed independently. Confirm the retained Orca journal without
      // claiming a text match against a source that is no longer available.
      try {
        const { count, revision } = await readChat(target.connection, session.chatId, false);
        const { cursor } = link.history;
        return { ...base, state: "orca-only", orcaMessages: count,
          retainedRevision: revision === cursor.epoch + ":" + cursor.sequence };
      } catch {
        return { ...base, state: "unavailable" };
      }
    }
    if (!thread || !session || !session.chatId) return { ...base, state: "missing" };
    const id = session.chatId;
    try {
      const [rows, journal, current] = await Promise.all([
        source.transcript(thread.id),
        readChat(target.connection, id, true),
        target.currentOptions(id),
      ]);
      // Compare positions independently of the writer. A switch can have the correct
      // providers and model yet be attached to the wrong exchange.
      const messages: Message[] = [];
      let divider = fork?.sideChat ? 0 : undefined;
      const spans = new Map<string, { firstMessage: number; lastMessage: number }>();
      for (const row of rows) {
        if (row.item.type === "fork" && row.visibility === "synthetic" && row.item.targetThreadId === thread.id) {
          divider = messages.length;
        }
        const message = wordsOf(row);
        if (!message) continue;
        const index = messages.push(message);
        const run = row.item.runId;
        if (run) spans.set(run, { firstMessage: spans.get(run)?.firstMessage ?? index, lastMessage: index });
      }
      endpoints.set(thread.id, new Map(Array.from(spans, ([run, span]) => [
        run, { position: span.lastMessage, itemId: journal.wordIds[span.lastMessage - 1] },
      ])));
      const switchAfter = switches.map(({ run }) => {
        const span = spans.get(run);
        return span ? span.firstMessage - 1 : null;
      });
      const unmatchedSegments = selections.flatMap((run, i) => {
        const expected = selection(run, selections[i - 1]);
        const first = spans.get(run.id)?.firstMessage;
        return first && journal.markers.some((m) => m.offset === first - 1 &&
          m.presentation === expected.presentation && m.text === expected.text) ? [] : [i + 1];
      });
      const { cursor, seen } = link.history;
      const checks = {
        source: seen === thread.updatedAt,
        cursor: journal.revision === cursor.epoch + ":" + cursor.sequence,
        project: !!workspace && links.projects.some((p) =>
          p.t3 === thread.projectId && p.orca === workspace.repoId),
        title: session.title === thread.title,
        session: id === link.history.chatId &&
          conversationKey(session.agent, session.id) === conversationKey(link.agent, link.session),
        agent: orcaAgentOf(thread.driver) === session.agent,
        model: !thread.model || current?.model === thread.model,
        effort: !thread.effort || current?.effort === thread.effort,
        messages: journal.words.length === messages.length && messages.every((m, i) => {
          const actual = journal.words[i]!;
          return m.role === actual.role && m.text === actual.text && Date.parse(m.at) === Date.parse(actual.at);
        }),
        switches: journal.switches.length === switches.length && switches.every((s, i) => {
          const actual = journal.switches[i]!;
          return s.fromAgent === actual.fromAgent && s.toAgent === actual.toAgent &&
            s.toModel === (actual.toModel ?? null);
        }),
        switchPositions: journal.switchAfter.length === switchAfter.length &&
          switchAfter.every((n, i) => n === journal.switchAfter[i]),
        selectionLabels: unmatchedSegments.length === 0,
        ...(fork || link.fork ? {
          forkIdentity: !!fork && !!link.fork && sameSource(link.fork, fork) && link.fork.chatId === id,
          forkBoundary: !!fork && divider !== undefined && link.fork?.inheritedMessages === divider &&
            journal.markers.some((m) => m.itemId === forkMarker(thread.id) && m.offset === divider &&
              m.text === forkLabel(fork, link.fork?.sourceMessage)),
          forkParent: parentId && byChat.has(parentId)
            ? link.fork?.parentChatId === parentId && journal.forks.length === 1 &&
              journal.forks[0]?.sessionId === parentId && !journal.forks[0].missing &&
              journal.forks[0].offset === divider
            : !link.fork?.parentChatId && journal.forks.length === 0,
        } : {}),
      };
      const differences = Object.entries(checks).filter(([, ok]) => !ok).map(([field]) => field);
      return {
        ...base, state: differences.length ? "changed" : "matched", differences,
        runs: base.runs.map((run, i) => ({ ...run, ...spans.get(runs[i]!.id) })),
        switchAfter, orcaSwitchAfter: journal.switchAfter, unmatchedSegments,
        sourceMessages: messages.length, orcaMessages: journal.words.length,
        orcaModel: current?.model, orcaEffort: current?.effort,
      };
    } catch {
      return { ...base, state: "unavailable" };
    }
  });
  for (const [i, link] of links.threads.entries()) {
    const row = details[i]!;
    const fork = link.fork;
    if (!fork?.parentChatId || !("differences" in row)) continue;
    const point = fork.sourceRunId && endpoints.get(fork.parentThreadId)?.get(fork.sourceRunId);
    const matches = point ? point.position === fork.sourceMessage && point.itemId === fork.sourceItemId :
      !fork.sourceRunId && !fork.sourceMessage && !fork.sourceItemId;
    if (!matches) {
      row.differences.push("forkSourcePosition");
      row.state = "changed";
    }
  }
  const matched = details.filter((d) => d.state === "matched");
  const inspected = details.filter((d) => d.state !== "not-inspected");
  // A new local message changes the journal, but need not break either end of a fork.
  const verified = inspected.filter((d) => d.fork && "differences" in d &&
    !d.differences.some((name) => name.startsWith("fork")));
  return {
    native: inspected.length, matched: matched.length,
    orcaOnly: inspected.filter((d) => d.state === "orca-only").length,
    messages: matched.reduce((n, d) => n + ("sourceMessages" in d ? d.sourceMessages : 0), 0),
    multiHarness: matched.filter((d) => d.switches > 0).length,
    switches: matched.reduce((n, d) => n + d.switches, 0),
    sameHarnessChanges: matched.reduce((n, d) => n + d.sameHarnessChanges, 0),
    segments: matched.reduce((n, d) => n + d.segments, 0),
    sideChats: inspected.filter((d) => d.fork?.kind === "side").length,
    forks: inspected.filter((d) => d.fork?.kind === "fork").length,
    linkedParents: verified.filter((d) => d.fork?.parentState === "linked").length,
    anchored: verified.filter((d) => d.fork?.parentState === "linked" && d.fork.sourceMessage !== undefined).length,
    details,
  };
}
