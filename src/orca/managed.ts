// Only --native-history owns a short-lived headless Orca. Never stop the user's desktop app
// or a separately started server. Use the packaged runtime, without downloading another build.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  realpathSync, rmSync, symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { readJson } from "../util/files.ts";
import { sleep, UserError } from "../util/misc.ts";
import { orcaDataDirs } from "../util/paths.ts";
import { requireNativeWriter, requireStopped } from "./native.ts";

const CONTENTS = "/Applications/Orca.app/Contents";
const TEMPLATE = join(CONTENTS, "Resources/orcad-template");
const RUNNER = join(CONTENTS, "Helpers/Orca Agents.app/Contents/MacOS/Orca Agents");

// orcad may install hooks or trust repository folders during startup, including on a dry run.
// Keep the runtime and all its children from writing to agent homes, repositories or T3 Code.
// The migration process itself writes only the files explicitly selected in the plan.
const PROFILE = `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "PROFILE")) (subpath (param "RUNTIME")) (subpath "/dev"))`;

export class ManagedOrca {
  readonly dir: string;
  private readonly root: string;
  private server?: ChildProcess;

  private constructor(dir: string, root: string) {
    this.dir = dir;
    this.root = root;
  }

  static async start(path: string | undefined, preview: boolean, signal: AbortSignal): Promise<ManagedOrca> {
    requireNativeWriter();
    const dir = resolve(orcaDataDirs(path)[0]!);
    requireStopped(dir, true);
    const root = mkdtempSync("/tmp/t3o-");
    const server = new ManagedOrca(preview ? join(root, "preview") : dir, root);
    try {
      // Keep runtime bookkeeping, indexing and fresh profile files out of dry runs.
      if (preview && existsSync(dir)) {
        for (const name of readdirSync(dir)) {
          if (!/^(profiles|host-installation\.json|orca-profile-index\.json|agent-session-domain\.db(?:-wal)?|agent-session-authority\.key|orchestration\.db(?:-wal)?)$/.test(name)) continue;
          cpSync(join(dir, name), join(server.dir, name), {
            recursive: true, mode: constants.COPYFILE_FICLONE,
            filter: (path) => {
              const entry = lstatSync(path);
              return entry.isFile() || entry.isDirectory();
            },
          });
        }
      }
      await server.launch(signal);
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  private async launch(signal: AbortSignal): Promise<void> {
    const bin = join(this.root, "bin");
    mkdirSync(bin);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = join(this.root, "tmp");
    mkdirSync(temp);
    for (const entry of readdirSync(TEMPLATE)) {
      const from = join(TEMPLATE, entry);
      const to = join(this.root, entry);
      if (entry === "orcad.js") copyFileSync(from, to);
      else symlinkSync(from, to);
    }
    symlinkSync(join(CONTENTS, "MacOS/orca-provider-exec"), join(bin, "orca-provider-exec"));
    const child = spawn("/usr/bin/sandbox-exec", [
      "-D", `PROFILE=${realpathSync(this.dir)}`, "-D", `RUNTIME=${realpathSync(this.root)}`,
      "-p", PROFILE, RUNNER,
      join(this.root, "orcad.js"), "--port", "0", "--bind", "127.0.0.1", "--no-pairing",
    ], {
      cwd: homedir(), stdio: "ignore",
      env: { ...process.env, ORCA_USER_DATA_PATH: this.dir, ORCA_USER_DATA: this.dir,
        TMPDIR: temp, DO_NOT_TRACK: "1", ORCA_TELEMETRY_DISABLED: "1",
        ORCA_DISABLE_REPO_REF_MAINTENANCE: "1", ORCA_AGENT_HOOKS_DISABLED: "1" },
    });
    this.server = child;
    let failed: Error | undefined;
    child.on("error", (error) => { failed = error; });
    const runtime = join(this.dir, "orca-runtime.json");
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      signal.throwIfAborted();
      if (failed) throw failed;
      if (child.exitCode !== null || child.signalCode) break;
      if (child.pid && readJson<{ pid: number }>(runtime)?.pid === child.pid) return;
      await sleep(150, signal);
    }
    throw new UserError("Could not start the private Orca runtime. Check the profile and Orca logs.");
  }

  async close(): Promise<void> {
    const child = this.server;
    if (!child) {
      rmSync(this.root, { recursive: true, force: true, maxRetries: 4 });
      return;
    }
    try {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit", { signal: AbortSignal.timeout(30_000) });
        child.kill("SIGTERM");
        await exited;
      }
      this.server = undefined;
    } finally {
      if (!this.server) rmSync(this.root, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}
