// When an Antigravity chat is revealed, Orca also reads agy's generated transcript logs.
// A T3 journal uses different turn ids, so Orca would replay the entire copied log as new
// external turns. Rotate only a verified mirror's imported logs, keeping them next to the
// active log directory. The provider database, media, subagents and T3 source stay intact.
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync,
} from "node:fs";
import { join } from "node:path";

import type { ThreadLink } from "../model.ts";
import { antigravityHome } from "../util/paths.ts";
import { conversationStamp, findInT3 } from "./antigravity.ts";

const FILES = ["transcript.jsonl", "transcript_full.jsonl"];
const PARTS = ["transcript", "transcript_full"];
export const ARCHIVE = "t3code2orca-imported";
const conflict = () => new Error("Antigravity's copied transcript changed. Kept the existing history.");

function entries(folder: string): string[] {
  if (!existsSync(folder)) return [];
  if (!lstatSync(folder).isDirectory()) throw conflict();
  const names = FILES.filter((name) => existsSync(join(folder, name)));
  const chunks = join(folder, "chunks");
  if (existsSync(chunks)) {
    if (!lstatSync(chunks).isDirectory()) throw conflict();
    for (const name of PARTS) {
      if (existsSync(join(chunks, name))) names.push(join("chunks", name));
    }
  }
  return names;
}

/** After a successful import this directory contains no transcript. A later CLI turn
 * can appear here before either the SQLite stamp or the Orca journal changes. */
export function hasNewLogs(home: string, id: string): boolean {
  return entries(join(home, "brain", id, ".system_generated", "logs")).length > 0;
}

function identical(a: string, b: string): boolean {
  const left = lstatSync(a);
  const right = lstatSync(b);
  if (left.isFile() && right.isFile()) {
    return left.size === right.size && left.size <= 128 * 1024 * 1024 &&
      readFileSync(a).equals(readFileSync(b));
  }
  if (!left.isDirectory() || !right.isDirectory()) return false;
  const files = readdirSync(a);
  return files.length === readdirSync(b).length && files.every((name) =>
    /^\d+\.jsonl$/.test(name) && lstatSync(join(a, name)).isFile() &&
    identical(join(a, name), join(b, name)));
}

/** Check again just before publication. A matching id alone does not authorize moving a log. */
export function rotateCopiedLogs(
  link: ThreadLink, baseDir: string, home = antigravityHome(),
): () => void {
  const id = link.session;
  const original = findInT3(baseDir, id);
  if (!original || link.kind !== "copy" || link.agent !== "antigravity" || link.from !== "t3" ||
      !link.written || !link.t3Seen || conversationStamp(original, id) !== link.t3Seen ||
      conversationStamp(home, id) !== link.written) throw conflict();
  const system = (root: string) => join(realpathSync(root), "brain", id, ".system_generated");
  const source = system(original);
  const copy = system(home);
  if (source === copy) throw conflict();
  const active = join(copy, "logs");
  const archive = join(copy, ARCHIVE);
  const old = join(source, "logs");
  const names = entries(active);
  if (names.length === 0) return () => {};
  if (realpathSync(copy) !== copy || realpathSync(source) !== source || existsSync(archive) ||
      names.join() !== entries(old).join() ||
      !names.every((name) => identical(join(old, name), join(active, name)))) throw conflict();

  const moved: string[] = [];
  const undo = () => {
    for (const name of moved.reverse()) {
      if (existsSync(join(active, name))) throw conflict();
      renameSync(join(archive, name), join(active, name));
    }
    if (existsSync(join(archive, "chunks"))) rmdirSync(join(archive, "chunks"));
    rmdirSync(archive);
  };
  mkdirSync(archive, { mode: 0o700 });
  try {
    for (const name of names) {
      if (!FILES.includes(name)) mkdirSync(join(archive, "chunks"), { recursive: true, mode: 0o700 });
      renameSync(join(active, name), join(archive, name));
      moved.push(name);
    }
    if (entries(active).length || conversationStamp(home, id) !== link.written ||
        conversationStamp(original, id) !== link.t3Seen ||
        !names.every((name) => identical(join(old, name), join(archive, name)))) throw conflict();
    return undo;
  } catch (error) {
    undo();
    throw error;
  }
}
