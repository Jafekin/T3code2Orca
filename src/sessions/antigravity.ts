// T3 Code runs Antigravity in a private home, so Orca cannot see those conversations. They are
// saved in the same layout as the `agy` CLI's own (conversations/<id>.db, brain/<id>/ and a row in
// conversation_summaries.db), so a copy in the CLI's home is a full conversation that `agy`, and
// Orca through it, resumes. Only the conversation is copied, never the sign-in beside it.

import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type { Message } from "../model.ts";
import { fileStamp, moveSync } from "../util/files.ts";
import { sleep } from "../util/misc.ts";
import { antigravityHome, realPath, relativeInside } from "../util/paths.ts";

const COPY_ATTEMPTS = 3;
const SUMMARIES = "conversation_summaries";

const isConversationId = (id: string): boolean => /^[A-Za-z0-9_-]{1,128}$/.test(id);
const databaseOf = (home: string, id: string): string =>
  join(home, "conversations", `${id}.db`);

/**
 * Changes whenever the conversation is written, also while its newest rows are in the log file. An
 * empty log counts as none: SQLite leaves one behind when a program only reads the conversation.
 */
export function conversationStamp(home: string, id: string): string | null {
  const database = databaseOf(home, id);
  const stamp = fileStamp(database);
  const log = fileStamp(`${database}-wal`);
  return stamp && `${stamp}|${log === null || log.startsWith("0:") ? "-" : log}`;
}

/** The private Antigravity home of this T3 Code installation that holds a conversation. */
export function findInT3(baseDir: string, id: string): string | null {
  if (!isConversationId(id)) return null;
  const accounts = join(baseDir, "userdata", "providers", "antigravity");
  let names: string[];
  try {
    names = readdirSync(accounts);
  } catch {
    return null;
  }
  const homes = names.map((name) => join(accounts, name, "antigravity-acp"));
  return homes.find((home) => existsSync(databaseOf(home, id))) ?? null;
}

/**
 * Copies one conversation into the `agy` CLI's home and returns the stamps of the original and of
 * the copy. An existing conversation is replaced only when it still is the copy `replace` names.
 */
export async function copyConversation(input: {
  from: string;
  id: string;
  title: string;
  cwd: string;
  replace?: string | undefined;
  to?: string;
}): Promise<{ original: string; copy: string }> {
  const { from, id } = input;
  const to = input.to ?? antigravityHome();
  const existing = conversationStamp(to, id);
  if (existing !== null && existing !== input.replace) {
    throw new Error("Antigravity already has this conversation, and it has changed since.");
  }
  const staging = join(to, `.t3code2orca-${randomUUID().slice(0, 8)}`);
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    const original = await stageStable(from, id, staging);
    const staged = join(staging, `${id}.db`);
    settleDatabase(staged);
    sanitizeStagedBrain(join(staging, "brain"), { [id]: input.title });
    if (conversationStamp(to, id) !== existing) {
      throw new Error("Antigravity changed while staging the copy. Kept its conversation.");
    }
    mkdirSync(join(to, "conversations"), { recursive: true, mode: 0o700 });
    mkdirSync(join(to, "brain"), { recursive: true, mode: 0o700 });
    for (const name of readdirSync(join(staging, "brain"))) {
      const target = join(to, "brain", name);
      // A child conversation can belong to another copy already; only this one's own is replaced.
      if (name !== id && existsSync(target)) continue;
      rmSync(target, { recursive: true, force: true });
      moveSync(join(staging, "brain", name), target);
    }
    // The database goes last: with it in place the conversation counts as there.
    const target = databaseOf(to, id);
    for (const suffix of ["-wal", "-shm"]) rmSync(target + suffix, { force: true });
    moveSync(staged, target);
    copySummary(input, to);
    return { original, copy: conversationStamp(to, id)! };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Removes a copy this tool made, as long as it still is just that: `written` is its stamp then.
 * False when it is gone or someone has used it since, and then it stays.
 */
export function removeCopy(id: string, written: string, home = antigravityHome()): boolean {
  if (!isConversationId(id) || conversationStamp(home, id) !== written) return false;
  // The database goes first: without it the conversation no longer counts as there.
  const database = databaseOf(home, id);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(database + suffix, { force: true });
  rmSync(join(home, "brain", id), { recursive: true, force: true });
  const file = join(home, `${SUMMARIES}.db`);
  if (!existsSync(file)) return true;
  const summaries = new DatabaseSync(file);
  try {
    summaries.exec("PRAGMA busy_timeout = 5000");
    const exists = summaries.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(SUMMARIES);
    if (exists) summaries.prepare(`DELETE FROM ${SUMMARIES} WHERE conversation_id = ?`).run(id);
  } finally {
    summaries.close();
  }
  return true;
}

/**
 * Why Orca will not open Antigravity conversations as chats, or null. Its Antigravity chats need agy
 * signed in with Google, and it reads agy's settings to tell: a file it cannot parse, or one that
 * names a model provider, means an API key to it, and it refuses with "hostUnsupported".
 */
export function antigravityChatBlocker(home = antigravityHome()): string | null {
  const file = join(home, "settings.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const why = "Orca opens Antigravity chats only while agy signs in with Google, but";
  let settings: unknown;
  try {
    settings = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return `${why} ${file} is not valid JSON (fix it, then run again)`;
  }
  const provider =
    typeof settings === "object" && settings !== null && "modelProvider" in settings
      ? settings.modelProvider
      : undefined;
  return provider ? `${why} ${file} sets "modelProvider" (remove it, then run again)` : null;
}

export interface AntigravityPreflight {
  home: string;
  installed: boolean;
  hasOAuthToken: boolean;
  settingsBlocker: string | null;
  untrustedWorkspaces: string[];
  warnings: string[];
}

export interface AntigravityPreflightOptions {
  home?: string;
  agents?: readonly string[];
  workspaces?: readonly string[];
  /** Test/override hook returning the path to a runnable `agy` / `antigravity` CLI binary, or null. */
  findCli?: () => string | null;
  /** Optional environment (e.g. `PATH`) used to probe for `agy` / `antigravity`. */
  env?: NodeJS.ProcessEnv;
  /** Optional extra directories to search for `agy` / `antigravity` executables. */
  extraDirs?: readonly string[];
}

function findAntigravityCli(
  env: NodeJS.ProcessEnv = process.env,
  extraDirs: readonly string[] = [],
): string | null {
  const windows = process.platform === "win32";
  const names = windows
    ? ["agy.exe", "agy.cmd", "antigravity.exe", "antigravity.cmd"]
    : ["agy", "antigravity"];
  const rawPath = env["PATH"] ?? env["Path"] ?? "";
  for (const dir of [...rawPath.split(delimiter), ...extraDirs]) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not runnable here.
      }
    }
  }
  return null;
}

/**
 * Inspects the local Antigravity CLI environment: whether `agy` is genuinely installed
 * (either reported by Orca or present as a runnable `agy`/`antigravity` executable — never
 * inferred from the mere presence of `~/.gemini/antigravity-cli`), whether an OAuth token
 * file is present, whether `settings.json` has blockers, and whether target workspaces are
 * listed in `trustedWorkspaces`.
 */
export function antigravityPreflight(options: AntigravityPreflightOptions = {}): AntigravityPreflight {
  const home = options.home ?? antigravityHome({ env: options.env });
  let installed: boolean;
  if (options.findCli) {
    installed = Boolean(options.agents?.includes("antigravity")) || options.findCli() !== null;
  } else if (options.agents !== undefined) {
    installed = options.agents.includes("antigravity") ||
      ((options.env !== undefined || options.extraDirs !== undefined) &&
        findAntigravityCli(options.env, options.extraDirs) !== null);
  } else {
    installed = findAntigravityCli(options.env, options.extraDirs) !== null;
  }
  const tokenPath = join(home, "antigravity-oauth-token");
  let hasOAuthToken = false;
  try {
    const stat = lstatSync(tokenPath);
    hasOAuthToken = stat.isFile() && stat.size > 0;
  } catch {
    hasOAuthToken = false;
  }
  const settingsBlocker = antigravityChatBlocker(home);
  const settingsPath = join(home, "settings.json");
  let trusted: string[] = [];
  if (settingsBlocker === null && existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "")) as {
        trustedWorkspaces?: unknown;
      };
      if (Array.isArray(parsed?.trustedWorkspaces)) {
        trusted = parsed.trustedWorkspaces
          .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
          .map((entry) => realPath(entry));
      }
    } catch {
      // Malformed settings.json is already surfaced by `settingsBlocker`.
    }
  }
  const uniqueWorkspaces = [...new Set((options.workspaces ?? []).filter(Boolean))];
  const untrustedWorkspaces = uniqueWorkspaces.filter((workspace) => {
    const target = realPath(workspace);
    return !trusted.some((root) => relativeInside(root, target) !== null);
  });

  const warnings: string[] = [];
  if (!installed) {
    warnings.push(
      "Antigravity CLI (agy) is not installed; Antigravity threads will fall back to portable text copies via textAgent (Claude/Codex) when available, or install `agy` to open Antigravity chats natively.",
    );
  } else {
    if (settingsBlocker) warnings.push(settingsBlocker);
    if (!hasOAuthToken) {
      warnings.push(
        `Antigravity OAuth token not found at ${tokenPath}; opening Antigravity chats may fail until you sign in with \`agy\`.`,
      );
    }
    if (untrustedWorkspaces.length > 0) {
      warnings.push(
        `Antigravity trustedWorkspaces in ${settingsPath} does not cover: ${untrustedWorkspaces.join(", ")}.`,
      );
    }
  }

  return {
    home,
    installed,
    hasOAuthToken,
    settingsBlocker,
    untrustedWorkspaces,
    warnings,
  };
}

/** Copies the files until none changed underneath the copy, and returns the stamp they had. */
async function stageStable(from: string, id: string, staging: string): Promise<string> {
  const source = databaseOf(from, id);
  for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(1_000);
    const before = conversationStamp(from, id);
    if (before === null) throw new Error("The conversation is no longer in T3 Code.");
    rmSync(join(staging, "brain"), { recursive: true, force: true });
    mkdirSync(join(staging, "brain"));
    for (const suffix of ["", "-wal"]) {
      const target = join(staging, `${id}.db${suffix}`);
      rmSync(target, { force: true });
      if (existsSync(source + suffix)) {
        copyFileSync(source + suffix, target);
        if (process.platform !== "win32") chmodSync(target, 0o600);
      }
    }
    for (const conversation of [id, ...childrenOf(from, id)]) {
      const brain = join(from, "brain", conversation);
      if (!existsSync(brain)) continue;
      cpSync(brain, join(staging, "brain", conversation), {
        recursive: true,
        preserveTimestamps: true,
        filter: copiable,
      });
    }
    if (conversationStamp(from, id) === before) return before;
  }
  throw new Error("The conversation keeps changing. Try again when its turn has ended.");
}

/**
 * Folders and plain files only. A link can point anywhere, and a pipe or socket a command left in
 * the agent's scratch folder cannot be copied: Node 26 even stops on one with an internal error.
 */
function copiable(path: string): boolean {
  const entry = lstatSync(path);
  return entry.isDirectory() || entry.isFile();
}

/** Conversations its subagents ran in, which its own transcript refers to. */
function childrenOf(home: string, id: string): string[] {
  try {
    return readdirSync(join(home, "brain", id, ".system_generated", "subagents"))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((child) => child !== id && isConversationId(child));
  } catch {
    return [];
  }
}

/** Folds the copied log into the copied database, and refuses a copy SQLite finds damaged. */
function settleDatabase(path: string): void {
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const { quick_check: result } = database.prepare("PRAGMA quick_check(1)").get() as {
      quick_check: string;
    };
    if (result !== "ok") throw new Error(`The copied conversation is damaged: ${result}`);
  } finally {
    database.close();
  }
}

type Row = Record<string, string | number | null | Uint8Array>;

/** The row that gives the conversation its title and folder in lists. */
function copySummary(
  input: { from: string; id: string; title: string; cwd: string },
  to: string,
): void {
  const source = new DatabaseSync(join(input.from, `${SUMMARIES}.db`), { readOnly: true });
  let schema: string;
  let row: Row | undefined;
  try {
    schema = (
      source.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(SUMMARIES) as {
        sql: string;
      }
    ).sql;
    row = source
      .prepare(`SELECT * FROM ${SUMMARIES} WHERE conversation_id = ?`)
      .get(input.id) as Row | undefined;
  } finally {
    source.close();
  }
  const now = new Date().toISOString();
  const summary: Row = {
    last_modified_time: now,
    last_user_input_time: now,
    ...row,
    workspace_uris: JSON.stringify([pathToFileURL(input.cwd).href]),
    conversation_id: input.id,
    title: input.title,
    app_data_dir: "antigravity-cli",
  };
  const target = new DatabaseSync(join(to, `${SUMMARIES}.db`));
  try {
    target.exec("PRAGMA busy_timeout = 5000");
    const exists = target.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(SUMMARIES);
    if (!exists) target.exec(schema);
    // The two homes can be at different versions of the table.
    const known = new Set(
      (target.prepare(`PRAGMA table_info(${SUMMARIES})`).all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    const columns = Object.keys(summary).filter((name) => known.has(name));
    const names = columns.map((name) => `"${name}"`).join(", ");
    const slots = columns.map(() => "?").join(", ");
    target
      .prepare(`INSERT OR REPLACE INTO ${SUMMARIES} (${names}) VALUES (${slots})`)
      .run(...columns.map((name) => summary[name] ?? null));
  } finally {
    target.close();
  }
}

interface TranscriptRecord {
  source?: string;
  type?: string;
  content?: string;
  created_at?: string;
}

const T3_INSTRUCTIONS_TAG = /<t3_code_instructions(?:\s[^>]*)?>[\s\S]*?<\/t3_code_instructions>/gi;
const T3_RUNTIME_INFO_TAG = /<runtime_info(?:\s[^>]*)?>[\s\S]*?<\/runtime_info>/gi;
const T3_FEEDBACK_TAG = /<t3_feedback(?:\s[^>]*)?>[\s\S]*?<\/t3_feedback>/gi;
const T3_LOWERCASE_USER_REQUEST = /<\/?user_request(?:\s|>)/;
const T3_OTHER_WRAPPERS =
  /<t3_code_instructions(?:\s|>)|<runtime_info(?:\s|>)|<t3_feedback(?:\s|>)|\[T3 Code:/i;
const TRUNCATION_MARKER = /<truncated\s+\d+\s+bytes>/i;

/** Whether a `USER_INPUT` content string contains unstripped T3 Code wrapper markup. */
export function hasT3Pollution(text: string): boolean {
  return T3_OTHER_WRAPPERS.test(text) || T3_LOWERCASE_USER_REQUEST.test(text);
}

function hasUnclosedTag(text: string, tag: string): boolean {
  const openRe = new RegExp(`<${tag}(?:\\s[^>]*)?>`, "gi");
  const closeRe = new RegExp(`</${tag}>`, "gi");
  let lastOpen = -1;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(text)) !== null) lastOpen = match.index;
  if (lastOpen < 0) return false;
  let lastClose = -1;
  while ((match = closeRe.exec(text)) !== null) lastClose = match.index;
  return lastClose < lastOpen;
}

function needsFullRecovery(content: string): boolean {
  if (!hasT3Pollution(content)) return false;
  return (
    TRUNCATION_MARKER.test(content) ||
    hasUnclosedTag(content, "t3_code_instructions") ||
    hasUnclosedTag(content, "user_request") ||
    hasUnclosedTag(content, "runtime_info") ||
    hasUnclosedTag(content, "t3_feedback")
  );
}

function cleanPromptBody(raw: string): { text: string; hadUnclosedInstructions: boolean } {
  let text = raw.replace(T3_INSTRUCTIONS_TAG, "");
  const unclosedIdx = text.search(/<t3_code_instructions(?:\s[^>]*)?>/i);
  const hadUnclosedInstructions = unclosedIdx >= 0;
  if (unclosedIdx >= 0) {
    const before = text.slice(0, unclosedIdx);
    const tail = text.slice(unclosedIdx);
    let recovered = "";
    const userReqOpen = tail.search(/<user_request(?:\s[^>]*)?>/i);
    if (userReqOpen >= 0) {
      recovered = tail.slice(userReqOpen);
    } else {
      const userMsgMatch = /(?:^|\n)User message:\s*\n/i.exec(tail);
      if (userMsgMatch) {
        recovered = tail.slice(userMsgMatch.index + userMsgMatch[0].length);
      } else {
        const closeUserReq = tail.search(/<\/user_request>/i);
        if (closeUserReq >= 0) {
          const prefixBeforeClose = tail.slice(0, closeUserReq);
          const truncMatch = /<truncated\s+\d+\s+bytes>/gi;
          let lastTruncEnd = -1;
          let m: RegExpExecArray | null;
          while ((m = truncMatch.exec(prefixBeforeClose)) !== null) {
            lastTruncEnd = m.index + m[0].length;
          }
          if (lastTruncEnd >= 0) {
            const candidate = prefixBeforeClose.slice(lastTruncEnd).trim();
            if (candidate && !/<t3_code_instructions(?:\s|>)/i.test(candidate)) {
              recovered = candidate;
            }
          }
        }
      }
    }
    text = [before.trim(), recovered.trim()].filter(Boolean).join("\n");
  }
  text = text.replace(T3_RUNTIME_INFO_TAG, "");
  text = text.replace(/<runtime_info(?:\s[^>]*)?>[\s\S]*$/i, "");
  text = text.replace(T3_FEEDBACK_TAG, "");
  text = text.replace(/<t3_feedback(?:\s[^>]*)?>[\s\S]*$/i, "");
  text = text.replace(/\[T3 Code:[^\]]*(?:\]|$)/gi, "");
  text = text.replace(/<ADDITIONAL_METADATA(?:\s[^>]*)?>[\s\S]*$/i, "");
  text = text.replace(/<user_request(?:\s[^>]*)?>([\s\S]*?)<\/user_request>/gi, (_m, body: string) =>
    body.trim(),
  );
  text = text.replace(/<\/?user_request(?:\s[^>]*)?>/gi, "");
  return { text: text.trim(), hadUnclosedInstructions };
}

/** Removes T3 Code wrapper blocks (`<t3_code_instructions>`, `<user_request>`, `<runtime_info>`, `<t3_feedback>`, `[T3 Code: ...]`). */
export function stripT3Instructions(text: string): string {
  if (!hasT3Pollution(text)) return text.trim();
  return cleanPromptBody(text).text;
}

export interface SanitizeTranscriptOptions {
  /** Full untruncated `USER_INPUT` contents from sibling `transcript_full.jsonl` (by USER_INPUT ordinal). */
  fullUserInputs?: readonly string[];
  /** Starting USER_INPUT ordinal when sanitizing chunked compact transcripts. */
  startUserInputIndex?: number;
  /** Clean thread title to use if a truncated `<t3_code_instructions>` completely lost the user prompt. */
  fallbackTitle?: string;
}

/**
 * Cleans T3 Code wrapper markup out of an Antigravity `USER_INPUT` content field:
 * - Strips `<t3_code_instructions>` (complete or truncated), `<runtime_info>`, `<t3_feedback>`,
 *   and `[T3 Code: ...]` notices.
 * - Unwraps `<user_request>` / `<USER_REQUEST>` (keeping the outer `<USER_REQUEST>` envelope
 *   only when `<ADDITIONAL_METADATA>` follows, so Orca's title scanner reads only the clean prompt).
 * - Falls back to `fallbackTitle` when a truncated instruction block leaves no user text, never
 *   leaving raw `<t3_code_instructions>` behind.
 */
export function sanitizeUserInputContent(
  content: string,
  options: { fallbackTitle?: string } = {},
): string {
  if (!hasT3Pollution(content)) return content;
  const opener = "<USER_REQUEST>";
  const closer = "</USER_REQUEST>";
  const start = content.indexOf(opener);
  const end = content.lastIndexOf(closer);
  const fallback = options.fallbackTitle?.trim() || "";
  if (start >= 0 && end >= start + opener.length) {
    const before = content.slice(0, start);
    const inner = content.slice(start + opener.length, end);
    const after = content.slice(end + closer.length);
    const hasMetadata = /<ADDITIONAL_METADATA(?:\s|>)/i.test(after);
    const cleanedBefore = cleanPromptBody(before).text;
    const { text: cleanedInner, hadUnclosedInstructions } = cleanPromptBody(inner);
    const body = cleanedInner || fallback || (hadUnclosedInstructions ? "" : inner.trim());
    if (hasMetadata) {
      if (!body && !hadUnclosedInstructions) return content;
      const prefix = cleanedBefore ? `${cleanedBefore}\n` : "";
      return `${prefix}${opener}\n${body}\n${closer}${after}`;
    }
    const combined = [cleanedBefore, body].filter(Boolean).join("\n");
    return combined || (hadUnclosedInstructions ? "" : content);
  }
  const { text: cleaned, hadUnclosedInstructions } = cleanPromptBody(content);
  return cleaned || fallback || (hadUnclosedInstructions ? "" : content);
}

/** Extracts `USER_INPUT` content strings in order from `transcript_full.jsonl` (or its chunks). */
export function readFullUserInputs(logsDir: string): string[] {
  const fullFile = join(logsDir, "transcript_full.jsonl");
  let files: string[];
  if (existsSync(fullFile) && lstatSync(fullFile).isFile()) {
    files = [fullFile];
  } else {
    const chunksDir = join(logsDir, "chunks", "transcript_full");
    files = existsSync(chunksDir) && lstatSync(chunksDir).isDirectory() ? chunkFiles(chunksDir) : [];
  }
  const inputs: string[] = [];
  for (const path of files) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.includes("USER_INPUT")) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && parsed["type"] === "USER_INPUT" &&
            typeof parsed["content"] === "string") {
          inputs.push(parsed["content"]);
        }
      } catch {
        // Ignore partial trailing lines.
      }
    }
  }
  return inputs;
}

/**
 * Deterministically strips T3 Code wrapper markup from `USER_INPUT` lines in an Antigravity
 * `transcript*.jsonl` file. When a compact `USER_INPUT` line is truncated inside T3 wrappers,
 * recovers the full entry from `options.fullUserInputs` before sanitizing, or falls back to
 * structured extraction / `options.fallbackTitle`. Non-matching lines stay untouched byte-for-byte.
 */
export function sanitizeTranscriptText(
  raw: string,
  options: SanitizeTranscriptOptions = {},
): string {
  if (!hasT3Pollution(raw)) return raw;
  const lines = raw.split("\n");
  let changed = false;
  let userInputIndex = options.startUserInputIndex ?? 0;
  const cleaned = lines.map((line) => {
    if (!line.includes("USER_INPUT")) return line;
    let record: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return line;
      record = parsed as Record<string, unknown>;
    } catch {
      return line;
    }
    if (record["type"] !== "USER_INPUT" || typeof record["content"] !== "string") return line;
    const currentIndex = userInputIndex++;
    const content = record["content"];
    if (!hasT3Pollution(content)) return line;
    let next: string;
    if (needsFullRecovery(content) && options.fullUserInputs && currentIndex < options.fullUserInputs.length) {
      const fullContent = options.fullUserInputs[currentIndex]!;
      next = sanitizeUserInputContent(fullContent, { fallbackTitle: options.fallbackTitle });
    } else {
      next = sanitizeUserInputContent(content, { fallbackTitle: options.fallbackTitle });
    }
    if (next === content) return line;
    changed = true;
    return JSON.stringify({ ...record, content: next });
  });
  return changed ? cleaned.join("\n") : raw;
}

/** Counts `USER_INPUT` JSONL records in raw transcript text. */
export function countUserInputs(raw: string): number {
  let count = 0;
  for (const line of raw.split("\n")) {
    if (!line.includes("USER_INPUT")) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && parsed["type"] === "USER_INPUT" &&
          typeof parsed["content"] === "string") {
        count++;
      }
    } catch {
      // Ignore malformed lines.
    }
  }
  return count;
}

/**
 * Checks whether an existing copied Antigravity conversation's active logs still contain
 * unstripped T3 wrapper pollution in any `USER_INPUT` record.
 */
export function hasPollutedTranscript(home: string, id: string): boolean {
  if (!isConversationId(id)) return false;
  const logs = join(home, "brain", id, ".system_generated", "logs");
  if (!existsSync(logs) || !lstatSync(logs).isDirectory()) return false;
  const files: string[] = [];
  for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
    const file = join(logs, name);
    if (existsSync(file) && lstatSync(file).isFile()) files.push(file);
  }
  const chunks = join(logs, "chunks");
  if (existsSync(chunks) && lstatSync(chunks).isDirectory()) {
    for (const part of ["transcript", "transcript_full"]) {
      const partDir = join(chunks, part);
      if (existsSync(partDir) && lstatSync(partDir).isDirectory()) {
        files.push(...chunkFiles(partDir));
      }
    }
  }
  for (const file of files) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!hasT3Pollution(raw)) continue;
    for (const line of raw.split("\n")) {
      if (!line.includes("USER_INPUT")) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && parsed["type"] === "USER_INPUT" &&
            typeof parsed["content"] === "string" && hasT3Pollution(parsed["content"])) {
          return true;
        }
      } catch {
        // Ignore partial trailing lines.
      }
    }
  }
  return false;
}

function sanitizeTranscriptFile(path: string, options: SanitizeTranscriptOptions = {}): number {
  if (!existsSync(path) || !lstatSync(path).isFile()) return 0;
  const raw = readFileSync(path, "utf8");
  const count = countUserInputs(raw);
  const cleaned = sanitizeTranscriptText(raw, options);
  if (cleaned === raw) return count;
  writeFileSync(path, cleaned, "utf8");
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return count;
}

/** Cleans copied transcripts inside staging only; never modifies the T3 Code source folder. */
function sanitizeStagedBrain(brainDir: string, titles: Record<string, string> = {}): void {
  if (!existsSync(brainDir)) return;
  for (const conversation of readdirSync(brainDir)) {
    const logs = join(brainDir, conversation, ".system_generated", "logs");
    if (!existsSync(logs) || !lstatSync(logs).isDirectory()) continue;
    const fallbackTitle = titles[conversation];
    // Read full untruncated USER_INPUTs BEFORE sanitizing so compact logs can recover from them.
    const fullUserInputs = readFullUserInputs(logs);
    sanitizeTranscriptFile(join(logs, "transcript.jsonl"), { fullUserInputs, fallbackTitle });
    sanitizeTranscriptFile(join(logs, "transcript_full.jsonl"), { fallbackTitle });
    const chunks = join(logs, "chunks");
    if (!existsSync(chunks) || !lstatSync(chunks).isDirectory()) continue;
    const compactChunks = join(chunks, "transcript");
    if (existsSync(compactChunks) && lstatSync(compactChunks).isDirectory()) {
      let index = 0;
      for (const file of chunkFiles(compactChunks)) {
        index += sanitizeTranscriptFile(file, {
          fullUserInputs,
          startUserInputIndex: index,
          fallbackTitle,
        });
      }
    }
    const fullChunks = join(chunks, "transcript_full");
    if (existsSync(fullChunks) && lstatSync(fullChunks).isDirectory()) {
      for (const file of chunkFiles(fullChunks)) {
        sanitizeTranscriptFile(file, { fallbackTitle });
      }
    }
  }
}

function chunkFiles(folder: string): string[] {
  return readdirSync(folder)
    .filter((name) => name.endsWith(".jsonl"))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => join(folder, name));
}

/** The words of a conversation, from the transcript `agy` keeps beside its database. */
export function readTranscript(file: string): Message[] {
  const folder = dirname(file);
  // A long conversation is split into numbered files under `logs/chunks/<kind>/`.
  let files: string[];
  if (basename(dirname(folder)) === "chunks") {
    files = chunkFiles(folder);
  } else if (existsSync(file)) {
    files = [file];
  } else {
    const stem = basename(file, ".jsonl");
    const fallback = join(folder, "chunks", stem);
    files = existsSync(fallback) && lstatSync(fallback).isDirectory() ? chunkFiles(fallback) : [file];
  }
  return files
    .flatMap((path) => readFileSync(path, "utf8").split("\n"))
    .flatMap((line): Message[] => {
      let record: TranscriptRecord;
      try {
        record = JSON.parse(line) as TranscriptRecord;
      } catch {
        return []; // An empty line, or the last one while it is being written.
      }
      const at = new Date(Date.parse(record.created_at ?? "") || 0).toISOString();
      const content = record.content ?? "";
      if (record.type === "USER_INPUT") {
        const text = userRequest(content);
        return text === "" ? [] : [{ role: "user", text, at }];
      }
      const reply = record.type === "PLANNER_RESPONSE" && content.trim() !== "";
      return reply ? [{ role: "assistant", text: content.trim(), at }] : [];
    });
}

/** What the person typed. `agy` saves it between tags, followed by context it added itself. */
export function userRequest(content: string, fallbackTitle?: string): string {
  const opener = "<USER_REQUEST>";
  const start = content.indexOf(opener);
  const end = content.lastIndexOf("</USER_REQUEST>");
  const raw = (
    start < 0
      ? content
      : end >= start + opener.length
        ? content.slice(start + opener.length, end)
        : content.slice(start + opener.length)
  ).trim();
  if (!hasT3Pollution(raw)) return raw;
  const { text: cleaned, hadUnclosedInstructions } = cleanPromptBody(raw);
  const fallback = fallbackTitle?.trim() || "";
  return cleaned || fallback || (hadUnclosedInstructions ? "" : raw);
}
