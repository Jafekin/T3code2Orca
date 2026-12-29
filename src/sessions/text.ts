// Writes a conversation as a new session file of Claude Code or Codex, in the format those CLIs
// save themselves, so either CLI (and any app on top of it) can list and resume it.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { PortableAgent } from "../agents.ts";
import type { Message } from "../model.ts";
import { writeFileAtomic } from "../util/files.ts";
import { sha256, stableUuid } from "../util/misc.ts";
import { claudeHome, codexHome, isWindowsPath, normalizePath, realPath } from "../util/paths.ts";

export interface TextSession {
  agent: PortableAgent;
  id: string;
  cwd: string;
  branch: string | null;
  title: string;
  model: string | null;
  messages: Message[];
  preserveTurns?: boolean;
}

/** The session id a T3 Code thread's text copy always gets, so a second run finds the first. */
export const textSessionId = (environmentId: string, threadId: string): string =>
  stableUuid(`${environmentId}\n${threadId}`);

/** Writes the session to its place, or over the earlier version at `file`. Returns its file. */
export function writeTextSession(session: TextSession, file?: string, createOnly = false): string {
  const messages = session.preserveTurns ? session.messages : alternate(session.messages);
  if (messages.length === 0) throw new Error("Cannot write an empty session.");
  const cwd = realPath(session.cwd);
  const { path, lines } =
    session.agent === "claude"
      ? claudeSession(session, messages, cwd)
      : codexSession(session, messages, cwd);
  const target = file ?? path;
  writeFileAtomic(target, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, createOnly);
  return target;
}

/**
 * Identifies the messages in a session file. Other records do not count: Orca notes a new name in
 * the file, for one. Null when there is no such file.
 */
export function messagesStamp(file: string): string | null {
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const messages = content
    .split("\n")
    .filter((line) => /"type":\s*"(user|assistant|response_item)"/.test(line));
  return sha256(messages.join("\n"));
}

/** Joins neighbours of one role and opens with the user, as both model APIs require. */
export function alternate(messages: readonly Message[]): Message[] {
  const result: Message[] = [];
  for (const message of messages) {
    const last = result.at(-1);
    if (last?.role === message.role) last.text += `\n\n${message.text}`;
    else result.push({ ...message });
  }
  if (result[0]?.role === "assistant") {
    result.unshift({ role: "user", text: "(Conversation moved from T3 Code)", at: result[0].at });
  }
  return result;
}

// Claude Code: ~/.claude/projects/<folder>/<session id>.jsonl, one linked record per message.

/** Stands in for a model Claude Code does not know. "<synthetic>" would mark its own errors. */
const CLAUDE_MODEL = "claude-opus-5-6";

function claudeSession(session: TextSession, messages: Message[], cwd: string) {
  let parentUuid: string | null = null;
  const lines: unknown[] = messages.map(({ role, text, at }, index) => {
    const uuid = stableUuid(`${session.id}\n${index}`);
    const record = {
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd,
      sessionId: session.id,
      version: "2.1.0",
      gitBranch: session.branch ?? "",
      type: role,
      message:
        role === "user"
          ? { role, content: text }
          : {
              id: `msg_${uuid.replaceAll("-", "").slice(0, 24)}`,
              type: "message",
              role,
              model: session.model ?? CLAUDE_MODEL,
              content: [{ type: "text", text }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
      uuid,
      timestamp: at,
    };
    parentUuid = uuid;
    return record;
  });
  lines.push({ type: "custom-title", customTitle: session.title, sessionId: session.id });
  const path = join(claudeHome(), "projects", claudeFolder(cwd), `${session.id}.jsonl`);
  return { path, lines };
}

/** Claude Code's folder name for a working directory: long names are cut and hashed. */
export function claudeFolder(cwd: string): string {
  const path = isWindowsPath(cwd) ? cwd.replace(/[\\/]+$/, "") : normalizePath(cwd);
  const name = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let hash = 0;
  for (let index = 0; index < path.length; index++) {
    hash = (31 * hash + path.charCodeAt(index)) | 0;
  }
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

// Codex: ~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<session id>.jsonl. Each message is
// saved twice: as model input, and as the event its own interface shows.

function codexSession(session: TextSession, messages: Message[], cwd: string) {
  const startedAt = messages[0]!.at;
  const lines: unknown[] = [
    {
      timestamp: startedAt,
      type: "session_meta",
      payload: {
        id: session.id,
        timestamp: startedAt,
        cwd,
        originator: "t3code2orca",
        cli_version: "0.160.0",
        source: "cli",
        ...(session.branch ? { git: { branch: session.branch } } : {}),
      },
    },
  ];
  for (const { role, text, at } of messages) {
    const user = role === "user";
    lines.push(
      {
        timestamp: at,
        type: "response_item",
        payload: {
          type: "message",
          role,
          content: [{ type: user ? "input_text" : "output_text", text }],
        },
      },
      {
        timestamp: at,
        type: "event_msg",
        payload: { type: user ? "user_message" : "agent_message", message: text },
      },
    );
  }
  return { path: codexPath(session.id, startedAt), lines };
}

function codexPath(id: string, startedAt: string): string {
  const [day = "", time = ""] = startedAt.split("T");
  const [year = "1970", month = "01", date = "01"] = day.split("-");
  const stamp = `${day}T${time.slice(0, 8).replaceAll(":", "-")}`;
  return join(codexHome(), "sessions", year, month, date, `rollout-${stamp}-${id}.jsonl`);
}
