// Detects Git repositories, monorepo subdirectories, linked worktrees, and ownership issues
// without relying solely on `existsSync(join(path, ".git"))`.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { isDirectory } from "./files.ts";
import { realPath, samePath } from "./paths.ts";

export interface FolderInfo {
  exists: boolean;
  git: boolean;
  gitRoot?: string;
  linkedWorktree?: boolean;
  subdirectory?: boolean;
  dubiousOwnership?: boolean;
  warning?: string;
}

export type GitRevParse = (cwd: string) => {
  ok: true;
  toplevel: string;
  gitDir: string;
  gitCommonDir: string;
} | {
  ok: false;
  stderr: string;
  enoent?: boolean;
};

const DUBIOUS_OWNERSHIP = /dubious ownership/i;

function runGitRevParse(cwd: string): ReturnType<GitRevParse> {
  try {
    const out = execFileSync(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    );
    const lines = out.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length >= 3) {
      return { ok: true, toplevel: lines[0]!, gitDir: lines[1]!, gitCommonDir: lines[2]! };
    }
    return { ok: false, stderr: out };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string | Buffer };
    const stderr = typeof err.stderr === "string"
      ? err.stderr
      : Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8")
        : err.message ?? "";
    return { ok: false, stderr, enoent: err.code === "ENOENT" };
  }
}

/** Pure filesystem fallback when `git` is unavailable. Handles `.git` directories and files. */
function probeGitByFs(path: string): Omit<FolderInfo, "exists"> {
  let current = resolve(path);
  for (;;) {
    const marker = join(current, ".git");
    if (existsSync(marker)) {
      try {
        const stat = lstatSync(marker);
        if (stat.isDirectory()) {
          const subdirectory = !samePath(realPath(current), realPath(path));
          return { git: true, gitRoot: current, linkedWorktree: false, subdirectory };
        }
        if (stat.isFile()) {
          const text = readFileSync(marker, "utf8");
          const match = /^gitdir:\s*(.+)$/m.exec(text);
          if (match) {
            const rawTarget = match[1]!.trim();
            const resolved = isAbsolute(rawTarget) ? rawTarget : resolve(current, rawTarget);
            const linkedWorktree = /[\\/]worktrees[\\/]/.test(resolved);
            const subdirectory = !samePath(realPath(current), realPath(path));
            return { git: true, gitRoot: current, linkedWorktree, subdirectory };
          }
        }
      } catch {
        // Unreadable marker; keep walking or degrade cleanly.
      }
    }
    const parent = dirname(current);
    if (parent === current) return { git: false };
    current = parent;
  }
}

/**
 * Inspects a directory on this machine for Git repository status, monorepo subdirectories,
 * linked worktrees (`.git` files), and Linux `dubious ownership` errors.
 */
export function inspectFolder(
  path: string,
  revParse: GitRevParse = runGitRevParse,
): FolderInfo {
  if (!isDirectory(path)) return { exists: false, git: false };
  const probe = revParse(path);
  if (probe.ok) {
    const toplevel = resolve(probe.toplevel);
    const gitDir = isAbsolute(probe.gitDir) ? probe.gitDir : resolve(path, probe.gitDir);
    const gitCommonDir = isAbsolute(probe.gitCommonDir)
      ? probe.gitCommonDir
      : resolve(path, probe.gitCommonDir);
    const subdirectory = !samePath(realPath(toplevel), realPath(path));
    const linkedWorktree = !samePath(realPath(gitDir), realPath(gitCommonDir));
    return {
      exists: true,
      git: true,
      gitRoot: toplevel,
      linkedWorktree,
      subdirectory,
    };
  }
  if (DUBIOUS_OWNERSHIP.test(probe.stderr)) {
    const canonical = realPath(path);
    return {
      exists: true,
      git: false,
      dubiousOwnership: true,
      warning:
        `Git reported dubious ownership for ${path}; registering as a plain folder instead. ` +
        `Fix with: git config --global --add safe.directory ${JSON.stringify(canonical)}`,
    };
  }
  if (probe.enoent) {
    return { exists: true, ...probeGitByFs(path) };
  }
  // Not a git repository (or git failed for another reason).
  return { exists: true, git: false };
}
