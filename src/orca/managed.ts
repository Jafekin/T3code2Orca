// Only --native-history owns a short-lived headless Orca. Never stop the user's desktop app
// or a separately started server. Use the packaged runtime, without downloading another build.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  accessSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { readJson } from "../util/files.ts";
import { sleep, UserError } from "../util/misc.ts";
import { resolveOrcaDataDir } from "../util/paths.ts";
import { requireNativeWriter, requireStopped } from "./native.ts";

// orcad may install hooks or trust repository folders during startup, including on a dry run.
// Keep the runtime and all its children from writing to agent homes, repositories or T3 Code.
// The migration process itself writes only the files explicitly selected in the plan.
const PROFILE = `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "PROFILE")) (subpath (param "RUNTIME")) (subpath "/dev"))`;

export interface ManagedLaunchSpec {
  command: string;
  args: string[];
  templateDir: string;
  providerExec: string | null;
  sandboxed: boolean;
}

function isRunnableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveRuntimeNodeHint(
  hint: string,
  templateDir: string,
  runtimeRoots: readonly string[],
): string | null {
  const target = hint.trim();
  if (!target) return null;
  const direct = isAbsolute(target) ? target : resolve(templateDir, target);
  if (isRunnableFile(direct)) return direct;
  // Orca's headless installer writes a 64-char SHA (or `node-<sha>`) into `.runtime-node`,
  // pointing to `<remoteBase>/runtimes/node-<sha>/bin/node`.
  const dirNames = target.startsWith("node-") ? [target] : [`node-${target}`, target];
  for (const runtimes of runtimeRoots) {
    for (const dirName of dirNames) {
      const candidate = join(runtimes, dirName, "bin", "node");
      if (isRunnableFile(candidate)) return candidate;
    }
  }
  return null;
}

/** Finds the Node binary shipped beside a headless Linux `orcad` install, or falls back to `node`. */
function findBundledNode(
  templateDir: string,
  fallbackNode = process.execPath,
  home = homedir(),
): string {
  const remoteBase = join(home, ".orca-remote");
  const runtimeRoots = [...new Set([
    join(templateDir, "..", "runtimes"),
    join(templateDir, "..", "..", "runtimes"),
    join(remoteBase, "runtimes"),
  ].map((dir) => resolve(dir)))];

  // 1. `.runtime-node` marker written by Orca's headless server installer (path or runtime SHA).
  const marker = join(templateDir, ".runtime-node");
  if (existsSync(marker)) {
    try {
      const found = resolveRuntimeNodeHint(readFileSync(marker, "utf8"), templateDir, runtimeRoots);
      if (found) return found;
    } catch {
      // Fall through.
    }
  }

  // 2. `runtimeNode` hint inside `orcad-active.json` (in sibling or `~/.orca-remote`).
  for (const pointerDir of [...new Set([resolve(dirname(templateDir)), resolve(remoteBase)])]) {
    const pointer = readJson<Record<string, unknown>>(join(pointerDir, "orcad-active.json"));
    const runtimeNode = pointer?.["runtimeNode"];
    if (typeof runtimeNode === "string") {
      const found = resolveRuntimeNodeHint(runtimeNode, templateDir, runtimeRoots);
      if (found) return found;
    }
  }

  // 3. Local `bin/node` or `node` inside `templateDir`.
  for (const direct of [join(templateDir, "bin", "node"), join(templateDir, "node")]) {
    if (isRunnableFile(direct)) return direct;
  }

  // 4. Sibling or `~/.orca-remote/runtimes/node-*/bin/node` (newest mtime, then name desc).
  for (const runtimes of runtimeRoots) {
    if (!existsSync(runtimes)) continue;
    try {
      const dirs = readdirSync(runtimes)
        .filter((name) => name.startsWith("node-"))
        .map((name) => {
          const full = join(runtimes, name);
          try {
            const stat = statSync(full);
            return stat.isDirectory() ? { name, full, mtimeMs: stat.mtimeMs } : null;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is { name: string; full: string; mtimeMs: number } => entry !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
      for (const dir of dirs) {
        const candidate = join(dir.full, "bin", "node");
        if (isRunnableFile(candidate)) return candidate;
      }
    } catch {
      // Fall through.
    }
  }
  return fallbackNode;
}

function findProviderExec(templateDir: string, contentsDir: string | null): string | null {
  const candidates = [
    ...(contentsDir ? [join(contentsDir, "MacOS", "orca-provider-exec")] : []),
    join(templateDir, "bin", "orca-provider-exec"),
    join(templateDir, "orca-provider-exec"),
    join(templateDir, "..", "bin", "orca-provider-exec"),
    join(templateDir, "..", "MacOS", "orca-provider-exec"),
  ];
  return candidates.find((candidate) => isRunnableFile(candidate)) ?? null;
}

/**
 * Computes the command and arguments to launch a private short-lived `orcad` instance.
 * Preserves macOS `sandbox-exec` + `Orca Agents.app` when present, and uses direct Node
 * execution on Linux (and headless environments without macOS app helpers).
 */
export function resolveManagedLaunch(input: {
  templateDir: string;
  profileDir: string;
  runtimeDir: string;
  platform?: NodeJS.Platform;
  nodePath?: string;
  home?: string;
}): ManagedLaunchSpec {
  const platform = input.platform ?? process.platform;
  const { templateDir, profileDir, runtimeDir } = input;
  const orcadEntry = join(runtimeDir, "orcad.js");
  if (!existsSync(join(templateDir, "orcad.js"))) {
    throw new UserError(
      `Could not find orcad.js in ${templateDir}.`,
      "Set ORCA_ORCAD_TEMPLATE_PATH to a complete Orca/orcad directory, or run without --native-history.",
    );
  }
  const resourcesDir = dirname(templateDir);
  const contentsDir =
    platform === "darwin" && /[/\\]Contents[/\\]Resources$/i.test(resourcesDir)
      ? dirname(resourcesDir)
      : null;
  const providerExec = findProviderExec(templateDir, contentsDir);
  const macRunner = contentsDir
    ? join(contentsDir, "Helpers", "Orca Agents.app", "Contents", "MacOS", "Orca Agents")
    : null;
  const orcadArgs = [orcadEntry, "--port", "0", "--bind", "127.0.0.1", "--no-pairing"];

  if (
    platform === "darwin" &&
    macRunner &&
    isRunnableFile(macRunner) &&
    isRunnableFile("/usr/bin/sandbox-exec")
  ) {
    return {
      command: "/usr/bin/sandbox-exec",
      args: [
        "-D", `PROFILE=${realpathSync(profileDir)}`,
        "-D", `RUNTIME=${realpathSync(runtimeDir)}`,
        "-p", PROFILE,
        macRunner,
        ...orcadArgs,
      ],
      templateDir,
      providerExec,
      sandboxed: true,
    };
  }

  const nodeRunner = findBundledNode(templateDir, input.nodePath ?? process.execPath, input.home);
  return {
    command: nodeRunner,
    args: orcadArgs,
    templateDir,
    providerExec,
    sandboxed: false,
  };
}

export class ManagedOrca {
  readonly dir: string;
  private readonly root: string;
  private readonly templateDir: string;
  private server?: ChildProcess;

  private constructor(dir: string, root: string, templateDir: string) {
    this.dir = dir;
    this.root = root;
    this.templateDir = templateDir;
  }

  static async start(path: string | undefined, preview: boolean, signal: AbortSignal): Promise<ManagedOrca> {
    const { bundleDir } = requireNativeWriter();
    const dir = resolve(resolveOrcaDataDir(path));
    requireStopped(dir, true);
    const root = mkdtempSync(join(tmpdir(), "t3o-"));
    const server = new ManagedOrca(preview ? join(root, "preview") : dir, root, bundleDir);
    try {
      // Keep runtime bookkeeping, indexing and fresh profile files out of dry runs.
      if (preview && existsSync(dir)) {
        for (const name of readdirSync(dir)) {
          if (!/^(profiles|host-installation\.json|orca-profile-index\.json|agent-session-domain\.db(?:-wal)?|agent-session-authority\.key|orchestration\.db(?:-wal)?)$/.test(name)) continue;
          cpSync(join(dir, name), join(server.dir, name), {
            recursive: true, mode: constants.COPYFILE_FICLONE,
            filter: (entryPath) => {
              const entry = lstatSync(entryPath);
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
    for (const entry of readdirSync(this.templateDir)) {
      if (entry === "tmp") continue;
      const from = join(this.templateDir, entry);
      const to = join(this.root, entry);
      if (entry === "bin") {
        // Merge template bin entries into our staged bin folder without colliding with `bin/`.
        if (statSync(from).isDirectory()) {
          for (const item of readdirSync(from)) {
            const target = join(bin, item);
            if (!existsSync(target)) symlinkSync(join(from, item), target);
          }
        }
        continue;
      }
      if (entry === "orcad.js") copyFileSync(from, to);
      else symlinkSync(from, to);
    }
    const spec = resolveManagedLaunch({
      templateDir: this.templateDir,
      profileDir: this.dir,
      runtimeDir: this.root,
    });
    if (spec.providerExec && !existsSync(join(bin, "orca-provider-exec"))) {
      symlinkSync(spec.providerExec, join(bin, "orca-provider-exec"));
    }
    const child = spawn(spec.command, spec.args, {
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
