// Opt-in, offline only. Use the writer shipped with Orca, on a private staging copy. The
// runtime and the writer must never own the profile at the same time.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import * as zlib from "node:zlib";

import { conversationKey } from "../agents.ts";
import { nativeFork } from "../forks.ts";
import type { LinkedFork, T3Thread, ThreadLink } from "../model.ts";
import { rotateCopiedLogs } from "../sessions/antigravity-log.ts";
import { recordedOutputs } from "../sessions/codex.ts";
import type { T3Api } from "../t3/api.ts";
import { fileStamp, isProcessAlive, moveSync, readJson } from "../util/files.ts";
import { errorMessage, sha256, UserError } from "../util/misc.ts";
import { antigravityHome, orcaDataDirs, realPath, samePath } from "../util/paths.ts";
import { findExecutable } from "../util/proc.ts";
import { stageRefresh, type Refresh } from "./refresh.ts";
import { forkBoundary, journalItems, turnIdOf, withImportedTools, type JournalItem, type KeepOutput } from "./timeline.ts";

const DATABASE = "agent-session-domain.db";
const WRITER_NAME = "journal-sql-worker-entry.js";
const MAC_BUNDLE = "/Applications/Orca.app/Contents/Resources/orcad-template";
// Verified SHA-256 digests of Orca's pure-JS journal-sql-worker-entry.js (1.4.304+).
const VERIFIED_WRITER_SHA256 = new Set([
  "d066adc73811e3566b9b440201a02b7d0185b35e4119ca9282be41786bb142ac",
]);
// Required private protocol markers for verifying a newer Orca 1.4.304+ pure-JS writer on Linux/macOS.
const WRITER_MARKERS = [
  "epoch-replace",
  "legacy_import",
  "fork-boundary",
  "journal_chat_state",
  "agent_session_records",
] as const;

export interface NativeBundle {
  writer: string;
  bundleDir: string;
  explicit: boolean;
}

export interface BundleSearchOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  extraDirs?: readonly string[];
  executables?: readonly string[];
}

function resolveWriterInDir(dir: string): NativeBundle | null {
  const candidates = [
    dir,
    join(dir, "orcad-template"),
    join(dir, "resources", "orcad-template"),
    join(dir, "Resources", "orcad-template"),
  ];
  for (const base of candidates) {
    const writer = join(base, WRITER_NAME);
    try {
      if (statSync(writer).isFile()) {
        return { writer, bundleDir: base, explicit: false };
      }
    } catch {
      // Not here.
    }
  }
  return null;
}

const naturalDesc = new Intl.Collator("en", { numeric: true });

const ACTIVE_POINTER_FIELDS = [
  "active",
  "dir",
  "path",
  "orcadDir",
  "activeDir",
  "bundleDir",
  "templateDir",
  "version",
  "activeVersion",
  "previous",
] as const;

function resolveRemoteSlot(remoteDir: string, value: unknown): NativeBundle | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const candidates = isAbsolute(trimmed)
    ? [trimmed]
    : trimmed.startsWith("orcad-")
      ? [join(remoteDir, trimmed)]
      : [join(remoteDir, `orcad-${trimmed}`), resolve(remoteDir, trimmed)];
  for (const dir of candidates) {
    const found = resolveWriterInDir(dir);
    if (found) return found;
  }
  return null;
}

/**
 * Locates an `orcad` bundle inside an `~/.orca-remote` directory:
 * 1. Follows `orcad-active.json` (preferring `active` / path / version fields, falling back to `previous`).
 * 2. Scans `orcad-*` subdirectories, preferring `.install-complete` and newest mtime/version.
 * 3. Falls back to bounded scan inside `remoteDir`.
 */
function findInOrcaRemote(remoteDir: string): NativeBundle | null {
  try {
    if (!statSync(remoteDir).isDirectory()) return null;
  } catch {
    return null;
  }
  const pointer = readJson<Record<string, unknown>>(join(remoteDir, "orcad-active.json"));
  if (pointer && typeof pointer === "object" && !Array.isArray(pointer)) {
    for (const field of ACTIVE_POINTER_FIELDS) {
      const found = resolveRemoteSlot(remoteDir, pointer[field]);
      if (found) return found;
    }
  }
  let entries: string[];
  try {
    entries = readdirSync(remoteDir);
  } catch {
    return null;
  }
  const slots: { name: string; path: string; complete: number; mtimeMs: number }[] = [];
  for (const name of entries) {
    if (!name.startsWith("orcad-")) continue;
    const child = join(remoteDir, name);
    try {
      const stat = statSync(child);
      if (!stat.isDirectory()) continue;
      slots.push({
        name,
        path: child,
        complete: existsSync(join(child, ".install-complete")) ? 1 : 0,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      continue;
    }
  }
  slots.sort(
    (a, b) =>
      b.complete - a.complete ||
      b.mtimeMs - a.mtimeMs ||
      naturalDesc.compare(b.name, a.name),
  );
  for (const slot of slots) {
    const found = resolveWriterInDir(slot.path);
    if (found) return found;
  }
  return scanForWriter(remoteDir, 2);
}

/** Bounded breadth-first scan for `journal-sql-worker-entry.js` inside headless Orca install trees. */
function scanForWriter(root: string, maxDepth = 3): NativeBundle | null {
  try {
    if (!statSync(root).isDirectory()) return null;
  } catch {
    return null;
  }
  const direct = resolveWriterInDir(root);
  if (direct) return direct;
  if (maxDepth <= 0) return null;
  let entries: string[];
  try {
    entries = readdirSync(root).sort((a, b) => naturalDesc.compare(b, a));
  } catch {
    return null;
  }
  const SKIP = new Set(["node_modules", "profiles", "logs", "t3code2orca-backup", "t3code2orca-outputs"]);
  for (const entry of entries) {
    if (entry.startsWith(".") || SKIP.has(entry)) continue;
    const child = join(root, entry);
    try {
      if (!lstatSync(child).isDirectory()) continue;
    } catch {
      continue;
    }
    const found = scanForWriter(child, maxDepth - 1);
    if (found) return found;
  }
  return null;
}

/**
 * Dynamically locates Orca's pure-JS `journal-sql-worker-entry.js` across macOS and Linux
 * (desktop app bundles, headless `orcad` installations under `~/.orca`, PATH executables,
 * common system directories, and explicit environment variable overrides).
 */
export function findNativeBundle(options: BundleSearchOptions = {}): NativeBundle | null {
  const platform = options.platform ?? process.platform;
  const vars = options.env ?? process.env;
  const home = options.home ?? homedir();
  const readEnv = (name: string): string | undefined => vars[name]?.trim() || undefined;
  const expand = (path: string): string =>
    path === "~" ? home : /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;

  // 1. Explicit env overrides.
  const explicitWriter = readEnv("ORCA_NATIVE_WRITER") ?? readEnv("T3CODE2ORCA_ORCA_WRITER");
  if (explicitWriter) {
    const file = resolve(expand(explicitWriter));
    try {
      if (statSync(file).isFile()) {
        return { writer: file, bundleDir: dirname(file), explicit: true };
      }
    } catch {
      // Fall through to report missing explicit path if nothing else matches.
    }
    return null;
  }
  let explicitDirSet = false;
  for (const key of ["ORCA_ORCAD_TEMPLATE_PATH", "ORCA_ORCAD_DIR", "ORCA_RESOURCES_DIR", "ORCA_APP_DIR"]) {
    const value = readEnv(key);
    if (!value) continue;
    explicitDirSet = true;
    const found = resolveWriterInDir(resolve(expand(value)));
    if (found) return { ...found, explicit: true };
  }
  if (explicitDirSet) return null;

  // 2. Caller-provided extra directories (useful in tests and custom setups).
  for (const dir of options.extraDirs ?? []) {
    const found = resolveWriterInDir(dir) ?? scanForWriter(dir, 2);
    if (found) return found;
  }

  // 3. macOS app bundles.
  if (platform === "darwin") {
    for (const dir of [
      MAC_BUNDLE,
      join(home, "Applications", "Orca.app", "Contents", "Resources", "orcad-template"),
    ]) {
      const found = resolveWriterInDir(dir);
      if (found) return found;
    }
  }

  // 4. Paths relative to `orcad`, `orca`, or `orca-ide` executables on PATH.
  const executables = options.executables ?? (
    ["orcad", "orca", "orca-ide"]
      .map((name) => findExecutable([name]))
      .filter((found): found is string => found !== null)
  );
  for (const exe of executables) {
    const exeDir = dirname(realPath(exe));
    for (const rel of [
      exeDir,
      join(exeDir, "orcad-template"),
      join(exeDir, ".."),
      join(exeDir, "..", "orcad-template"),
      join(exeDir, "..", "resources", "orcad-template"),
      join(exeDir, "..", "Resources", "orcad-template"),
      join(exeDir, "..", "lib", "orca", "resources", "orcad-template"),
      join(exeDir, "..", "share", "orca", "resources", "orcad-template"),
    ]) {
      const found = resolveWriterInDir(rel);
      if (found) return found;
    }
  }

  // 5. Headless Orca remote installations (~/.orca-remote/orcad-* with orcad-active.json)
  //    and Orca data / server directories (~/.orca, ~/.local/share/Orca, etc.).
  const dataDirs = orcaDataDirs(undefined, { platform, home, env: vars });
  const remoteRoots = [
    join(home, ".orca-remote"),
    ...dataDirs.map((dir) => join(dir, ".orca-remote")),
  ];
  const seenRemote = new Set<string>();
  for (const remoteDir of remoteRoots) {
    const resolved = resolve(remoteDir);
    if (seenRemote.has(resolved)) continue;
    seenRemote.add(resolved);
    const found = findInOrcaRemote(resolved);
    if (found) return found;
  }
  const headlessRoots = [
    ...dataDirs,
    join(home, ".orca"),
    join(home, ".local", "share", "orca"),
    join(home, ".local", "lib", "orca"),
  ];
  const seen = new Set<string>();
  for (const root of headlessRoots) {
    const resolved = resolve(root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const found = scanForWriter(resolved, 3);
    if (found) return found;
  }

  // 6. Common Linux system install locations.
  if (platform === "linux") {
    for (const dir of [
      "/opt/Orca/resources/orcad-template",
      "/opt/orca/resources/orcad-template",
      "/opt/orca/orcad-template",
      "/usr/lib/orca/resources/orcad-template",
      "/usr/lib/orca-ide/resources/orcad-template",
      "/usr/lib/orca/orcad-template",
      "/usr/share/orca/resources/orcad-template",
      "/usr/share/orca-ide/resources/orcad-template",
      "/usr/local/lib/orca/resources/orcad-template",
      "/usr/local/share/orca/orcad-template",
    ]) {
      const found = resolveWriterInDir(dir);
      if (found) return found;
    }
  }

  return null;
}

/**
 * Returns true when `filePath` cannot be modified by other non-root users:
 * - If the file itself is not world-writable (`(mode & 0o002) === 0`), returns true.
 * - If it is world-writable (e.g. `0666` unpacked from an Orca tarball), returns true only
 *   when the real file is owned by the current user or root AND at least one ancestor directory
 *   is private (`(mode & 0o077) === 0`, e.g. `0700`) owned by the current user or root, with
 *   every intermediate directory between that private ancestor and the file owned by the current
 *   user or root and not world-writable.
 */
export function isWritableFileContained(
  filePath: string,
  options: { uid?: number; stopAt?: string } = {},
): boolean {
  const real = realpathSync(filePath);
  const stat = statSync(real);
  if ((stat.mode & 0o002) === 0) return true;
  const myUid = options.uid ??
    (typeof process.geteuid === "function"
      ? process.geteuid()
      : typeof process.getuid === "function"
        ? process.getuid()
        : null);
  const isTrustedOwner = (uid: number): boolean => uid === 0 || (myUid !== null && uid === myUid);
  if (!isTrustedOwner(stat.uid)) return false;
  const stopAt = options.stopAt ? realpathSync(options.stopAt) : null;
  let cur = dirname(real);
  for (;;) {
    const dirStat = statSync(cur);
    if (!isTrustedOwner(dirStat.uid) || (dirStat.mode & 0o002) !== 0) return false;
    if ((dirStat.mode & 0o077) === 0) return true;
    if (stopAt && cur === stopAt) return false;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function verifyNativeWriter(bundle: NativeBundle): void {
  const realWriter = realpathSync(bundle.writer);
  const stat = statSync(realWriter);
  if (!stat.isFile()) {
    throw new UserError(
      `Orca journal writer at ${bundle.writer} is not a regular file.`,
      "Run without --native-history for a portable migration.",
    );
  }
  if (process.platform !== "win32" && !isWritableFileContained(realWriter)) {
    throw new UserError(
      `Refusing to run world-writable Orca journal writer at ${bundle.writer}.`,
      "Move it inside a private (0700) directory, fix its permissions, or run without --native-history for a portable migration.",
    );
  }
  const bytes = readFileSync(realWriter);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (VERIFIED_WRITER_SHA256.has(digest)) return;
  const text = bytes.toString("utf8");
  const hasMarkers = WRITER_MARKERS.every((marker) => text.includes(marker));
  const hasSiblingOrcad =
    existsSync(join(bundle.bundleDir, "orcad.js")) ||
    existsSync(join(bundle.bundleDir, "orcad-server.js"));
  if (hasMarkers && (hasSiblingOrcad || bundle.explicit)) return;
  throw new UserError(
    `This Orca journal writer (${bundle.writer}) does not match the expected Orca 1.4.304+ protocol.`,
    "Update Orca, point ORCA_ORCAD_TEMPLATE_PATH to a valid orcad installation, or run without --native-history for a portable migration.",
  );
}

export function requireNativeWriter(options: BundleSearchOptions = {}): NativeBundle {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new UserError("Native history needs Node.js with Zstandard support (22.15+, 23.8+ or 24+).");
  }
  const bundle = findNativeBundle(options);
  if (!bundle) {
    throw new UserError(
      "Could not find Orca's journal-sql-worker-entry.js for --native-history.",
      "Install Orca / orcad, set ORCA_ORCAD_TEMPLATE_PATH (or ORCA_NATIVE_WRITER), or run without --native-history for a portable migration.",
    );
  }
  verifyNativeWriter(bundle);
  return bundle;
}

export function profileActive(dir: string): boolean {
  const runtime = readJson<{ pid: number }>(join(dir, "orca-runtime.json"));
  const participants = join(dir, ".profile-state-access", "participants");
  return (!!runtime && isProcessAlive(runtime.pid)) || existsSync(join(dir, "orcad.lock")) ||
    (existsSync(participants) && readdirSync(participants).length > 0);
}

export function requireStopped(dir: string, startingRuntime = false): void {
  if (profileActive(dir)) {
    throw new UserError("Orca is using this profile. Quit Orca before running --native-history.");
  }
  // A previous read-only connection can leave an empty WAL and a non-empty shared index.
  // Only Orca itself is allowed to open and recover that profile, never the offline writer.
  for (const suffix of startingRuntime ? ["-wal", "-journal"] : ["-wal", "-shm", "-journal"]) {
    const path = join(dir, DATABASE + suffix);
    if (existsSync(path) && lstatSync(path).size > 0) {
      throw new UserError("The Orca journal is still open. Open and quit Orca cleanly first.");
    }
  }
}

export interface HistoryBackfill {
  chatId: string;
  source: string | null;
  cursor: { epoch: string; sequence: number };
}

export interface HistoryJob {
  thread: T3Thread;
  link: ThreadLink;
  parent?: ThreadLink;
  refreshPath?: string;
  backfill?: HistoryBackfill;
}

/**
 * Checks whether an existing Orca chat (e.g. from an earlier non-native migration) is still an
 * untouched adopted session in `agent-session-domain.db` that can safely receive backfilled
 * native history offline.
 */
export function isBackfillableNativeChat(
  orcaDataDir: string,
  link: ThreadLink,
  chatId: string,
): boolean {
  const file = join(orcaDataDir, DATABASE);
  if (!existsSync(file)) return false;
  try {
    return read(file, (db) => {
      const row = db.prepare(`
        SELECT json_extract(a.record_json, '$.provider') AS agent,
               json_extract(a.record_json, '$.forkedFrom') AS fork,
               json_extract(a.record_json, '$.providerHandleChain[0].handle') AS handle
          FROM journal_chat_state j JOIN agent_session_records a USING(session_id)
         WHERE j.session_id = ?
           AND json_extract(a.record_json, '$.location.executionHostId') = 'local'
           AND json_extract(a.record_json, '$.providerSwitchedAtFence') IS NULL
           AND json_array_length(a.record_json, '$.providerHandleChain') = 1
           AND json_extract(a.record_json, '$.providerHandleChain[0].origin') = 'adopted'
           AND NOT EXISTS (SELECT 1 FROM journal_submission_attempts x WHERE x.session_id = j.session_id)
           AND NOT EXISTS (SELECT 1 FROM journal_queue_cards x WHERE x.session_id = j.session_id)
           AND NOT EXISTS (SELECT 1 FROM journal_send_receipts x WHERE x.session_id = j.session_id)
      `).get(chatId);
      if (!row || !row.handle || row.agent !== link.agent || row.fork) return false;
      const handle = JSON.parse(String(row.handle));
      const id = handle.threadId ?? handle.sessionId ?? handle.nativeId;
      return typeof id === "string" &&
        conversationKey(link.agent, id) === conversationKey(link.agent, link.session);
    });
  } catch {
    return false;
  }
}

/** The shell is ordered by activity. A child may precede its parent and grandparent. */
function parentsFirst(jobs: HistoryJob[]): HistoryJob[] {
  const pending = new Map(jobs.map((job) => [job.thread.id, job]));
  const visiting = new Set<string>();
  const ordered: HistoryJob[] = [];
  const visit = (id: string) => {
    const job = pending.get(id);
    if (!job) return;
    if (visiting.has(id)) throw new Error("Cyclic T3 Code fork chain. Nothing was installed.");
    visiting.add(id);
    if (job.thread.fork) visit(job.thread.fork.parentThreadId);
    visiting.delete(id);
    pending.delete(id);
    ordered.push(job);
  };
  for (const job of jobs) visit(job.thread.id);
  return ordered;
}

interface Target {
  sessionId: string;
  workspaceId: string;
  epoch: string;
  fence: number;
  providerHandle: object;
}

function read<T>(path: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Check the actual provider, native id, ownership, idle state, revision and submissions. Even
 * one failed or queued send belongs to the user. A matching title or message count is insufficient. */
function targetOf(file: string, link: ThreadLink, backfill?: HistoryBackfill): Target {
  const history = link.history ?? backfill;
  if (!history || history.chatId !== link.chatId || link.from !== "t3") {
    throw new Error("This tool did not create that chat. Kept its history.");
  }
  const row = read(file, (db) => db.prepare(`
    SELECT j.workspace_id, j.epoch, j.last_sequence, j.context_boundary, j.highest_fence,
           json_extract(a.record_json, '$.provider') AS agent,
           json_extract(a.record_json, '$.forkedFrom') AS fork,
           json_extract(a.record_json, '$.accountHome.path') AS account_home,
           json_extract(a.record_json, '$.lease.runtimeFence') AS fence,
           json_extract(a.record_json, '$.providerHandleChain[0].handle') AS handle
      FROM journal_chat_state j JOIN agent_session_records a USING(session_id)
     WHERE j.session_id = ? AND json_extract(a.record_json,'$.lease.claimStatus') = 'released'
       AND json_extract(a.record_json,'$.location.executionHostId') = 'local'
       AND json_extract(a.record_json,'$.providerSwitchedAtFence') IS NULL
       AND json_array_length(a.record_json,'$.providerHandleChain') = 1
       AND json_extract(a.record_json,'$.providerHandleChain[0].origin') = 'adopted'
       AND NOT EXISTS (SELECT 1 FROM journal_submission_attempts x WHERE x.session_id=j.session_id)
       AND NOT EXISTS (SELECT 1 FROM journal_queue_cards x WHERE x.session_id=j.session_id)
       AND NOT EXISTS (SELECT 1 FROM journal_send_receipts x WHERE x.session_id=j.session_id)
  `).get(history.chatId));
  const changed = "The chat changed or was used in Orca. Kept its history.";
  if (!row || !row.epoch || !row.handle || row.agent !== link.agent ||
      row.fence !== row.highest_fence || row.last_sequence !== history.cursor.sequence) {
    throw new Error(changed);
  }
  const prior = nativeFork(link.fork);
  if (!isDeepStrictEqual(row.fork ? JSON.parse(String(row.fork)) : undefined, prior)) throw new Error(changed);
  const epoch = String(row.epoch);
  const cursorEpoch = Number(row.context_boundary) <= 1 ? epoch :
    `context-v1:${sha256(JSON.stringify([epoch, row.context_boundary]))}`;
  if (cursorEpoch !== history.cursor.epoch) throw new Error(changed);
  if (link.agent === "antigravity" && (typeof row.account_home !== "string" ||
      !samePath(realPath(row.account_home), realPath(dirname(antigravityHome()))))) {
    throw new Error("Orca uses a different Antigravity account home. Kept its history.");
  }
  const handle = JSON.parse(String(row.handle));
  const id = handle.threadId ?? handle.sessionId ?? handle.nativeId;
  if (typeof id !== "string" ||
      conversationKey(link.agent, id) !== conversationKey(link.agent, link.session)) {
    throw new Error(changed);
  }
  const { provider, ...fields } = handle;
  const providerHandle = provider
    ? { ...fields, kind: provider }
    : { kind: "opaque", agent: link.agent, value: id };
  return {
    sessionId: history.chatId, workspaceId: String(row.workspace_id),
    epoch, fence: Number(row.fence), providerHandle,
  };
}

/** Resolve only the direct parent. Use the last visible message of the *recorded* run,
 * including an unanswered user message. Never fall forward to the latest parent turn. */
function parentAnchor(
  file: string, job: HistoryJob, results: Map<string, HistoryResult>,
): Pick<LinkedFork, "parentChatId" | "parentWorkspaceId" | "sourceItemId" | "sourceMessage"> {
  const { thread, link, parent } = job;
  const fork = thread.fork;
  if (link.fork && (link.fork.chatId !== link.chatId || link.fork.parentThreadId !== fork?.parentThreadId ||
      link.fork.sideChat !== fork.sideChat || link.fork.sourceRunId !== fork.sourceRunId)) {
    throw new Error("The original T3 Code fork changed. Kept the previous history.");
  }
  if (!fork) return {};
  const id = parent?.chatId;
  const parentHistoryChatId =
    parent?.history?.chatId ?? (parent && results.get(parent.t3)?.count ? id : undefined);
  if (!parent || !id || parent.t3 !== fork.parentThreadId || id === link.chatId ||
      (parentHistoryChatId !== id && link.fork?.parentChatId !== id) ||
      (!parent.history?.seen && !results.get(parent.t3)?.count && !link.fork?.parentChatId)) {
    if (link.fork?.parentChatId) throw new Error("Cannot verify the existing parent. Kept its child intact.");
    return {};
  }
  if (link.fork?.parentChatId && link.fork.parentChatId !== id) throw new Error("The linked parent changed.");
  return read(file, (db) => {
    const record = db.prepare(`SELECT j.workspace_id FROM journal_chat_state j
      JOIN agent_session_records a USING(session_id) WHERE j.session_id=?`).get(id);
    if (!record) {
      if (link.fork?.parentChatId) throw new Error("The original parent is missing. Kept its child intact.");
      return {};
    }
    const address = { parentChatId: id, parentWorkspaceId: String(record.workspace_id) };
    if (!fork.sourceRunId) return address;
    const row = db.prepare(`
      SELECT m.item_id, (SELECT count(*) FROM journal_items x
        WHERE x.session_id=m.session_id AND x.hidden=0 AND x.kind='message'
          AND x.message_role IN ('user','assistant') AND x.ordinal<=m.ordinal) AS position
        FROM journal_items t JOIN journal_items m ON m.session_id=t.session_id
          AND (m.turn_item_id=t.item_id OR m.item_id=json_extract(t.payload_json,'$.body.userItemId'))
       WHERE t.session_id=? AND t.hidden=0 AND t.kind='turn' AND t.turn_id=?
         AND m.hidden=0 AND m.kind='message' AND m.message_role IN ('user','assistant')
       ORDER BY m.ordinal DESC LIMIT 1
    `).get(id, turnIdOf(fork.sourceRunId));
    if (!row && link.fork?.sourceItemId) throw new Error("The original fork point is missing.");
    return row ? { ...address, sourceItemId: String(row.item_id), sourceMessage: Number(row.position) }
      : address;
  });
}

interface Reply {
  type: string;
  error?: { message?: string };
  readOnly?: boolean;
  commit?: { cursor: { epoch: string; sequence: number } };
}

async function response(worker: Worker, expected: string): Promise<Reply> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
  try {
    const [reply] = await Promise.race([
      once(worker, "message", { signal }),
      once(worker, "exit", { signal }).then(() => { throw new Error("Orca's writer exited."); }),
    ]) as [Reply];
    if (reply.type !== expected || reply.readOnly) {
      throw new Error(reply.error?.message ?? "Orca refused to write the staged journal.");
    }
    return reply;
  } finally {
    controller.abort();
  }
}

async function write(worker: Worker, target: Target, items: JournalItem[]) {
  const { fence, providerHandle, ...address } = target;
  // Identical operation to Orca adopting a legacy provider transcript. A single transaction
  // covers the whole chat, including its indexes, context boundary and event stream.
  const operation = {
    kind: "epoch-replace", reason: "legacy_import", fence, providerHandle,
    items: items.map((item) => ({ ...item, ownerFence: fence })),
  };
  worker.postMessage({
    id: randomUUID(), urgent: true,
    command: { type: "write", command: { target: address, operation, savedAt: items.at(-1)!.observedAt } },
  });
  const reply = await response(worker, "committed");
  if (!reply.commit?.cursor) throw new Error("Orca did not acknowledge the imported history.");
  return reply.commit.cursor;
}

async function writeFork(worker: Worker, file: string, fork: LinkedFork): Promise<void> {
  const forkedFrom = nativeFork(fork);
  if (!forkedFrom) return;
  const input = { kind: "fork-boundary", sessionId: fork.chatId, forkedFrom };
  worker.postMessage({
    id: randomUUID(), urgent: true,
    command: { type: "effects", effects: [{ kind: "store", mutation: { input, at: Date.now() } }] },
  });
  await response(worker, "effects");
  const saved = read(file, (db) => db.prepare(
    "SELECT json_extract(record_json,'$.forkedFrom') AS fork FROM agent_session_records WHERE session_id=?",
  ).get(fork.chatId));
  if (!saved?.fork || !isDeepStrictEqual(JSON.parse(String(saved.fork)), forkedFrom)) {
    throw new Error("Orca did not preserve the fork boundary. Nothing was installed.");
  }
}

/** Orca leaves a small marker in the JSON for a Zstandard-compressed tool result or patch.
 * Verify the actual bytes, including Unicode, rather than trusting the marker's digest. */
function readItem(payload: string, blob: unknown) {
  const stored = JSON.parse(payload);
  const output = stored.body.output ?? stored.body.patch;
  if (output?.stored) {
    const bytes = output.stored.jsonBytes;
    if (!(blob instanceof Uint8Array) || blob[0] !== 1 ||
        !Number.isSafeInteger(bytes) || bytes < 2 || bytes > 16 * 1024 * 1024) {
      throw new Error("Unrecognized stored Orca output.");
    }
    const full = zlib.zstdDecompressSync(blob.subarray(1), { maxOutputLength: bytes });
    if (full.length !== bytes) throw new Error("Incomplete stored Orca output.");
    output.head = JSON.parse(full.toString("utf8"));
    output.truncated = output.stored.truncated;
    delete output.stored;
  }
  return stored;
}

function storedItems(db: DatabaseSync, sessionId: string) {
  return db.prepare(`SELECT payload_json, output_blob FROM journal_items
    WHERE session_id=? AND hidden=0 ORDER BY ordinal`).iterate(sessionId);
}

function originalOutputs(file: string, jobs: HistoryJob[]) {
  const links = jobs.filter(({ link, thread }) => link.agent === "codex" && link.sourceFile &&
    link.history && !thread.hasRuns && thread.id.startsWith("import:")).map((job) => job.link);
  const wanted = new Map<string, number>();
  if (links.length) read(file, (db) => {
    for (const link of links) {
      for (const row of storedItems(db, link.history!.chatId)) {
        const { body } = JSON.parse(String(row.payload_json));
        const output = body.output ?? body.patch;
        if (output?.stored?.truncated ?? output?.truncated) wanted.set(output.digest, output.byteLength);
      }
    }
  });
  return recordedOutputs(links, wanted);
}

function matches(item: JournalItem, payload: string, blob: unknown): boolean {
  const stored = readItem(payload, blob);
  return stored.itemId === `orca:${item.identity.clientMessageId}` &&
    stored.observedAt === item.observedAt && isDeepStrictEqual(stored.turnScope, item.turnScope) &&
    isDeepStrictEqual(stored.body, JSON.parse(JSON.stringify(item.body)));
}

function verify(file: string, target: Target, items: JournalItem[]): void {
  read(file, (db) => {
    const rows = storedItems(db, target.sessionId);
    let index = 0;
    for (const row of rows) {
      const item = items[index++];
      if (!item || !matches(item, String(row.payload_json), row.output_blob)) {
        throw new Error(`The staged timeline differed at item ${index}. Nothing was installed.`);
      }
    }
    if (index !== items.length) throw new Error("The staged timeline was incomplete. Nothing was installed.");
  });
}

export type HistoryResult = { error?: string; count?: number; switches?: number };

const OUTPUT_DIR = "t3code2orca-outputs";
export const outputFile = (dir: string, digest: string): string => join(dir, OUTPUT_DIR, digest + ".txt");

function publishOutput(dir: string, stage: string, digest: string): void {
  const root = join(dir, OUTPUT_DIR);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error("Expected a private output folder.");
  const file = outputFile(dir, digest);
  if (!existsSync(file)) linkSync(join(stage, digest), file);
  const info = lstatSync(file);
  if (!info.isFile() || (info.mode & 0o077) ||
      createHash("sha256").update(readFileSync(file)).digest("hex") !== digest) {
    throw new Error("Cannot verify the full tool output. Kept the previous journal.");
  }
}

/** All successful replacements are published together. An exception before the final rename
 * leaves the stopped profile untouched. A copy of the previous generation stays next to it. */
export async function installHistory(
  dir: string,
  jobs: HistoryJob[],
  t3: Pick<T3Api, "transcript" | "assertUnchanged"> & { connection?: { baseDir: string | null } },
  signal: AbortSignal,
): Promise<Map<string, HistoryResult>> {
  const { writer } = requireNativeWriter();
  requireStopped(dir);
  const original = join(dir, DATABASE);
  const before = fileStamp(original);
  if (!before || !lstatSync(original).isFile()) throw new Error("Missing Orca session database.");
  const stage = mkdtempSync(join(dir, ".t3code2orca-"));
  const file = join(stage, DATABASE);
  const results = new Map<string, HistoryResult>();
  const outputs = new Set<string>();
  const changes: {
    link: ThreadLink; seen: string; title: string; cursor: { epoch: string; sequence: number };
    backfill?: HistoryBackfill; refresh?: Refresh; fork?: LinkedFork;
  }[] = [];
  let worker: Worker | undefined;
  try {
    copyFileSync(original, file, constants.COPYFILE_FICLONE);
    chmodSync(file, 0o600);
    const originals = originalOutputs(file, jobs);
    worker = new Worker(writer, {
      workerData: { filename: file, stateDirectory: stage, initialized: true },
    });
    await response(worker, "ready");
    for (const job of parentsFirst(jobs)) {
      const { link, thread, refreshPath, backfill } = job;
      signal.throwIfAborted();
      let target: Target;
      let items: JournalItem[];
      let refresh: Refresh | undefined;
      let fork: LinkedFork | undefined;
      const pending = new Set<string>();
      try {
        if (thread.busy || thread.id !== link.t3) throw new Error("Invalid or busy T3 Code thread.");
        if (link.agent === "antigravity" && (!t3.connection?.baseDir || link.kind !== "copy" ||
            !link.written || link.session !== thread.nativeId)) {
          throw new Error("Only a verified local Antigravity copy can receive native history.");
        }
        target = targetOf(file, link, backfill);
        const keep: KeepOutput = (digest, text) => {
          const temp = join(stage, digest);
          if (!existsSync(temp)) writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
          pending.add(digest);
          return outputFile(dir, digest);
        };
        const rows = await t3.transcript(thread.id);
        const anchor = parentAnchor(file, job, results);
        items = journalItems(thread, rows, keep, anchor.sourceMessage);
        // Without a historical turn boundary, agy interprets the next external prompt as a
        // rewind of the entire imported conversation. Do not invent a completion time.
        if (link.agent === "antigravity" && !items.some((i) => i.body.kind === "turn")) {
          throw new Error("No completed Antigravity turn boundary. Kept the provider's history.");
        }
        if (thread.id.startsWith("import:") && !thread.hasRuns && !thread.runs?.length) {
          const original = read(file, (db) => Array.from(storedItems(db, target.sessionId),
            (row) => readItem(String(row.payload_json), row.output_blob)));
          items = withImportedTools(thread.id, items, original, originals, keep);
        }
        if (thread.fork) {
          fork = { ...thread.fork, chatId: target.sessionId, workspaceId: target.workspaceId,
            ...anchor, ...forkBoundary(thread.id, items) };
        }
        if (refreshPath) {
          refresh = await stageRefresh(stage, thread, link, refreshPath, rows, t3.connection?.baseDir);
        }
      } catch (error) {
        results.set(thread.id, { error: errorMessage(error) });
        continue;
      }
      const cursor = await write(worker, target, items);
      if (fork) await writeFork(worker, file, fork);
      verify(file, target, items);
      for (const digest of pending) outputs.add(digest);
      changes.push({ link, seen: thread.updatedAt, title: thread.title, cursor, backfill, refresh, fork });
      const switches = items.filter(({ body }) => body.kind === "status" && body.harnessSwitch).length;
      results.set(thread.id, { count: items.length, switches });
    }
    worker.postMessage({ id: randomUUID(), urgent: true, command: { type: "close" } });
    await response(worker, "done");
    if (!changes.length) return results;
    const valid = read(file, (db) => db.prepare("PRAGMA quick_check(1)").get()?.["quick_check"] === "ok");
    if (!valid || (existsSync(file + "-wal") && lstatSync(file + "-wal").size)) {
      throw new Error("The staged Orca database failed its integrity check.");
    }
    signal.throwIfAborted();
    await t3.assertUnchanged(changes.map(({ link, seen }) => ({ id: link.t3, updatedAt: seen })));
    signal.throwIfAborted();
    requireStopped(dir);
    if (before !== fileStamp(original)) throw new Error("Orca changed during the import. Retry it.");
    const backup = join(dir, "t3code2orca-backup");
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    if (!lstatSync(backup).isDirectory()) throw new Error("Invalid Orca backup folder.");
    const old = join(stage, "previous.db");
    copyFileSync(original, old, constants.COPYFILE_FICLONE);
    chmodSync(old, 0o600);
    moveSync(old, join(backup, DATABASE));
    for (const digest of outputs) publishOutput(dir, stage, digest);
    const undo: (() => void)[] = [];
    try {
      signal.throwIfAborted();
      requireStopped(dir);
      for (const { link, refresh } of changes) {
        if (refresh) refresh.publish(backup, undo);
        else if (link.agent === "antigravity") undo.push(rotateCopiedLogs(link, t3.connection!.baseDir!));
      }
      signal.throwIfAborted();
      requireStopped(dir);
      if (before !== fileStamp(original)) throw new Error("Orca changed during the import. Retry it.");
      moveSync(file, original);
    } catch (error) {
      const errors: unknown[] = [];
      for (const restore of undo.reverse()) {
        try { restore(); } catch (failure) { errors.push(failure); }
      }
      if (errors.length) throw new AggregateError([error, ...errors],
        "A provider changed during rollback. Check t3code2orca-backup and the imported transcripts.");
      throw error;
    }
    for (const { link, seen, title, cursor, backfill, refresh, fork } of changes) {
      if (link.history) Object.assign(link.history, { seen, cursor });
      else if (backfill) link.history = { chatId: backfill.chatId, source: backfill.source, seen, cursor };
      if (link.title === null) link.title = title;
      if (fork) link.fork = fork;
      if (refresh) Object.assign(link, { written: refresh.written, t3Seen: refresh.t3Seen, orcaSeen: "" });
    }
    return results;
  } finally {
    await worker?.terminate();
    rmSync(stage, { force: true, recursive: true });
  }
}
