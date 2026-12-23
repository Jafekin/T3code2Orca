// Runs the real T3 Code and Orca servers side by side in an empty home folder, with stand-ins for
// the agent CLIs, so nothing touches the user's own data and no agent is ever paid for.
//
//   T3_BIN    the `t3` command of an installed T3 Code
//   ORCA_BIN  the `orca-ide` command of Orca's server package (orca-server-linux-*.tar.gz)
//   E2E_KEEP  set to keep the folder afterwards

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type { Message } from "../../src/model.ts";
import { OrcaApi } from "../../src/orca/api.ts";
import { OrcaConnection } from "../../src/orca/connection.ts";
import { writeTextSession } from "../../src/sessions/text.ts";
import { T3Api } from "../../src/t3/api.ts";
import { T3Connection } from "../../src/t3/connection.ts";
import { isProcessAlive } from "../../src/util/files.ts";
import { sleep, stableUuid } from "../../src/util/misc.ts";
import { realPath } from "../../src/util/paths.ts";

const CLI = new URL("../../src/cli.ts", import.meta.url).pathname;
const STAND_IN = new URL("stand-in.ts", import.meta.url).pathname;

export const missing =
  process.env["T3_BIN"] && process.env["ORCA_BIN"]
    ? false
    : "set T3_BIN and ORCA_BIN to run against the real apps";

export interface Run {
  code: number;
  output: string;
}

export class Watcher {
  output = "";
  readonly exit: Promise<number | null>;
  private readonly child: ChildProcess;

  constructor(child: ChildProcess) {
    this.child = child;
    const collect = (chunk: Buffer) => (this.output += chunk.toString());
    child.stdout!.on("data", collect);
    child.stderr!.on("data", collect);
    this.exit = new Promise((resolve) => child.on("exit", resolve));
  }

  has(text: RegExp): void {
    if (!text.test(this.output)) throw new Error(`no ${text} in: ${this.output}`);
  }

  interrupt(): Promise<number | null> {
    this.child.kill("SIGINT");
    return this.exit;
  }
}

export class Harness {
  readonly root: string;
  readonly home: string;
  readonly t3Home: string;
  readonly orcaHome: string;
  readonly toolHome: string;
  private readonly servers: ChildProcess[] = [];
  private readonly launches: string;
  private readonly keep = Boolean(process.env["E2E_KEEP"]);
  private readonly connections: { close(): Promise<void> }[] = [];
  private readonly startedAt = new Map<string, number>();
  /** The home folder T3 Code runs with; another one than Orca's plays another machine. */
  readonly t3UserHome: string;
  t3!: T3Api;
  orca!: OrcaApi;
  t3Port = 0;

  constructor(options: { apart?: boolean } = {}) {
    // Short: the path of Orca's socket inside has to fit in 107 bytes.
    this.root = realPath(mkdtempSync(join(process.env["E2E_TMP"] ?? "/tmp", "t2o-")));
    this.home = join(this.root, "home");
    this.t3UserHome = options.apart ? join(this.root, "nas") : this.home;
    this.t3Home = join(this.root, "t3");
    this.orcaHome = join(this.root, "orca");
    this.toolHome = join(this.root, "tool");
    this.launches = join(this.root, "launches.log");
    const temporary = join(this.root, "tmp");
    for (const dir of [this.home, this.t3UserHome, this.t3Home, this.orcaHome, temporary]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    this.isolate();
  }

  /** Everything started from here on, this process's own code included, sees the empty home. */
  private isolate(): void {
    const bin = join(this.root, "bin");
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "node"));
    symlinkSync(process.env["T3_BIN"]!, join(bin, "t3"));
    const app = /^(.+?\.app)(?:\/|$)/.exec(realPath(process.env["ORCA_BIN"]!))?.[1];
    const agents = app && join(app, "Contents/Helpers/Orca Agents.app/Contents/MacOS/Orca Agents");
    const template = app && join(app, "Contents/Resources/orcad-template");
    const providerExec = app && join(app, "Contents/MacOS/orca-provider-exec");
    if (
      agents &&
      template &&
      providerExec &&
      existsSync(agents) &&
      existsSync(join(template, "orcad.js")) &&
      existsSync(providerExec)
    ) {
      const orcadDir = join(this.root, "orcad");
      mkdirSync(join(orcadDir, "bin"), { recursive: true });
      for (const entry of readdirSync(template)) {
        if (entry === "orcad.js") copyFileSync(join(template, entry), join(orcadDir, entry));
        else symlinkSync(join(template, entry), join(orcadDir, entry));
      }
      symlinkSync(providerExec, join(orcadDir, "bin", "orca-provider-exec"));
      const script = `#!/bin/sh\n[ "$1" = serve ] && shift\nexec "${agents}" "${join(orcadDir, "orcad.js")}" "$@"\n`;
      writeFileSync(join(bin, "orca-ide"), script);
      chmodSync(join(bin, "orca-ide"), 0o755);
    } else {
      symlinkSync(process.env["ORCA_BIN"]!, join(bin, "orca-ide"));
    }
    writeFileSync(this.launches, "");
    for (const name of ["claude", "codex", "agy"]) {
      const command = [process.execPath, STAND_IN, name, this.launches];
      const script = `#!/bin/sh\nexec ${command.map((part) => `"${part}"`).join(" ")} "$@"\n`;
      writeFileSync(join(bin, name), script);
      chmodSync(join(bin, name), 0o755);
    }
    // Both apps look for agents where a login shell does. Debian's /etc/profile resets PATH, which
    // would lead them to the real ones installed on this machine.
    for (const home of [this.home, this.t3UserHome]) {
      for (const file of [".profile", ".zprofile", ".zshrc"]) {
        writeFileSync(join(home, file), `export PATH="${bin}:$PATH"\n`);
      }
    }
    const env: Record<string, string> = {
      HOME: this.home,
      PATH: `${bin}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      LANG: "C.UTF-8",
      SHELL: "/bin/sh",
      TMPDIR: join(this.root, "tmp"),
      XDG_RUNTIME_DIR: join(this.root, "tmp"),
      DO_NOT_TRACK: "1",
      T3CODE_HOME: this.t3Home,
      ORCA_USER_DATA: this.orcaHome,
      ORCA_USER_DATA_PATH: this.orcaHome,
      T3CODE2ORCA_HOME: this.toolHome,
      NO_COLOR: "1",
    };
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, env);
    execFileSync("git", ["config", "--global", "user.name", "e2e"]);
    execFileSync("git", ["config", "--global", "user.email", "e2e@example.invalid"]);
    execFileSync("git", ["config", "--global", "init.defaultBranch", "main"]);
  }

  async start(): Promise<void> {
    this.t3Port = await freePort();
    const port = String(this.t3Port);
    this.serve(this.t3UserHome, "t3", [
      ...["serve", "--port", port, "--host", "127.0.0.1", "--no-browser"],
    ]);
    const t3 = await this.until("T3 Code", () => T3Connection.open({}));
    this.connections.push(t3);
    this.t3 = new T3Api(t3);
    await this.startOrca();
  }

  async startOrca(): Promise<void> {
    this.serve(this.home, "orca-ide", [
      ...["serve", "--port", "0", "--bind", "127.0.0.1", "--no-pairing"],
    ]);
    const orca = await this.until("Orca", () => OrcaConnection.open());
    this.connections.push(orca);
    this.orca = new OrcaApi(orca);
  }

  /** Quits Orca the way a user does. */
  async stopOrca(): Promise<void> {
    const { pid } = JSON.parse(
      readFileSync(join(this.orcaHome, "orca-runtime.json"), "utf8"),
    ) as { pid: number };
    process.kill(pid, "SIGTERM");
    await this.until("Orca's end", async () => {
      if (isProcessAlive(pid)) throw new Error("still running");
    });
  }

  private serve(home: string, command: string, args: string[]): void {
    const env = { ...process.env, HOME: home };
    this.servers.push(spawn(command, args, { stdio: "ignore", cwd: home, env, detached: true }));
  }

  /** Retries once a second, for a minute. */
  async until<T>(what: string, attempt: () => Promise<T> | T): Promise<T> {
    for (let tries = 0; ; tries++) {
      try {
        return await attempt();
      } catch (error) {
        if (tries === 60) throw new Error(`Waited for ${what}: ${String(error)}`);
        await sleep(1_000);
      }
    }
  }

  async stop(): Promise<void> {
    for (const connection of this.connections) await connection.close().catch(() => {});
    for (const server of this.servers) {
      try {
        process.kill(-server.pid!, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    await sleep(3_000);
    // Orca's terminal host leaves its server's process group on purpose.
    const pids =
      process.platform === "darwin"
        ? execFileSync("ps", ["eww", "-o", "pid=,command="], { encoding: "utf8" })
            .split("\n")
            .filter((line) => line.includes(` HOME=${this.root}/`))
            .map((line) => line.trim().split(/\s+/)[0]!)
            .filter(Boolean)
        : execFileSync("sh", ["-c", `grep -lsz "^HOME=${this.root}/" /proc/[0-9]*/environ || true`])
            .toString()
            .match(/\d+/g);
    for (const pid of pids ?? []) {
      if (Number(pid) === process.pid) continue;
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    if (this.keep) console.log(`Kept ${this.root}`);
    else rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
  }

  /** Runs the command line tool the way a user does. */
  run(...args: string[]): Run {
    try {
      const output = execFileSync(process.execPath, [CLI, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { code: 0, output };
    } catch (error) {
      const failed = error as { status: number; stdout: string; stderr: string };
      return { code: failed.status, output: failed.stdout + failed.stderr };
    }
  }

  /** Starts the command line tool and leaves it running. */
  watch(...args: string[]): Watcher {
    return new Watcher(spawn(process.execPath, [CLI, ...args], { stdio: "pipe" }));
  }

  /**
   * Agent CLIs started for a conversation. The apps also start them to see what each one can do,
   * and Orca to save a chat's name in Codex.
   */
  agentLaunches(): string[] {
    const other =
      /^claude .*--no-session-persistence|^codex app-server (?!thread\/(start|resume|fork)$)/;
    return readFileSync(this.launches, "utf8")
      .split("\n")
      .filter((line) => line !== "" && !other.test(line));
  }

  // Fixtures

  repo(name: string, remote?: string, home = this.home): string {
    const path = join(home, "code", name);
    mkdirSync(path, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
    git("init", "-q");
    writeFileSync(join(path, "README.md"), `# ${name}\n`);
    git("add", ".");
    git("commit", "-qm", "first");
    if (remote) git("remote", "add", "origin", remote);
    return path;
  }

  worktree(repo: string, branch: string): string {
    const path = join(this.home, "worktrees", branch);
    execFileSync("git", ["worktree", "add", "-q", "-b", branch, path], { cwd: repo });
    return path;
  }

  /**
   * A conversation the user had with an agent CLI, on the machine `cwd` is on. Calling it again
   * with more words continues it.
   */
  session(
    agent: "claude" | "codex",
    cwd: string,
    title: string,
    words: string[],
    minutesAgo = 60,
  ): string {
    const home = cwd.startsWith(this.t3UserHome) ? this.t3UserHome : this.home;
    process.env["CLAUDE_CONFIG_DIR"] = join(home, ".claude");
    process.env["CODEX_HOME"] = join(home, ".codex");
    try {
      return this.writeSession(agent, cwd, title, words, minutesAgo);
    } finally {
      delete process.env["CLAUDE_CONFIG_DIR"];
      delete process.env["CODEX_HOME"];
    }
  }

  private writeSession(
    agent: "claude" | "codex",
    cwd: string,
    title: string,
    words: string[],
    minutesAgo: number,
  ): string {
    const id = stableUuid(`${agent} ${cwd} ${title}`);
    const start = this.startedAt.get(id) ?? Date.now() - minutesAgo * 60_000;
    this.startedAt.set(id, start);
    const messages = talk(words, start);
    const session = { agent, id, cwd, branch: "main", title, model: null, messages };
    const file = writeTextSession(session);
    const savedAt = new Date(messages.at(-1)!.at);
    utimesSync(file, savedAt, savedAt);
    return id;
  }

  /** A conversation in T3 Code's private Antigravity home, and the thread that shows it. */
  async antigravityThread(projectId: string, cwd: string, title: string, words: string[]) {
    const id = stableUuid(`antigravity ${title}`);
    this.writeAntigravity(id, cwd, words);
    const threadId = `e2e-${id}`;
    await this.t3.connection.command({
      type: "thread.create",
      threadId,
      projectId,
      title,
      modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      importedNativeThread: { ref: { driver: "antigravity", nativeId: id, strength: "strong" } },
    });
    return { id, threadId };
  }

  writeAntigravity(id: string, cwd: string, words: string[]): void {
    const home = join(this.t3Home, "userdata/providers/antigravity/account/antigravity-acp");
    const logs = join(home, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    mkdirSync(join(home, "conversations"), { recursive: true });
    writeFileSync(join(home, "antigravity-oauth-token"), "secret");
    const records = talk(words, Date.now() - 30 * 60_000).map(({ role, text, at }, step_index) => ({
      step_index,
      ...(role === "user"
        ? { source: "USER_EXPLICIT", type: "USER_INPUT" }
        : { source: "MODEL", type: "PLANNER_RESPONSE" }),
      status: "DONE",
      created_at: at.replace(/\.\d+Z$/, "Z"),
      content: role === "user" ? `<USER_REQUEST>\n${text}\n</USER_REQUEST>` : text,
    }));
    const lines = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    writeFileSync(join(logs, "transcript.jsonl"), lines);
    writeFileSync(join(logs, "transcript_full.jsonl"), lines);
    const conversation = new DatabaseSync(join(home, "conversations", `${id}.db`));
    conversation.exec("PRAGMA journal_mode = WAL");
    conversation.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, payload TEXT)");
    const insert = conversation.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?)");
    words.forEach((word, index) => insert.run(index, word));
    conversation.close();
    const summaries = new DatabaseSync(join(home, "conversation_summaries.db"));
    summaries.exec(
      "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', last_modified_time DATETIME NOT NULL, workspace_uris TEXT NOT NULL, last_user_input_time DATETIME NOT NULL, app_data_dir TEXT NOT NULL DEFAULT '')",
    );
    const now = new Date().toISOString();
    summaries
      .prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, "agy's own title", now, JSON.stringify([pathToFileURL(cwd).href]), now, "antigravity-acp");
    summaries.close();
  }

  // What the apps show

  async t3Threads() {
    return (await this.t3.read({ natives: "all", cache: {} })).threads;
  }

  async t3Thread(title: string) {
    const threads = await this.t3Threads();
    return only("T3 Code", threads, title);
  }

  async chat(title: string) {
    const { sessions } = await this.orca.read();
    return only("Orca", sessions, title);
  }

  exists(...path: string[]): boolean {
    return existsSync(join(this.root, ...path));
  }
}

function only<T extends { title: string }>(app: string, items: T[], title: string): T {
  const found = items.filter((item) => item.title === title);
  if (found.length === 1) return found[0]!;
  const titles = items.map((item) => item.title).join(", ");
  throw new Error(`${app} has ${found.length} times "${title}" among: ${titles}`);
}

/** Alternating user and assistant messages, ten seconds apart. */
export function talk(words: string[], start: number): Message[] {
  return words.map((text, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text,
    at: new Date(start + index * 10_000).toISOString(),
  }));
}

export const texts = (messages: Message[]): string[] => messages.map((message) => message.text);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}
