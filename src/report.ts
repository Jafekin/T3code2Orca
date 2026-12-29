import { styleText } from "node:util";

import { agentName, orcaAgentOf } from "./agents.ts";
import { describeFork } from "./forks.ts";
import type { HarnessRun, LinkKind, T3Thread } from "./model.ts";
import type { Plan, Step } from "./plan.ts";
import { agentOfRun, runLabel, segments } from "./t3/history.ts";
import { plural } from "./util/misc.ts";

const LINES_PER_GROUP = 12;

const color = (format: "bold" | "dim" | "red" | "yellow" | "green", text: string): string =>
  process.stdout.isTTY && !process.env["NO_COLOR"] ? styleText(format, text) : text;

export const bold = (text: string): string => color("bold", text);
export const dim = (text: string): string => color("dim", text);
export const red = (text: string): string => color("red", text);
export const yellow = (text: string): string => color("yellow", text);
export const green = (text: string): string => color("green", text);

const quote = (title: string): string => {
  const line = title.replace(/\s+/g, " ").trim();
  return `"${line.length > 60 ? `${line.slice(0, 59)}…` : line}"`;
};

/** Compress adjacent identical selections only. A return to an earlier agent is a new segment. */
function ranIn(thread: T3Thread): string {
  const runs = segments(thread.runs ?? []);
  if (runs.length) return runs.map((run, i) => runLabel(run, runs[i - 1])).join(" → ");
  return thread.conversations.map(({ driver }) => agentName(orcaAgentOf(driver) ?? driver)).join(" → ");
}

const HOW: Record<LinkKind, (agent: string) => string> = {
  shared: (agent) => `${agentName(agent)}, same session`,
  copy: (agent) => `${agentName(agent)}, copied session`,
  relocated: (agent) => `${agentName(agent)}, native copy in the mapped folder`,
  text: (agent) => `messages only, continues in ${agentName(agent)}`,
};

export interface Description {
  /** The project it belongs to, or "Updates". */
  group: string;
  /** The app it changes. */
  app: "Orca" | "T3 Code";
  text: string;
  /** No prompts, provider ids or session paths in a per-run preview. */
  runs?: ReturnType<typeof describeRuns>;
  fork?: ReturnType<typeof describeFork>;
  switches?: { fromAgent: string; toAgent: string; toModel?: string }[];
}

/** Describe the timeline without sending provider session ids, raw prompts or handoffs to stdout. */
export function describeRuns(runs: readonly HarnessRun[]) {
  const instances = new Map<string, number>();
  function instance(run: HarnessRun): number {
    const key = JSON.stringify([run.driver, run.instanceId]);
    const ordinal = instances.get(key) ?? instances.size + 1;
    instances.set(key, ordinal);
    return ordinal;
  }
  return runs.map((r) => ({
    ordinal: r.ordinal,
    agent: agentOfRun(r),
    instance: instance(r),
    model: r.model,
    effort: r.effort,
    session: r.session === null ? null : r.session + 1,
    status: r.status,
    ...(r.inherited ? { inherited: true } : {}),
    ...(r.startedAt ? { startedAt: r.startedAt } : {}),
    ...(r.completedAt ? { completedAt: r.completedAt } : {}),
  }));
}

export function describeStep(step: Step): Description {
  const app = step.do.startsWith("orca.") ? "Orca" : "T3 Code";
  const thread = step.do === "orca.history" || step.do === "orca.addThread" ||
    step.do === "orca.refresh" ? step.thread : null;
  const runs = thread?.runs;
  return {
    app, ...describe(step),
    ...(thread?.fork && step.do === "orca.history" ? { fork: describeFork(thread.id, thread.fork) } : {}),
    ...(step.do === "t3.addThread" && step.session.switches?.length
      ? { switches: step.session.switches } : {}),
    ...(runs?.length && (thread?.mixed || step.do === "orca.history" || segments(runs).length > 1)
      ? { runs: describeRuns(runs) }
      : {}),
  };
}

export const formatStep = ({ app, text }: Description): string => `→ ${app.padEnd(7)} ${text}`;

function describe(step: Step): { group: string; text: string } {
  switch (step.do) {
    case "orca.addRepo":
      return { group: step.name, text: `add project ${step.path}` };
    case "orca.renameRepo":
      return { group: step.title, text: `rename project ${quote(step.repo.name)}` };
    case "orca.addThread": {
      const place = step.open ? "open chat" : "add to Session History";
      const how = [
        ...(step.thread.mixed && !step.nativeHistory ? [ranIn(step.thread)] : []),
        HOW[step.kind](step.agent),
        ...(step.replaces === null
          ? []
          : [step.replaces.kind === "copy" ? "replaces the earlier copy" : "instead of sharing"]),
      ];
      return {
        group: step.project.scratch ? "T3 Scratch" : step.project.title,
        text: `${place} ${quote(step.thread.title)} (${how.join(", ")})`,
      };
    }
    case "orca.history": {
      const details = ranIn(step.thread);
      const fork = step.thread.fork;
      const relation = fork ? `, ${fork.sideChat ? "side chat" : "fork"}` +
        (fork.sourceOrdinal ? ` at parent turn ${fork.sourceOrdinal}` : "") : "";
      const scope = step.thread.runs?.length
        ? plural(step.thread.runs.length, "turn") : "imported messages and saved tools";
      return {
        group: step.project.scratch ? "T3 Scratch" : step.project.title,
        text: `align native history ${quote(step.thread.title)} (${scope}${details ? ", " + details : ""}` +
          relation + (step.refreshPath ? ", refresh session copy)" : ")"),
      };
    }
    case "orca.refresh":
      return { group: "Updates", text: `newer version of ${quote(step.thread.title)}` };
    case "orca.renameChat":
      return { group: "Updates", text: `rename chat to ${quote(step.title)}` };
    case "orca.updateWorkspace": {
      const changes = [
        step.pinned === undefined ? "" : step.pinned ? "pin" : "unpin",
        step.pullRequest === undefined ? "" : `link PR #${step.pullRequest} to`,
      ].filter(Boolean);
      return {
        group: "Updates",
        text: `${changes.join(" and ")} workspace ${quote(step.workspace.name)}`,
      };
    }
    case "t3.addProject":
      return { group: step.repo.name, text: `add project ${step.root}` };
    case "t3.renameProject":
      return { group: step.title, text: `rename project ${quote(step.project.title)}` };
    case "t3.importRecent": {
      const parts = [
        step.sessions.length > 0
          ? `import ${plural(step.sessions.length, "conversation")} (Claude, Codex or Pi, same sessions)`
          : "",
        step.refresh.length > 0 ? `update ${plural(step.refresh.length, "conversation")}` : "",
        step.extra > 0
          ? `${step.extra} older ones come along: T3 Code imports a project's last 30 days at once`
          : "",
      ];
      return { group: step.repo.name, text: `${parts.filter(Boolean).join("; ")}` };
    }
    case "t3.addThread": {
      const verb = step.replaces ? "newer version of" : "add thread";
      const changes = step.session.switches ?? [];
      const agent = changes.length
        ? [agentName(changes[0]!.fromAgent),
            ...changes.map((s) => [agentName(s.toAgent), s.toModel].filter(Boolean).join(" · "))]
            .join(" → ")
        : agentName(step.session.agent);
      return {
        group: step.repo.name,
        text: `${verb} ${quote(step.session.title)} (${agent}, messages only)`,
      };
    }
    case "t3.renameThread":
      return { group: "Updates", text: `rename thread to ${quote(step.title)}` };
    case "t3.pinThread":
      return {
        group: "Updates",
        text: `${step.pinned ? "pin" : "unpin"} ${quote(step.thread.title)}`,
      };
    case "t3.linkPullRequest":
      return {
        group: "Updates",
        text: `link PR #${step.pullRequest.number} to ${quote(step.thread.title)}`,
      };
  }
}

export function formatPlan(plan: Plan, verbose: boolean): string {
  const out: string[] = [];
  const groups = new Map<string, string[]>();
  for (const step of plan.steps) {
    const description = describeStep(step);
    const { group } = description;
    groups.set(group, [...(groups.get(group) ?? []), formatStep(description)]);
  }
  for (const [group, lines] of groups) {
    out.push(`\n${bold(group)}`);
    const shown = verbose ? lines : lines.slice(0, LINES_PER_GROUP);
    for (const line of shown) out.push(`  ${line}`);
    if (shown.length < lines.length) {
      out.push(dim(`  … and ${lines.length - shown.length} more (--verbose lists all)`));
    }
  }
  if (plan.skipped.size > 0) {
    out.push(`\n${bold("Left alone")}`);
    for (const [reason, count] of plan.skipped) out.push(`  ${count} × ${reason}`);
  }
  if (plan.notices.length > 0) {
    out.push(`\n${bold("Notes")}`);
    for (const message of plan.notices) out.push(`  ${yellow("!")} ${message}`);
  }
  out.push("");
  return out.join("\n");
}

export function printPlan(plan: Plan, verbose: boolean): void {
  console.log(formatPlan(plan, verbose));
}
