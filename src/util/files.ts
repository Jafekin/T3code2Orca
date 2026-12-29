import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { UserError } from "./misc.ts";

const hasCode = (error: unknown, ...codes: string[]): boolean =>
  error instanceof Error && codes.includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * Moves a file or directory across volumes safely. Uses atomic `renameSync` on the same
 * filesystem and falls back to staging a copy beside `to`, atomically renaming it into place,
 * and removing `from` only after publication when `EXDEV` occurs.
 */
export function moveSync(
  from: string,
  to: string,
  rename: (source: string, destination: string) => void = renameSync,
): void {
  try {
    rename(from, to);
    return;
  } catch (error) {
    if (!hasCode(error, "EXDEV")) throw error;
  }
  const info = lstatSync(from);
  const parent = dirname(to);
  mkdirSync(parent, { recursive: true });
  const temp = `${to}.t3o-${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  try {
    if (info.isDirectory()) {
      cpSync(from, temp, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      renameSync(temp, to);
      rmSync(from, { recursive: true, force: true });
      return;
    }
    if (info.isSymbolicLink()) {
      symlinkSync(readlinkSync(from), temp);
      renameSync(temp, to);
      rmSync(from, { force: true });
      return;
    }
    copyFileSync(from, temp);
    if (process.platform !== "win32") chmodSync(temp, info.mode & 0o777);
    try {
      utimesSync(temp, info.atime, info.mtime);
    } catch {
      // Preserve timestamps when the destination filesystem allows it.
    }
    renameSync(temp, to);
    rmSync(from, { force: true });
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

export function readJson<T>(path: string): T | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return null;
    throw error;
  }
  return JSON.parse(text) as T;
}

/** Replaces the file in one step, readable by this user only. */
export function writeFileAtomic(path: string, content: string | Buffer, createOnly = false): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    if (createOnly) {
      // Publish an already complete file without clobbering a session the agent just created.
      linkSync(temporary, path);
      rmSync(temporary);
    } else renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** size:mtime, or null when there is no such file. Changes whenever the file is written. */
export function fileStamp(path: string): string | null {
  try {
    const { size, mtimeNs } = statSync(path, { bigint: true });
    return `${size}:${mtimeNs}`;
  } catch {
    return null;
  }
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another user.
    return hasCode(error, "EPERM");
  }
}

/** One run at a time per state folder. Returns the release. */
export function acquireLock(directory: string): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "run.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = openSync(path, "wx", 0o600);
      writeFileSync(handle, String(process.pid));
      closeSync(handle);
      return () => {
        // Only this run's own lock: it may have been taken over after a clock or pid mix-up.
        if (readOwner(path) === process.pid) rmSync(path, { force: true });
      };
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const owner = readOwner(path);
      if (owner !== null && owner !== process.pid && isProcessAlive(owner)) {
        throw new UserError(
          `Another t3code2orca run (process ${owner}) is working on the same links.`,
          "Wait for it, or stop the running `sync --watch` first.",
        );
      }
      rmSync(path, { force: true });
    }
  }
  throw new UserError(`Could not take the lock at ${path}.`);
}

function readOwner(path: string): number | null {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}
