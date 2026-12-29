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

const MAX_STDERR_BYTES = 4096;
const MAX_STDERR_SUMMARY_CHARS = 1024;
const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
const STDERR_DRAIN_MS = 500;

export interface ManagedLaunchSpec {
  command: string;
  args: string[];
  templateDir: string;
  providerExec: string | null;
  sandboxed: boolean;
}

export interface StagedManagedRuntime {
  runtimeDir: string;
  binDir: string;
  tempDir: string;
  runtimesLink: string | null;
}

export interface ManagedStartOptions {
  templateDir?: string;
  platform?: NodeJS.Platform;
  nodePath?: string;
  home?: string;
  timeoutMs?: number;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isTransientRuntimeEntry(name: string): boolean {
  return (
    name === "tmp" ||
    name === "orcad.log" ||
    name === "orcad-stop-receipts" ||
    name.startsWith(".orcad-")
  );
}

function appendRollingTail(current: Buffer, chunk: Buffer, maxBytes: number): Buffer {
  if (chunk.length >= maxBytes) {
    return Buffer.from(chunk.subarray(chunk.length - maxBytes));
  }
  const combined = current.length === 0 ? Buffer.from(chunk) : Buffer.concat([current, chunk]);
  return combined.length > maxBytes
    ? combined.subarray(combined.length - maxBytes)
    : combined;
}

function formatStderrSummary(buf: Buffer): string {
  if (buf.length === 0) return "";
  const text = buf
    .toString("utf8")
    .replace(/^\uFFFD+/, "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!text) return "";
  if (text.length <= MAX_STDERR_SUMMARY_CHARS) return text;
  const tail = text.slice(text.length - MAX_STDERR_SUMMARY_CHARS);
  const newline = tail.indexOf("\n");
  const trimmed = newline > 0 && newline < tail.length - 1 ? tail.slice(newline + 1) : tail;
  return `...${trimmed.trimStart()}`;
}

function formatLaunchFailure(
  exitCode: number | null,
  signalCode: NodeJS.Signals | null,
  stderrBuf: Buffer,
): string {
  const reason =
    exitCode !== null
      ? `exit ${exitCode}`
      : signalCode
        ? `signal ${signalCode}`
        : "timed out waiting for orca-runtime.json";
  const stderrSummary = formatStderrSummary(stderrBuf);
  return stderrSummary
    ? `Could not start the private Orca runtime (${reason}): ${stderrSummary}`
    : `Could not start the private Orca runtime (${reason}).`;
}

async function waitForStderrDrain(closed: Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      closed,
      new Promise<void>((resolveDone) => {
        onAbort = () => resolveDone();
        timer = setTimeout(onAbort, ms);
        timer.unref();
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Stages a private `orcad` template into `<root>/orcad` so `orcad.js`'s relative
 * `../runtimes/node-<sha>/bin/node` lookup resolves against `<root>/runtimes` (symlinked
 * to the template's sibling `runtimes/` directory when present) without writing runtime
 * artifacts back into the user's install slot.
 */
export function stageManagedRuntime(root: string, templateDir: string): StagedManagedRuntime {
  const runtimeDir = join(root, "orcad");
  const binDir = join(runtimeDir, "bin");
  const tempDir = join(root, "tmp");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(tempDir, { recursive: true });

  let runtimesLink: string | null = null;
  const siblingCandidates = [join(dirname(templateDir), "runtimes")];
  try {
    const realSibling = join(dirname(realpathSync(templateDir)), "runtimes");
    if (!siblingCandidates.includes(realSibling)) siblingCandidates.push(realSibling);
  } catch {
    // Keep the lexical sibling candidate if templateDir cannot be realpath'd.
  }
  const sourceRuntimes = siblingCandidates.find((dir) => isDirectory(dir));
  if (sourceRuntimes) {
    runtimesLink = join(root, "runtimes");
    symlinkSync(sourceRuntimes, runtimesLink, process.platform === "win32" ? "junction" : "dir");
  }

  for (const entry of readdirSync(templateDir)) {
    if (isTransientRuntimeEntry(entry)) continue;
    const from = join(templateDir, entry);
    const to = join(runtimeDir, entry);
    if (entry === "bin") {
      // Merge template bin entries into our staged bin folder without colliding with `bin/`.
      if (isDirectory(from)) {
        for (const item of readdirSync(from)) {
          const target = join(binDir, item);
          if (!existsSync(target)) symlinkSync(join(from, item), target);
        }
      }
      continue;
    }
    if (entry === "orcad.js") copyFileSync(from, to);
    else symlinkSync(from, to);
  }

  return { runtimeDir, binDir, tempDir, runtimesLink };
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
  sandboxRuntimeDir?: string;
  platform?: NodeJS.Platform;
  nodePath?: string;
  home?: string;
}): ManagedLaunchSpec {
  const platform = input.platform ?? process.platform;
  const { templateDir, profileDir, runtimeDir } = input;
  const sandboxRuntimeDir = input.sandboxRuntimeDir ?? runtimeDir;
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
        "-D", `RUNTIME=${realpathSync(sandboxRuntimeDir)}`,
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

  static async start(
    path: string | undefined,
    preview: boolean,
    signal: AbortSignal,
    options?: ManagedStartOptions,
  ): Promise<ManagedOrca> {
    const bundleDir = options?.templateDir ?? requireNativeWriter().bundleDir;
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
      await server.launch(signal, options);
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  private async launch(signal: AbortSignal, options?: ManagedStartOptions): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const staged = stageManagedRuntime(this.root, this.templateDir);
    const spec = resolveManagedLaunch({
      templateDir: this.templateDir,
      profileDir: this.dir,
      runtimeDir: staged.runtimeDir,
      sandboxRuntimeDir: this.root,
      platform: options?.platform,
      nodePath: options?.nodePath,
      home: options?.home,
    });
    if (spec.providerExec && !existsSync(join(staged.binDir, "orca-provider-exec"))) {
      symlinkSync(spec.providerExec, join(staged.binDir, "orca-provider-exec"));
    }
    const child = spawn(spec.command, spec.args, {
      cwd: homedir(), stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ORCA_USER_DATA_PATH: this.dir, ORCA_USER_DATA: this.dir,
        TMPDIR: staged.tempDir, DO_NOT_TRACK: "1", ORCA_TELEMETRY_DISABLED: "1",
        ORCA_DISABLE_REPO_REF_MAINTENANCE: "1", ORCA_AGENT_HOOKS_DISABLED: "1" },
    });
    this.server = child;
    let failed: Error | undefined;
    child.on("error", (error) => { failed = error; });

    const stderr = child.stderr;
    let stderrBuf: Buffer = Buffer.alloc(0);
    let stderrDone = !stderr;
    const stderrClosed = new Promise<void>((resolveDone) => {
      if (!stderr) return resolveDone();
      const markDone = () => {
        if (stderrDone) return;
        stderrDone = true;
        resolveDone();
      };
      stderr.on("end", markDone);
      stderr.on("close", markDone);
      stderr.on("error", markDone);
    });
    const onStderrData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      stderrBuf = appendRollingTail(stderrBuf, buf, MAX_STDERR_BYTES);
    };
    stderr?.on("data", onStderrData);

    const releaseStderr = (destroy: boolean) => {
      if (!stderr) return;
      stderr.off("data", onStderrData);
      if (destroy) {
        stderr.destroy();
      } else {
        stderrBuf = Buffer.alloc(0);
        stderr.resume();
        (stderr as { unref?: () => void }).unref?.();
      }
    };

    const runtime = join(this.dir, "orca-runtime.json");
    const until = Date.now() + (options?.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS);
    while (Date.now() < until) {
      signal.throwIfAborted();
      if (failed) {
        releaseStderr(true);
        throw failed;
      }
      if (child.exitCode !== null || child.signalCode) break;
      if (child.pid && readJson<{ pid: number }>(runtime)?.pid === child.pid) {
        releaseStderr(false);
        return;
      }
      await sleep(150, signal);
    }
    if ((child.exitCode !== null || child.signalCode) && !stderrDone) {
      await waitForStderrDrain(stderrClosed, STDERR_DRAIN_MS, signal);
    }
    const message = formatLaunchFailure(child.exitCode, child.signalCode, stderrBuf);
    releaseStderr(true);
    throw new UserError(message, "Check the profile and Orca logs.");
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
      child.stderr?.destroy();
      this.server = undefined;
    } finally {
      if (!this.server) rmSync(this.root, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}
