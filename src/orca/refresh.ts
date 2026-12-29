// Existing native chats have two pieces of mutable state: the CLI's resumable session and
// Orca's journal. Stage both before changing either. Keep the previous files for rollback.
import {
  existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { isPortableAgent, t3DriverOf } from "../agents.ts";
import type { T3Thread, ThreadLink } from "../model.ts";
import { conversationStamp, copyConversation, findInT3 } from "../sessions/antigravity.ts";
import { ARCHIVE, hasNewLogs, rotateCopiedLogs } from "../sessions/antigravity-log.ts";
import { relocationContent } from "../sessions/relocate.ts";
import { messagesStamp, writeTextSession } from "../sessions/text.ts";
import { portableMessages, type TranscriptItem } from "../t3/history.ts";
import { fileStamp } from "../util/files.ts";
import { antigravityHome, claudeHome, codexHome, relativeInside } from "../util/paths.ts";

export interface Refresh {
  written: string;
  t3Seen: string;
  publish: (backup: string, undo: (() => void)[]) => void;
}

const changed = () => new Error("The provider session changed. Kept the previous native history.");

type Move = { staged: string; target: string; replace: boolean };

/** Move only known, owned files. Never remove a directory of new user content. A failed
 * rename (e.g. a CLI home on another volume) restores everything moved so far. */
function publish(moves: Move[], backup: string, undo: (() => void)[]): void {
  const saved = mkdtempSync(join(backup, "session-"));
  for (const [i, { staged, target, replace }] of moves.entries()) {
    const previous = join(saved, i + "-" + basename(target));
    if (replace) {
      renameSync(target, previous);
      undo.push(() => {
        if (existsSync(target)) throw changed();
        renameSync(previous, target);
      });
    } else if (existsSync(target)) throw changed();
    renameSync(staged, target);
    // Preserve the rejected version too, in case another CLI started writing to it.
    undo.push(() => renameSync(target, previous + ".rejected"));
  }
}

/** Add new media and subagents without discarding any local assets. The only existing
 * brain directory we replace is the previous, separated transcript archive. */
function collectAssets(staged: string, target: string, archive: string, moves: Move[]): void {
  if (!existsSync(target)) {
    moves.push({ staged, target, replace: false });
    return;
  }
  if (lstatSync(target).isSymbolicLink()) throw changed();
  if (target === archive) {
    if (!lstatSync(target).isDirectory()) throw changed();
    moves.push({ staged, target, replace: true });
  } else if (lstatSync(staged).isDirectory()) {
    if (!lstatSync(target).isDirectory()) throw changed();
    for (const name of readdirSync(staged)) {
      collectAssets(join(staged, name), join(target, name), archive, moves);
    }
  }
}

export async function stageRefresh(
  stage: string, thread: T3Thread, link: ThreadLink, cwd: string, rows: TranscriptItem[],
  baseDir?: string | null,
): Promise<Refresh> {
  if (!link.history || !link.written || link.from !== "t3") throw changed();
  const root = mkdtempSync(join(stage, "refresh-"));
  const { agent, session: id, written, file, sourceFile } = link;
  const { title, nativeId } = thread;
  if (link.kind === "copy") {
    const from = baseDir && findInT3(baseDir, id);
    if (!from || agent !== "antigravity" || id !== nativeId) throw changed();
    const home = realpathSync(antigravityHome());
    const target = join(home, "conversations", id + ".db");
    const check = () => {
      if (conversationStamp(home, id) !== written || realpathSync(target) !== target ||
          !lstatSync(target).isFile() || hasNewLogs(home, id) ||
          ["-wal", "-shm", "-journal"].some((s) => existsSync(target + s) && lstatSync(target + s).size)) {
        throw changed();
      }
    };
    check();
    const made = await copyConversation({ from, to: root, id, title, cwd });
    // Separate the new logs in staging, so even a failed refresh cannot expose a second
    // copy of the transcript to a live Orca.
    rotateCopiedLogs({ ...link, written: made.copy, t3Seen: made.original }, baseDir!, root);
    return {
      written: made.copy, t3Seen: made.original,
      publish(backup, undo) {
        check();
        if (conversationStamp(from, id) !== made.original) throw changed();
        const moves: Move[] = [];
        const brain = join(home, "brain");
        const archive = join(brain, id, ".system_generated", ARCHIVE);
        if (realpathSync(brain) !== brain) throw changed();
        for (const name of readdirSync(join(root, "brain"))) {
          if (name !== id && existsSync(join(brain, name))) continue;
          collectAssets(join(root, "brain", name), join(brain, name), archive, moves);
        }
        moves.push({ staged: join(root, "conversations", id + ".db"), target, replace: true });
        publish(moves, backup, undo);
      },
    };
  }
  if (!file || !lstatSync(file).isFile()) throw changed();
  const source = sourceFile && fileStamp(sourceFile);
  const staged = join(root, "session.jsonl");
  const stamp = link.kind === "text" ? messagesStamp : fileStamp;
  if (stamp(file) !== written) throw changed();
  const before = fileStamp(file);
  if (link.kind === "relocated" && sourceFile && nativeId) {
    const { content } = relocationContent({ agent, session: id, cwd, sourceFile, nativeId, file, written });
    writeFileSync(staged, content, { mode: 0o600, flag: "wx" });
  } else if (link.kind === "text" && isPortableAgent(agent)) {
    const home = agent === "claude" ? claudeHome() : codexHome();
    if (!relativeInside(realpathSync(home), realpathSync(file)) || !basename(file).endsWith(id + ".jsonl")) {
      throw changed();
    }
    writeTextSession({
      agent, id, cwd, title, branch: thread.branch, preserveTurns: thread.mixed,
      model: t3DriverOf(agent) === thread.driver ? thread.model : null,
      messages: portableMessages(rows, thread.runs),
    }, staged, true);
  } else throw changed();
  const next = stamp(staged);
  if (!next) throw changed();
  const parent = realpathSync(dirname(file));
  return {
    written: next, t3Seen: thread.updatedAt,
    publish(backup, undo) {
      if (!lstatSync(file).isFile() || realpathSync(dirname(file)) !== parent ||
          fileStamp(file) !== before || stamp(file) !== written ||
          (sourceFile && fileStamp(sourceFile) !== source)) throw changed();
      publish([{ staged, target: file, replace: true }], backup, undo);
    },
  };
}
