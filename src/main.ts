import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import type { PortableAgent } from "./agents.ts";
import { applyPlan, firstImportId } from "./apply.ts";
import type { OrcaSide } from "./model.ts";
import { OrcaApi } from "./orca/api.ts";
import { OrcaConnection } from "./orca/connection.ts";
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
import { conversationStamp, findInT3 } from "./sessions/antigravity.ts";
import { messagesStamp, textSessionId } from "./sessions/text.ts";
import { State } from "./state.ts";
import { T3Api } from "./t3/api.ts";
import { T3Connection } from "./t3/connection.ts";
import { acquireLock, isDirectory } from "./util/files.ts";
import { errorMessage, parseSince, plural, sleep, UserError } from "./util/misc.ts";
import { antigravityHome, expandHome, realPath, toolHome } from "./util/paths.ts";

const HELP = `t3code2orca — move and sync projects and agent conversations between T3 Code and Orca

Usage
  t3code2orca status                Show both apps and what is linked
  t3code2orca to-orca [options]     Migrate T3 Code → Orca
  t3code2orca to-t3 [options]       Migrate Orca → T3 Code
  t3code2orca sync [options]        Carry changes both ways; --watch keeps doing so

Both apps must be running. Each run shows its plan and asks before it changes anything.

What to include
  -p, --project <name|folder>   Only this project. Repeat for more.
      --since <30d|12h|date>    Only conversations used since then
                                (default: all of T3 Code's, the last 30d of Orca's)
      --archived                Also archived T3 Code threads
      --open <active|all|none>  T3 Code threads that open as Orca chats; the others are
                                in Orca's Session History (default: active)

How to copy
      --text-only               Copy the messages, never share the agent's own session
      --text-agent <claude|codex>  Continues conversations whose own agent cannot
      --prefer <t3|orca|skip>   Whose title wins when both sides changed it
                                (default: the side a migration starts from; t3 for sync)

Running
  -n, --dry-run                 Show the plan and stop
  -y, --yes                     Apply without asking
      --watch                   With sync: repeat until stopped
      --interval <60s>          Time between two rounds of --watch
      --verbose                 List every change
      --json                    Print the plan and its result as JSON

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
    if (rest.length > 0) throw new UserError(`Unexpected argument "${rest[0]}".`);
    if (command === "status") return await showStatus(flags);
    const directions = COMMANDS[command];
    if (!directions) {
      throw new UserError(
        `Unknown command "${command}".`,
        "Use status, to-orca, to-t3 or sync. See t3code2orca --help.",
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
      this.orca.read(),
    ]);
    const rules = flags.map.map(parseMap);
    const map = new PathMap(rules, t3.local).withClones(t3.projects, orca.repos);
    const options = readOptions(flags, directions, orca);
    const plan = makePlan(t3, orca, this.state.links, map, options, this.facts());
    return { plan, map };
  }

  private facts(): FileFacts {
    const { baseDir, environmentId } = this.t3.connection;
    const { installationId } = this.orca.connection;
    return {
      canonical: realPath,
      folder: (path) => ({ exists: isDirectory(path), git: existsSync(join(path, ".git")) }),
      privateStamp: (id) => {
        const home = baseDir && findInT3(baseDir, id);
        return home ? conversationStamp(home, id) : null;
      },
      untouched: (link) => {
        const now =
          link.kind === "copy"
            ? conversationStamp(antigravityHome(), link.session)
            : link.file
              ? messagesStamp(link.file)
              : null;
        return now !== null && now === link.written;
      },
      textId: (threadId) => textSessionId(environmentId, threadId),
      importedId: (session) => firstImportId(installationId, session),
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

/** Compares, shows the plan, asks and applies. A round of --watch, with `kept`, only applies. */
async function runOnce(
  flags: Flags,
  directions: ReadonlySet<Direction>,
  signal: AbortSignal,
  kept?: Kept,
): Promise<Round> {
  const talks = !kept && !flags.json;
  const apps = await Apps.open(flags, kept?.t3);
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
    if (talks && empty) console.log(green("Nothing to do."));
    if (talks && dryRun && !empty) console.log("Dry run: nothing was changed.");
    if (applies) {
      const outcome = await applyPlan(plan, {
        t3: apps.t3,
        orca: apps.orca,
        links: apps.state.links,
        map,
        signal,
        save: () => apps.state.save(),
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
    }
    if (flags.json && (!kept || results.length > 0)) {
      const skipped = Object.fromEntries(plan.skipped);
      const planned = plan.steps.map(describeStep);
      console.log(JSON.stringify({ applied: applies, planned, skipped, results, failed }));
    }
    return { failed, declined: !applies };
  } finally {
    await apps.close(kept !== undefined);
  }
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
      apps.t3.read({ natives: "none", cache: {} }),
      apps.orca.read(),
    ]);
    const threads = t3.threads.filter((thread) => !thread.subagent);
    const { links } = apps.state;
    const summary = {
      t3: { label: t3.label, projects: t3.projects.length, threads: threads.length },
      orca: {
        label: orca.label,
        projects: orca.repos.length,
        sessions: orca.sessions.length,
        chats: orca.sessions.filter((entry) => entry.open).length,
      },
      linked: { projects: links.projects.length, conversations: links.threads.length },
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
    return 0;
  } finally {
    await apps.close();
  }
}
