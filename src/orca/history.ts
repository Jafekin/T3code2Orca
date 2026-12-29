import { agentName } from "../agents.ts";
import { labeledMessages } from "../messages.ts";
import type { HarnessSwitch, Message } from "../model.ts";
import type { OrcaConnection } from "./connection.ts";

export interface Cursor {
  epoch: string;
  sequence: number;
}

export interface Block {
  type: string;
  text?: string;
}

interface Page {
  items: {
    itemId: string;
    body: {
      kind: string;
      text?: string;
      role?: string;
      blocks?: Block[];
      presentation?: string;
      harnessSwitch?: HarnessSwitch;
      forkedFrom?: { sessionId: string; sourceMissing?: boolean };
    };
    observedAt: number;
  }[];
  hasOlder: boolean;
  window: { nextCursor?: Cursor; oldest?: Cursor };
  liveCursor?: Cursor;
  working?: boolean;
}

export function toMessage(
  role: string | undefined,
  blocks: Block[] | undefined,
  at: number | null,
): Message[] {
  if (role !== "user" && role !== "assistant") return [];
  const text = (blocks ?? [])
    .filter((block) => block.type === "text" && block.text?.trim())
    .map((block) => block.text!)
    .join("\n\n");
  return text === "" ? [] : [{ role, text, at: new Date(at ?? 0).toISOString() }];
}

const revision = (cursor: Cursor) => `${cursor.epoch}:${cursor.sequence}`;

/** Read all pages of one stable journal. Never infer a switch from the text of a prompt.
 * Only retain switch metadata during planning. Tools and reasoning never become prompts. */
export async function readChat(connection: OrcaConnection, sessionId: string, includeText: boolean) {
  type Entry = { change: HarnessSwitch; offset: number } | { message: Message; itemId: string };
  type Marker = { offset: number; text: string; presentation?: string; itemId: string };
  type Fork = { sessionId: string; offset: number; missing: boolean };
  const pages: { entries: Entry[]; markers: Marker[]; forks: Fork[]; count: number }[] = [];
  const seen = new Set<string>();
  let cursor: Cursor | undefined;
  let latest: string | undefined;
  let count = 0;
  for (;;) {
    const reply: { page?: Page; refusal?: { message?: string } } = await connection.call(
      "agentSession.history",
      { sessionId, limit: 200, ...(cursor ? { direction: "before", cursor } : { direction: "tail" }) },
    );
    if (!reply.page) throw new Error(reply.refusal?.message ?? "Orca could not read the chat.");
    const { items, hasOlder, window, liveCursor, working } = reply.page;
    const current = liveCursor && revision(liveCursor);
    if (working || (latest && latest !== current)) {
      throw new Error("The Orca chat changed while reading it. Try again when idle.");
    }
    latest = current;
    const entries: Entry[] = [];
    const markers: Marker[] = [];
    const forks: Fork[] = [];
    const start = count;
    for (const { itemId, body, observedAt } of items) {
      // Verify labels only on our own status items. A similar prompt, tool or reply is
      // never evidence of a profile change. No status text is included in reports.
      if (includeText && itemId?.startsWith("orca:t3-") && body.kind === "status" && body.text) {
        markers.push({ offset: count - start, text: body.text, presentation: body.presentation, itemId });
      }
      // Orca synthesizes a clickable backlink from the session record at read time.
      if (body.kind === "status" && body.presentation === "forked-from" && body.forkedFrom) {
        forks.push({ sessionId: body.forkedFrom.sessionId, offset: count - start,
          missing: body.forkedFrom.sourceMissing === true });
      }
      if (body.kind === "status" && body.presentation === "harness-switched") {
        const change = body.harnessSwitch;
        if (!change?.fromAgent || !change.toAgent) throw new Error("Incomplete Orca harness switch.");
        entries.push({ change, offset: count - start });
      } else if (body.kind === "message") {
        const [message] = toMessage(body.role, body.blocks, observedAt);
        if (message) {
          count++;
          if (includeText) entries.push({ message, itemId });
        }
      }
    }
    pages.push({ entries, markers, forks, count: count - start });
    if (!hasOlder) break;
    cursor = window.nextCursor ?? window.oldest;
    if (!cursor || seen.has(revision(cursor))) {
      throw new Error("Orca did not advance its history cursor. Refusing a partial copy.");
    }
    seen.add(revision(cursor));
  }
  // Pages arrive newest first. Count only visible words, including on metadata-only scans.
  let preceding = 0;
  const switchAfter: number[] = [];
  const markers: Marker[] = [];
  const forks: Fork[] = [];
  const rows = pages.reverse().flatMap((page) => {
    for (const fork of page.forks) forks.push({ ...fork, offset: preceding + fork.offset });
    for (const marker of page.markers) {
      markers.push({ ...marker, offset: preceding + marker.offset });
    }
    for (const entry of page.entries) {
      if ("change" in entry) switchAfter.push(preceding + entry.offset);
    }
    preceding += page.count;
    return page.entries;
  });
  const switches = rows.flatMap((entry) => "change" in entry ? [entry.change] : []);
  let label = switches.length ? agentName(switches[0]!.fromAgent) : undefined;
  const messages = labeledMessages(rows.flatMap((entry) => {
    if ("change" in entry) {
      label = [agentName(entry.change.toAgent), entry.change.toModel].filter(Boolean).join(" · ");
      return [];
    }
    const row = { message: entry.message, label };
    label = undefined;
    return [row];
  }));
  const words = rows.flatMap((entry) => "message" in entry ? [entry.message] : []);
  const wordIds = rows.flatMap((entry) => "message" in entry ? [entry.itemId] : []);
  return { switches, switchAfter, markers, forks, messages, words, wordIds, count, revision: latest };
}
