// A Codex welcome import may have only a 16 KiB preview of a command or patch in Orca.
// Look for the exact output in selected local rollouts. Forks can share earlier events,
// so match the complete UTF-8 byte count and SHA-256, never a title, time or prefix.
import { basename, join } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import * as zlib from "node:zlib";

import { sha256 } from "../util/misc.ts";
import { codexHome, realPath, relativeInside } from "../util/paths.ts";

const MAX_ROLLOUT = 128 * 1024 * 1024;
interface Change {
  type: string;
  content?: string;
  unified_diff?: string;
}

/** Orca combines a set of new files into one standard unified diff, sorted by path. */
function additions(files: [string, Change][]): string | null {
  const patches: string[] = [];
  for (const [path, change] of files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (change.type !== "add" || !change.content) return null;
    const lines = change.content.replace(/\n$/, "").split("\n");
    patches.push([
      `diff --git a/${path} b/${path}`, "--- /dev/null", `+++ b/${path}`,
      `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => "+" + line),
    ].join("\n"));
  }
  return patches.join("\n");
}

function scan(file: string, session: string, accept: (value: unknown) => void): void {
  const name = basename(file);
  if (!name.endsWith(`-${session}.jsonl`) && !name.endsWith(`-${session}.jsonl.zst`)) return;
  const root = realPath(join(codexHome(), "sessions"));
  if (!relativeInside(root, realPath(file))) return;
  const info = lstatSync(file);
  if (!info.isFile() || info.size > MAX_ROLLOUT) return;
  const raw = readFileSync(file);
  const data = name.endsWith(".zst")
    ? zlib.zstdDecompressSync(raw, { maxOutputLength: MAX_ROLLOUT }) : raw;
  let start = 0;
  while (start < data.length) {
    const lf = data.indexOf(10, start);
    const line = data.toString("utf8", start, lf < 0 ? data.length : lf);
    if (start === 0) {
      const header = JSON.parse(line);
      if (header.type !== "session_meta" || header.payload?.id !== session) return;
    } else if (line.includes("item_completed")) {
      const record = JSON.parse(line);
      if (record.type === "event_msg" && record.payload?.type === "item_completed") {
        const item = record.payload.item;
        if (item?.type === "CommandExecution") accept(item.aggregated_output);
        if (item?.type === "FileChange" && item.changes) {
          const files: [string, Change][] = Object.entries(item.changes);
          for (const [, change] of files) {
            accept(change.content);
            accept(change.unified_diff);
          }
          if (files.length > 1) accept(additions(files));
        }
      }
    }
    if (lf < 0) break;
    start = lf + 1;
  }
}

export function recordedOutputs(
  files: { sourceFile?: string; session: string }[],
  wanted: Map<string, number>,
): Map<string, string> {
  const found = new Map<string, string>();
  const sizes = new Set(wanted.values());
  for (const { sourceFile, session } of files) {
    if (found.size === wanted.size) break;
    if (!sourceFile) continue;
    try {
      scan(sourceFile, session, (text) => {
        if (typeof text !== "string") return;
        const size = Buffer.byteLength(text);
        if (!sizes.has(size)) return;
        const digest = sha256(text);
        if (wanted.get(digest) === size) found.set(digest, text);
      });
    } catch {
      // A missing, damaged or unsupported rollout does not invalidate Orca's own preview.
    }
  }
  return found;
}
