// Pi and Claude bind a transcript to its working directory. For an explicit directory
// move, give the destination its own provider id. Preserve the original tree of messages,
// tool results and parent pointers, and never rewrite paths in the conversation itself.
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { conversationKey } from "../agents.ts";
import { fileStamp, writeFileAtomic } from "../util/files.ts";
import { stableUuid } from "../util/misc.ts";
import { claudeHome, realPath, relativeInside, samePath } from "../util/paths.ts";
import { claudeFolder } from "./text.ts";

export const relocatedId = (textId: string): string => stableUuid(`relocated\n${textId}`);

function piHome(): string {
  return process.env["PI_CODING_AGENT_DIR"] || join(homedir(), ".pi", "agent");
}

interface Relocation {
  agent: string;
  sourceFile: string;
  nativeId: string;
  session: string;
  cwd: string;
  file?: string;
  written?: string;
}

export function relocateSession(input: Relocation): { file: string; written: string } {
  const { file, content } = relocationContent(input);
  writeFileAtomic(file, content, !input.file);
  return { file, written: fileStamp(file)! };
}

export function relocationContent(input: Relocation): { file: string; content: string | Buffer } {
  const { agent, sourceFile, nativeId, session } = input;
  const cwd = realPath(input.cwd);
  const pi = agent === "pi";
  if (!pi && agent !== "claude") throw new Error("Cannot relocate this agent's transcript.");
  const root = pi ? join(piHome(), "sessions") : join(claudeHome(), "projects");
  const id = conversationKey(agent, nativeId).slice(agent.length + 1);
  const name = basename(sourceFile);
  if (!/^[a-f\d-]{36}$/i.test(session) || id === session ||
      !lstatSync(sourceFile).isFile() || !relativeInside(realPath(root), realPath(sourceFile)) ||
      (pi ? !name.endsWith(`_${id}.jsonl`) : name !== `${id}.jsonl`)) {
    throw new Error("The native transcript does not match the original session.");
  }
  const before = fileStamp(sourceFile);
  const bytes = readFileSync(sourceFile);
  let file: string;
  let content: string | Buffer;
  if (pi) {
    const end = bytes.indexOf(10);
    if (end < 0) throw new Error("Missing Pi transcript.");
    const header = JSON.parse(bytes.toString("utf8", 0, end));
    if (header.type !== "session" || header.id !== id || header.version !== 3) {
      throw new Error("Unrecognized Pi session header.");
    }
    const folder = `--${cwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;
    file = join(root, folder, name.replace(`_${id}.jsonl`, `_${session}.jsonl`));
    content = Buffer.concat([
      Buffer.from(JSON.stringify({ ...header, id: session, cwd })), bytes.subarray(end),
    ]);
  } else {
    file = join(root, claudeFolder(cwd), `${session}.jsonl`);
    let matched = false;
    content = bytes.toString("utf8").split("\n").map((line) => {
      if (!line.trim()) return line;
      const record = JSON.parse(line);
      if (record.sessionId && record.sessionId !== id) {
        throw new Error("The Claude file contains a different session.");
      }
      if (record.sessionId === id) {
        matched = true;
        record.sessionId = session;
      }
      if (typeof record.cwd === "string") record.cwd = cwd;
      return JSON.stringify(record);
    }).join("\n");
    if (!matched) throw new Error("Missing Claude session identity.");
  }
  if (!before || fileStamp(sourceFile) !== before) throw new Error("The source session changed.");
  if (input.file && (!samePath(file, input.file) || !input.written ||
      fileStamp(file) !== input.written || !lstatSync(file).isFile())) {
    throw new Error("The relocated conversation changed. Kept both copies.");
  }
  return { file, content };
}
