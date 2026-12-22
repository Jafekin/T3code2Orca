// How the two apps name the same agent CLI, and what each can take over from it.

const ORCA_BY_DRIVER: Record<string, string> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "antigravity",
  cursor: "cursor",
  grok: "grok",
  kiro: "kiro",
  muse: "muse",
  opencode: "opencode",
  pi: "pi",
};

const DRIVER_BY_ORCA: Record<string, string> = {
  ...Object.fromEntries(Object.entries(ORCA_BY_DRIVER).map(([driver, agent]) => [agent, driver])),
  opencode2: "opencode",
};

/** Agents whose saved conversation an Orca chat can continue (v1.4.318). */
const ORCA_CHAT_AGENTS = new Set(["antigravity", "claude", "codex", "grok", "opencode", "pi"]);

/** Agents whose saved conversations T3 Code imports by itself (v0.1.17). */
const T3_IMPORT_AGENTS = new Set(["claude", "codex", "pi"]);

/** How far back T3 Code's own import reaches. */
export const T3_IMPORT_WINDOW_MS = 30 * 86400e3;

export const orcaAgentOf = (driver: string): string | null => ORCA_BY_DRIVER[driver] ?? null;
export const t3DriverOf = (agent: string): string | null => DRIVER_BY_ORCA[agent] ?? null;
export const opensAsOrcaChat = (agent: string): boolean => ORCA_CHAT_AGENTS.has(agent);
export const importsIntoT3 = (agent: string): boolean => T3_IMPORT_AGENTS.has(agent);

/** Agents this tool can write a new session file for. */
export type PortableAgent = "claude" | "codex";
export const isPortableAgent = (agent: string): agent is PortableAgent =>
  agent === "claude" || agent === "codex";

/**
 * One key for one saved conversation, whichever app names it. T3 Code names a Pi conversation by
 * its file, Orca by the id at the end of that file's name; OpenCode's two versions share a store.
 */
export function conversationKey(agent: string, nativeId: string): string {
  const family = agent === "opencode2" ? "opencode" : agent;
  const id =
    family === "pi" ? (/([0-9a-f-]{36})(?:\.jsonl)?$/i.exec(nativeId)?.[1] ?? nativeId) : nativeId;
  return `${family}:${id}`;
}

const NAMES: Record<string, string> = {
  antigravity: "Antigravity",
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  kiro: "Kiro",
  muse: "Muse",
  opencode: "OpenCode",
  opencode2: "OpenCode",
  pi: "Pi",
};
export const agentName = (agent: string): string => NAMES[agent] ?? agent;
