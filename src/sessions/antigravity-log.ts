// When an Antigravity chat is revealed, Orca also reads agy's generated transcript logs.
// A T3 journal uses different turn ids, so Orca would replay the entire copied log as new
// external turns. Rotate only a verified mirror's imported logs, keeping them next to the
// active log directory. The provider database, media, subagents and T3 source stay intact.
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ThreadLink } from "../model.ts";
import { moveSync } from "../util/files.ts";
import { antigravityHome } from "../util/paths.ts";
import {
  conversationStamp,
  countUserInputs,
  findInT3,
  readFullUserInputs,
  sanitizeTranscriptText,
} from "./antigravity.ts";

const FILES = ["transcript.jsonl", "transcript_full.jsonl"];
const PARTS = ["transcript", "transcript_full"];
export const ARCHIVE = "t3code2orca-imported";
const MAX_LOG_BYTES = 128 * 1024 * 1024;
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

interface MirrorContext {
  fullUserInputs: readonly string[];
  fallbackTitles: readonly (string | undefined)[];
}

function summaryTitleOf(home: string, id: string): string | undefined {
  const file = join(home, "conversation_summaries.db");
  if (!existsSync(file)) return undefined;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT title FROM conversation_summaries WHERE conversation_id = ?")
        .get(id) as { title?: unknown } | undefined;
      return typeof row?.title === "string" && row.title.trim() ? row.title.trim() : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Verifies that `copyPath` is still an untouched mirror of `sourcePath` — either byte-identical
 * or equal to the exact deterministic sanitized copy produced by `copyConversation()`. Any
 * external edit or appended turn fails verification.
 */
function matchesMirror(
  sourcePath: string,
  copyPath: string,
  ctx: MirrorContext,
  compact: boolean,
  startUserInputIndex = 0,
): boolean {
  const left = lstatSync(sourcePath);
  const right = lstatSync(copyPath);
  if (left.isFile() && right.isFile()) {
    if (left.size > MAX_LOG_BYTES || right.size > MAX_LOG_BYTES) return false;
    const leftBytes = readFileSync(sourcePath);
    const rightBytes = readFileSync(copyPath);
    if (left.size === right.size && leftBytes.equals(rightBytes)) return true;
    const leftText = leftBytes.toString("utf8");
    for (const fallbackTitle of ctx.fallbackTitles) {
      const expected = Buffer.from(
        sanitizeTranscriptText(leftText, {
          fullUserInputs: compact ? ctx.fullUserInputs : undefined,
          startUserInputIndex,
          fallbackTitle,
        }),
        "utf8",
      );
      if (expected.equals(rightBytes)) return true;
    }
    return false;
  }
  if (!left.isDirectory() || !right.isDirectory()) return false;
  const files = readdirSync(sourcePath).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (files.length !== readdirSync(copyPath).length) return false;
  let index = 0;
  for (const name of files) {
    if (!/^[A-Za-z0-9_-]+\.jsonl$/.test(name)) return false;
    const srcFile = join(sourcePath, name);
    const dstFile = join(copyPath, name);
    if (!existsSync(dstFile) || !lstatSync(srcFile).isFile()) return false;
    if (!matchesMirror(srcFile, dstFile, ctx, compact, index)) return false;
    if (compact) index += countUserInputs(readFileSync(srcFile, "utf8"));
  }
  return true;
}

const isCompactEntry = (name: string): boolean =>
  name === "transcript.jsonl" || basename(name) === "transcript";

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
  const ctx: MirrorContext = {
    fullUserInputs: readFullUserInputs(old),
    fallbackTitles: [...new Set([link.title ?? undefined, summaryTitleOf(home, id), undefined])],
  };
  if (realpathSync(copy) !== copy || realpathSync(source) !== source || existsSync(archive) ||
      names.join() !== entries(old).join() ||
      !names.every((name) => matchesMirror(join(old, name), join(active, name), ctx, isCompactEntry(name)))) {
    throw conflict();
  }

  const moved: string[] = [];
  const undo = () => {
    for (const name of moved.reverse()) {
      if (existsSync(join(active, name))) throw conflict();
      moveSync(join(archive, name), join(active, name));
    }
    if (existsSync(join(archive, "chunks"))) rmdirSync(join(archive, "chunks"));
    rmdirSync(archive);
  };
  mkdirSync(archive, { mode: 0o700 });
  try {
    for (const name of names) {
      if (!FILES.includes(name)) mkdirSync(join(archive, "chunks"), { recursive: true, mode: 0o700 });
      moveSync(join(active, name), join(archive, name));
      moved.push(name);
    }
    if (entries(active).length || conversationStamp(home, id) !== link.written ||
        conversationStamp(original, id) !== link.t3Seen ||
        !names.every((name) => matchesMirror(join(old, name), join(archive, name), ctx, isCompactEntry(name)))) {
      throw conflict();
    }
    return undo;
  } catch (error) {
    undo();
    throw error;
  }
}
