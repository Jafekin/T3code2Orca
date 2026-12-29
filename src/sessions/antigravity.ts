// T3 Code runs Antigravity in a private home, so Orca cannot see those conversations. They are
// saved in the same layout as the `agy` CLI's own (conversations/<id>.db, brain/<id>/ and a row in
// conversation_summaries.db), so a copy in the CLI's home is a full conversation that `agy`, and
// Orca through it, resumes. Only the conversation is copied, never the sign-in beside it.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type { Message } from "../model.ts";
import { fileStamp } from "../util/files.ts";
import { sleep } from "../util/misc.ts";
import { antigravityHome } from "../util/paths.ts";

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
      renameSync(join(staging, "brain", name), target);
    }
    // The database goes last: with it in place the conversation counts as there.
    const target = databaseOf(to, id);
    for (const suffix of ["-wal", "-shm"]) rmSync(target + suffix, { force: true });
    renameSync(staged, target);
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
    workspace_uris: JSON.stringify([pathToFileURL(input.cwd).href]),
    ...row,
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

/** The words of a conversation, from the transcript `agy` keeps beside its database. */
export function readTranscript(file: string): Message[] {
  const folder = dirname(file);
  // A long conversation is split into numbered files.
  const files =
    basename(dirname(folder)) === "chunks"
      ? readdirSync(folder)
          .filter((name) => name.endsWith(".jsonl"))
          .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
          .map((name) => join(folder, name))
      : [file];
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
function userRequest(content: string): string {
  const opener = "<USER_REQUEST>";
  const start = content.indexOf(opener);
  const end = content.lastIndexOf("</USER_REQUEST>");
  return (start < 0 || end < start ? content : content.slice(start + opener.length, end)).trim();
}
