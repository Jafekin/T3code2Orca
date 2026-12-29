import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import type { PortableAgent } from "./agents.ts";
import { applyPlan, firstImportId } from "./apply.ts";
import { auditLinks } from "./audit.ts";
import type { Links, OrcaSide, T3Side } from "./model.ts";
import { OrcaApi } from "./orca/api.ts";
import { OrcaConnection } from "./orca/connection.ts";
import { ManagedOrca } from "./orca/managed.ts";
import {
  installHistory,
  isBackfillableNativeChat,
  profileActive,
  requireNativeWriter,
} from "./orca/native.ts";
import { sideChats } from "./orca/side.ts";
import { parseMap, PathMap } from "./pathmap.ts";
import { makePlan, type Direction, type FileFacts, type Plan, type PlanOptions } from "./plan.ts";
import {
  bold,
  describeStep,
  dim,
  formatStep,
  green,
  printPlan,
  red,
  yellow,
  type Description,
} from "./report.ts";
import {
  antigravityChatBlocker,
  antigravityPreflight,
  conversationStamp,
  findInT3,
  hasPollutedTranscript,
  type AntigravityPreflightOptions,
} from "./sessions/antigravity.ts";
import { messagesStamp, textSessionId } from "./sessions/text.ts";
import { installationLinks, State } from "./state.ts";
import { T3Api } from "./t3/api.ts";
import { T3Connection } from "./t3/connection.ts";
import { acquireLock, fileStamp } from "./util/files.ts";
import { inspectFolder } from "./util/git.ts";
import { errorMessage, parseSince, plural, sleep, UserError } from "./util/misc.ts";
import { antigravityHome, expandHome, realPath, resolveOrcaDataDir, toolHome } from "./util/paths.ts";

const HELP = `t3code2orca — move and sync projects and agent conversations between T3 Code and Orca

Usage
  t3code2orca status                Show both apps and what is linked
  t3code2orca side [key]            List side chats, or open a parent and side chat side by side
  t3code2orca side --arrange        Move already open side chats to the right of their parents
  t3code2orca to-orca [options]     Migrate T3 Code → Orca
  t3code2orca to-t3 [options]       Migrate Orca → T3 Code
  t3code2orca sync [options]        Carry changes both ways; --watch keeps doing so

Run both apps. Quit Orca to apply --native-history. A dry run also works with Orca open.

What to include
  -p, --project <name|folder>   Only this project. Repeat for more.
      --since <30d|12h|date>    Only conversations used since then
                                (default: all of T3 Code's, the last 30d of Orca's)
      --archived                Also archived T3 Code projects and threads
      --open <active|all|none>  T3 Code threads that open as Orca chats; the others are
                                in Orca's Session History (default: active)

How to copy
      --native-history          to-orca only (Orca 1.4.304+, macOS & Linux). Restore
                                native turns, harness switches, forks and side chats offline
      --text-only               Copy the messages, never share the agent's own session
      --text-agent <claude|codex>  Continues conversations whose own agent cannot
      --prefer <t3|orca|skip>   Whose title wins when both sides changed it
                                (default: the side a migration starts from; t3 for sync)

Running
  -n, --dry-run                 Show the plan and stop
  -y, --yes                     Apply without asking
      --watch                   With sync: repeat until stopped
      --interval <60s>          Time between two rounds of --watch
      --verbose                 List every change. With status, compare linked native histories
      --json                    Print the status or migration plan and result as JSON

Finding the apps
      --t3-home <folder>        T3 Code data folder (default: ~/.t3)
      --t3-url <address>        A T3 Code server on another machine, such as http://nas:3773
      --t3-code <code>          Its pairing code, needed once: \`t3 auth pairing create\`
      --orca-home <folder>      Orca data folder
      --map <T3 folder>=<Orca folder>  Where a folder is on the other machine. Repeat for more.
`;

const COMMANDS: Record<string, readonly Direction[]> = {
  "to-orca": ["t3-to-orca"],
  "to-t3": ["orca-to-t3"],
  sync: ["t3-to-orca", "orca-to-t3"],
};

function readArguments(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: "string", short: "p", multiple: true, default: [] },
      since: { type: "string" },
      archived: { type: "boolean", default: false },
      open: { type: "string", default: "active" },
      "text-only": { type: "boolean", default: false },
      "native-history": { type: "boolean", default: false },
      arrange: { type: "boolean", default: false },
      "text-agent": { type: "string" },
      prefer: { type: "string" },
      "dry-run": { type: "boolean", short: "n", default: false },
      yes: { type: "boolean", short: "y", default: false },
      watch: { type: "boolean", default: false },
      interval: { type: "string", default: "60s" },
      verbose: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "t3-home": { type: "string" },
      "t3-url": { type: "string" },
      "t3-code": { type: "string" },
      "orca-home": { type: "string" },
      map: { type: "string", multiple: true, default: [] },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
}

type Flags = ReturnType<typeof readArguments>["values"];

export async function main(args: string[]): Promise<number> {
  try {
    let parsed: ReturnType<typeof readArguments>;
    try {
      parsed = readArguments(args);
    } catch (error) {
      const [problem] = errorMessage(error).split(/\.(?:\s|$)/);
      throw new UserError(`${problem}.`, "Run t3code2orca --help for the options.");
    }
    const { values: flags, positionals } = parsed;
    if (flags.version) {
      const manifest = new URL("../package.json", import.meta.url);
      console.log((JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version);
      return 0;
    }
    const [command, ...rest] = positionals;
    if (flags.help || command === undefined) {
      console.log(HELP);
      return 0;
    }
    if (command === "side") {
      if (rest.length > 1 || (rest.length && flags.arrange) || flags.watch || flags["native-history"] ||
          flags["text-only"] || flags.project.length || flags.since || flags["t3-url"] || flags["t3-home"] ||
          flags["t3-code"] || flags.map.length || flags.archived || flags.open !== "active") {
        throw new UserError("Use side [key] or side --arrange, with --dry-run, --json or --orca-home.");
      }
      return await showSides(flags, rest[0]);
    }
    if (flags.arrange) throw new UserError("--arrange works with side only.");
    if (rest.length > 0) throw new UserError(`Unexpected argument "${rest[0]}".`);
    if (flags["native-history"] && (command !== "to-orca" || flags["text-only"])) {
      throw new UserError("--native-history is for to-orca only and cannot be combined with --text-only.");
    }
    if (command === "status") return await showStatus(flags);
    const directions = COMMANDS[command];
    if (!directions) {
      throw new UserError(
        `Unknown command "${command}".`,
        "Use status, side, to-orca, to-t3 or sync. See t3code2orca --help.",
      );
    }
    if (flags.watch && command !== "sync") throw new UserError("--watch works with sync only.");
    return await migrate(flags, new Set(directions));
  } catch (error) {
    if (!(error instanceof UserError)) {
      console.error(red(`t3code2orca failed: ${errorMessage(error)}`));
      if (process.env["DEBUG"] && error instanceof Error) console.error(error.stack);
      return 1;
    }
    console.error(red(error.message));
    if (error.hint) console.error(error.hint);
    return 1;
  }
}

async function showSides(flags: Flags, key?: string): Promise<number> {
  const release = (key || flags.arrange) && !flags["dry-run"] ? acquireLock(toolHome()) : () => {};
  try {
    const c = await OrcaConnection.open(flags["orca-home"]);
    try {
      const result = await sideChats(c, installationLinks(toolHome(), c.installationId), {
        key, arrange: flags.arrange, dryRun: flags["dry-run"],
      });
      if (flags.json) console.log(JSON.stringify(result));
      else {
        for (const row of result.chats) {
          const point = row.turn ? `turn ${row.turn}` : row.anchor === "run" ? "run" : "thread only";
          const at = row.sourceMessage ? `, message ${row.sourceMessage}` : "";
          console.log(`${row.key}  ${JSON.stringify(row.parentTitle ?? row.parent)} → ${JSON.stringify(row.title)}` +
            `  (${point}${at}, ${row.layout}${row.action ? ", " + row.action : ""})`);
          if (row.error) console.error(red(row.error));
        }
        if (!result.chats.length) console.log("No migrated side chats. Import them with to-orca --native-history.");
        else if (!key) console.log("Open a pair with t3code2orca side <key>.");
      }
      return result.failed ? 1 : 0;
    } finally {
      await c.close();
    }
  } finally {
    release();
  }
}

function choice<T extends string>(flag: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((entry) => entry === value);
  if (!found) throw new UserError(`--${flag} takes ${allowed.join(", ")}, not "${value}".`);
  return found;
}

function readInterval(value: string): number {
  const match = /^(\d+)\s*(s|m|h)?$/i.exec(value.trim());
  const unit = { s: 1e3, m: 60e3, h: 3600e3 }[(match?.[2] ?? "s").toLowerCase()]!;
  const ms = Number(match?.[1]) * unit;
  if (!match || ms < 10_000) throw new UserError("--interval takes 10s or more, such as 60s or 5m.");
  return ms;
}

/** Both apps, connected, with what this tool remembers about them. */
class Apps {
  readonly t3: T3Api;
  readonly orca: OrcaApi;
  readonly state: State;

  private constructor(t3: T3Api, orca: OrcaApi, state: State) {
    this.t3 = t3;
    this.orca = orca;
    this.state = state;
  }

  static async open(flags: Flags, keptT3?: T3Connection): Promise<Apps> {
    // Orca first: its check is instant, while signing in to T3 Code starts a command.
    const orca = await OrcaConnection.open(flags["orca-home"]);
    const t3 =
      keptT3 ??
      (await T3Connection.open({
        baseDir: flags["t3-home"],
        url: flags["t3-url"],
        code: flags["t3-code"],
      }));
    const state = new State(toolHome(), t3.environmentId, orca.installationId);
    return new Apps(new T3Api(t3), new OrcaApi(orca), state);
  }

  async plan(flags: Flags, directions: ReadonlySet<Direction>) {
    const [t3, orca] = await Promise.all([
      this.t3.read({
        natives: flags.archived || directions.has("orca-to-t3") ? "all" : "current",
        cache: this.state.native,
      }),
      this.orca.read({ histories: directions.has("orca-to-t3") || flags["native-history"] }),
    ]);
    const rules = flags.map.map(parseMap);
    const map = new PathMap(rules, t3.local).withClones(t3.projects, orca.repos);
    const options = readOptions(flags, directions, orca);
    const plan = makePlan(t3, orca, this.state.links, map, options, this.facts());
    if (directions.has("t3-to-orca")) {
      for (const warning of collectAntigravityWarnings(plan, t3, orca, this.state.links, map, flags.archived)) {
        if (!plan.notices.includes(warning)) plan.notices.push(warning);
      }
    }
    return { plan, map };
  }

  private facts(): FileFacts {
    const { baseDir, environmentId } = this.t3.connection;
    const { installationId, dataDir } = this.orca.connection;
    // Read once a plan: every Antigravity thread asks.
    let antigravity: { blocker: string | null } | undefined;
    const folders = new Map<string, ReturnType<typeof inspectFolder>>();
    return {
      canonical: realPath,
      folder: (path) => {
        let info = folders.get(path);
        if (!info) {
          info = inspectFolder(path);
          folders.set(path, info);
        }
        return info;
      },
      privateStamp: (id) => {
        const home = baseDir && findInT3(baseDir, id);
        return home ? conversationStamp(home, id) : null;
      },
      untouched: (link) => {
        const now =
          link.kind === "copy"
            ? conversationStamp(antigravityHome(), link.session)
            : link.file
              ? link.kind === "relocated" ? fileStamp(link.file) : messagesStamp(link.file)
              : null;
        return now !== null && now === link.written;
      },
      textId: (threadId) => textSessionId(environmentId, threadId),
      importedId: (session) => firstImportId(installationId, session),
      chatBlocker: (agent) =>
        agent === "antigravity"
          ? (antigravity ??= { blocker: antigravityChatBlocker() }).blocker
          : null,
      pollutedCopy: (link) =>
        link.kind === "copy" && link.agent === "antigravity"
          ? hasPollutedTranscript(antigravityHome(), link.session)
          : false,
      canBackfillHistory: (link, chatId) => isBackfillableNativeChat(dataDir, link, chatId),
    };
  }

  async close(keepT3 = false): Promise<void> {
    await this.orca.connection.close().catch(() => {});
    if (!keepT3) await this.t3.connection.close();
  }
}

function readOptions(
  flags: Flags,
  directions: ReadonlySet<Direction>,
  orca: OrcaSide,
): PlanOptions {
  const now = Date.now();
  const since = flags.since ? parseSince(flags.since, now) : null;
  const source = directions.has("t3-to-orca") ? "t3" : "orca";
  const asked = flags["text-agent"];
  const installed = (["claude", "codex"] as const).find((agent) => orca.agents.includes(agent));
  const textAgent: PortableAgent | null = asked
    ? choice("text-agent", asked, ["claude", "codex"] as const)
    : (installed ?? null);
  return {
    directions,
    projects: flags.project.map(expandHome),
    since,
    sessionsSince: since ?? parseSince("30d", now),
    open: choice("open", flags.open, ["active", "all", "none"] as const),
    archived: flags.archived,
    prefer: choice("prefer", flags.prefer ?? source, ["t3", "orca", "skip"] as const),
    textOnly: flags["text-only"],
    nativeHistory: flags["native-history"],
    textAgent,
    now,
  };
}

async function migrate(flags: Flags, directions: ReadonlySet<Direction>): Promise<number> {
  const interval = readInterval(flags.interval);
  const release = flags["dry-run"] ? () => {} : acquireLock(toolHome());
  const stop = new AbortController();
  // The first Ctrl+C ends the run after its current step, signed out and with its links saved.
  const onSignal = () => (stop.signal.aborted ? process.exit(130) : stop.abort());
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const first = await runOnce(flags, directions, stop.signal);
    if (!flags.watch || first.declined) return first.failed > 0 || stop.signal.aborted ? 1 : 0;
    if (!flags.json) console.log(dim(`Watching. Next round in ${interval / 1000}s, Ctrl+C stops.`));
    await watch(flags, directions, interval, stop.signal);
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    release();
  }
}

/** What one round of --watch leaves for the next. */
interface Kept {
  /** Each sign-in to T3 Code starts a command, so one serves many rounds. */
  t3: T3Connection | undefined;
  /** Failures of the last round, which are not repeated every minute. */
  failures: Set<string>;
}

async function watch(
  flags: Flags,
  directions: ReadonlySet<Direction>,
  interval: number,
  signal: AbortSignal,
): Promise<void> {
  const kept: Kept = { t3: undefined, failures: new Set() };
  let trouble = "";
  // The code was spent by the first round, which saved the sign-in.
  const settings = { ...flags, "t3-code": undefined };
  for (;;) {
    await sleep(interval, signal);
    if (signal.aborted) break;
    try {
      await runOnce(settings, directions, signal, kept);
      if (trouble) console.error(`${timestamp()} Connected again.`);
      trouble = "";
    } catch (error) {
      // An app that is closed or restarting is normal here: say so once and keep trying.
      if (errorMessage(error) !== trouble) {
        trouble = errorMessage(error);
        console.error(`${timestamp()} ${yellow(trouble)}`);
      }
      await kept.t3?.close().catch(() => {});
      kept.t3 = undefined;
    }
  }
  await kept.t3?.close().catch(() => {});
}

const timestamp = (): string => dim(new Date().toLocaleTimeString("en-GB"));

interface Round {
  failed: number;
  /** The plan was shown and not applied. */
  declined: boolean;
}

async function arrangeNewSides(dir: string, links: Links, only: Set<string>, signal: AbortSignal) {
  const runtime = await ManagedOrca.start(dir, false, signal);
  try {
    const connection = await OrcaConnection.open(runtime.dir);
    try {
      return await sideChats(connection, [links], { arrange: true, only });
    } finally {
      await connection.close();
    }
  } finally {
    await runtime.close();
  }
}

/** Compares, shows the plan, asks and applies. A round of --watch, with `kept`, only applies. */
async function runOnce(
  flags: Flags,
  directions: ReadonlySet<Direction>,
  signal: AbortSignal,
  kept?: Kept,
): Promise<Round> {
  const talks = !kept && !flags.json;
  // Pin an online preview to the exact profile an offline apply would target, even when
  // another Orca server is also available. Only the offline path can acquire a writer.
  const profile = flags["native-history"] ? resolveOrcaDataDir(flags["orca-home"]) : undefined;
  const online = profile !== undefined && flags["dry-run"] && profileActive(profile);
  if (online) requireNativeWriter();
  const managed = profile !== undefined && !online
    ? await ManagedOrca.start(profile, flags["dry-run"], signal)
    : undefined;
  const apps = await Apps.open({ ...flags, "orca-home": managed?.dir ?? profile ?? flags["orca-home"] }, kept?.t3)
    .catch(async (error: unknown) => { await managed?.close(); throw error; });
  if (kept) kept.t3 = apps.t3.connection;
  try {
    const { plan, map } = await apps.plan(flags, directions);
    if (talks) {
      printHeader(apps);
      printPlan(plan, flags.verbose);
    }
    const dryRun = flags["dry-run"];
    const empty = plan.steps.length === 0;
    const unasked = empty || flags.yes || kept !== undefined;
    const applies = !dryRun && (unasked || (await confirm(plan, flags, signal)));
    const results: (Description & { error: string | null; notes: string[] })[] = [];
    const known = kept?.failures ?? new Set();
    const failures = new Set<string>();
    let failed = 0;
    let layout: Awaited<ReturnType<typeof sideChats>> | undefined;
    let layoutError: string | undefined;
    if (talks && empty) console.log(green("Nothing to do."));
    if (talks && dryRun && !empty) console.log("Dry run: nothing was changed.");
    if (applies) {
      const existing = new Set(apps.state.links.threads.filter((l) => l.fork?.parentChatId).map((l) => l.t3));
      const outcome = await applyPlan(plan, {
        t3: apps.t3,
        orca: apps.orca,
        links: apps.state.links,
        map,
        signal,
        save: () => apps.state.save(),
        writeHistory: managed ? async (jobs) => {
          await apps.orca.connection.close();
          await managed.close();
          return installHistory(managed.dir, jobs, apps.t3, signal);
        } : undefined,
        onStep: (step, error, notes) => {
          const description = describeStep(step);
          const line = `${description.group}  ${formatStep(description)}`;
          if (error !== null) failures.add(`${line} ${error}`);
          if (error !== null && known.has(`${line} ${error}`)) return;
          results.push({ ...description, error, notes });
          if (!flags.json) printResult(line, error, notes, kept !== undefined);
        },
      });
      failed = outcome.failed;
      if (kept) kept.failures = failures;
      apps.state.save();
      if (talks && !empty) printSummary(plan.steps.length, outcome.applied);
      // Only a newly verified relationship gets an initial layout. Later syncs honour
      // tab moves and closures, even if the source thread has received more messages.
      const only = new Set(apps.state.links.threads.flatMap((l) =>
        l.fork?.sideChat && l.fork.parentChatId && !existing.has(l.t3) ? [l.fork.chatId] : []));
      if (managed && only.size && flags.open !== "none" && !signal.aborted) {
        try {
          layout = await arrangeNewSides(managed.dir, apps.state.links, only, signal);
          failed += layout.failed;
          if (talks) {
            const moved = layout.chats.filter((r) => r.action === "moved").length;
            console.log(`Placed ${plural(moved, "side chat")} on the right.`);
            for (const row of layout.chats) if (row.error) console.error(red(`${row.key}  ${row.error}`));
          }
        } catch (error) {
          failed++;
          layoutError = errorMessage(error);
          if (talks) console.error(red(layoutError));
        }
        if (talks && (layoutError || layout?.failed)) {
          console.error(yellow("Retry side chat placement with t3code2orca side --arrange."));
        }
      }
    }
    if (flags.json && (!kept || results.length > 0)) {
      const skipped = Object.fromEntries(plan.skipped);
      const planned = plan.steps.map(describeStep);
      console.log(JSON.stringify({
        applied: applies, planned, skipped, notices: plan.notices, results, failed, layout, layoutError,
      }));
    }
    return { failed, declined: !applies };
  } finally {
    try {
      await apps.close(kept !== undefined);
    } finally {
      await managed?.close();
    }
  }
}

export function collectAntigravityWarnings(
  plan: Plan,
  t3: T3Side,
  orca: OrcaSide,
  links: Links,
  map: PathMap,
  archived = false,
  preflightOptions?: AntigravityPreflightOptions,
): string[] {
  const workspaces: string[] = [];
  let hasAntigravity = false;
  for (const step of plan.steps) {
    if (step.do === "orca.addThread" && (step.agent === "antigravity" || step.thread.driver === "antigravity")) {
      hasAntigravity = true;
      if (step.agent === "antigravity") workspaces.push(step.path);
    } else if (step.do === "orca.refresh" && (step.link.agent === "antigravity" || step.thread.driver === "antigravity")) {
      hasAntigravity = true;
      if (step.link.agent === "antigravity") workspaces.push(step.path);
    } else if (step.do === "orca.history" && step.thread.driver === "antigravity") {
      hasAntigravity = true;
    }
  }
  const byProject = new Map(t3.projects.map((p) => [p.id, p]));
  const linkByThread = new Map(links.threads.map((l) => [l.t3, l]));
  for (const thread of t3.threads) {
    if (thread.subagent || (thread.archived && !archived)) continue;
    if (!plan.pairs.has(thread.projectId)) continue;
    const link = linkByThread.get(thread.id);
    if (thread.driver === "antigravity" || link?.agent === "antigravity") {
      hasAntigravity = true;
      if (link?.agent === "antigravity" || orca.agents.includes("antigravity")) {
        const project = byProject.get(thread.projectId);
        const root = thread.worktreePath ?? project?.root;
        const mapped = root ? map.toOrca(root) : null;
        if (mapped) workspaces.push(mapped);
      }
    }
  }
  if (!hasAntigravity) return [];
  return antigravityPreflight({
    ...preflightOptions,
    agents: orca.agents,
    workspaces,
  }).warnings;
}

function printHeader({ t3, orca }: Apps): void {
  const from = t3.connection;
  const to = orca.connection;
  console.log(
    `${bold("T3 Code")} ${from.label} ${dim(`${from.version}, ${from.origin}`)}   ${bold("Orca")} ${to.label} ${dim(`${to.version}, ${to.dataDir}`)}`,
  );
}

async function confirm(plan: Plan, flags: Flags, signal: AbortSignal): Promise<boolean> {
  if (!process.stdin.isTTY || flags.json) {
    if (!flags.json) console.log("Nothing was changed. Add --yes to apply this plan.");
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const cancel = new AbortController();
  prompt.once("SIGINT", () => cancel.abort());
  try {
    const answer = await prompt.question(`Apply ${plural(plan.steps.length, "change")}? [y/N] `, {
      signal: AbortSignal.any([cancel.signal, signal]),
    });
    if (/^y(es)?$/i.test(answer.trim())) return true;
  } catch {
    console.log("");
  } finally {
    prompt.close();
  }
  console.log("Nothing was changed.");
  return false;
}

function printResult(text: string, error: string | null, notes: string[], timed: boolean): void {
  const mark = error === null ? green("✓") : red("✗");
  console.log(`${timed ? `${timestamp()} ` : ""}${mark} ${text}`);
  for (const note of notes) console.log(`    ${dim(note)}`);
  if (error !== null) console.log(`    ${red(error)}`);
}

function printSummary(steps: number, applied: number): void {
  if (applied === steps) console.log(`\n${green("Done.")} ${plural(steps, "change")} applied.`);
  else {
    console.log(
      `\n${yellow(`${applied} of ${steps} changes applied.`)} Run the same command again for the others.`,
    );
  }
}

async function showStatus(flags: Flags): Promise<number> {
  const apps = await Apps.open(flags);
  try {
    const [t3, orca] = await Promise.all([
      apps.t3.read({ natives: flags.verbose ? "all" : "none", cache: {} }),
      apps.orca.read(),
    ]);
    const threads = t3.threads.filter((thread) => !thread.subagent);
    const { links } = apps.state;
    const audit = flags.verbose ? await auditLinks(links, t3, orca, apps.t3, apps.orca) : undefined;
    const summary = {
      t3: { label: t3.label, projects: t3.projects.length, threads: threads.length },
      orca: {
        label: orca.label,
        projects: orca.repos.length,
        sessions: orca.sessions.length,
        chats: orca.sessions.filter((entry) => entry.open).length,
      },
      linked: { projects: links.projects.length, conversations: links.threads.length },
      audit,
    };
    if (flags.json) {
      console.log(JSON.stringify(summary));
      return 0;
    }
    printHeader(apps);
    const { projects, sessions, chats } = summary.orca;
    console.log(`
  T3 Code  ${plural(t3.projects.length, "project")}, ${plural(threads.length, "thread")}
  Orca     ${plural(projects, "project")}, ${plural(sessions, "saved conversation")}, ${plural(chats, "open chat")}
  Linked   ${plural(links.projects.length, "project")}, ${plural(links.threads.length, "conversation")}
`);
    if (audit) {
      console.log(`  Native   ${audit.matched}/${audit.native} matched, ${plural(audit.messages, "message")}`);
      if (audit.orcaOnly) console.log(`  Retained ${audit.orcaOnly} in Orca without a current T3 source`);
      console.log(`  Harness  ${audit.multiHarness} multi-harness chats, ${audit.switches} switches, ` +
        `${audit.sameHarnessChanges} changes within a harness`);
      console.log(`  Forks    ${audit.sideChats} side chats, ${audit.forks} other forks, ` +
        `${audit.linkedParents} linked parents, ${audit.anchored} verified parent messages`);
      for (const row of audit.details) {
        if (row.state === "matched" || row.state === "not-inspected") continue;
        const reason = "differences" in row ? row.differences.join(", ") : row.state;
        console.log(`  ${row.project ?? "?"}  ${JSON.stringify(row.title)}  (${reason})`);
      }
    }
    return 0;
  } finally {
    await apps.close();
  }
}
