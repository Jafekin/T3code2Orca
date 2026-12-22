// What both sides look like to the planner. The adapters in t3/ and orca/ fill these in.

export interface PullRequest {
  host: string;
  /** "owner/name" */
  repository: string;
  number: number;
  url: string;
}

export interface Message {
  role: "user" | "assistant";
  text: string;
  /** ISO time */
  at: string;
}

export interface T3Project {
  id: string;
  title: string;
  root: string;
  /** The repository its origin names, such as "github.com/owner/name". */
  remoteKey: string | null;
  archived: boolean;
  /** T3 Code's own home for threads without a project. */
  scratch: boolean;
}

export interface T3Thread {
  id: string;
  projectId: string;
  title: string;
  worktreePath: string | null;
  branch: string | null;
  driver: string;
  model: string | null;
  archived: boolean;
  settled: boolean;
  pinned: boolean;
  updatedAt: string;
  /** A turn ran in T3 Code. Without one the thread holds nothing but imported history. */
  hasRuns: boolean;
  /** A turn is running or queued. */
  busy: boolean;
  /** Started by another thread's agent. */
  subagent: boolean;
  /** It shows no messages. Its agent can still have a conversation for it. */
  empty: boolean;
  pullRequest: PullRequest | null;
  /** The agent CLI's own id for this conversation. */
  nativeId: string | null;
}

export interface T3Side {
  /** Runs on this machine, so its paths and session files can be opened here. */
  local: boolean;
  label: string;
  projects: T3Project[];
  threads: T3Thread[];
}

export interface OrcaRepo {
  id: string;
  name: string;
  path: string;
  git: boolean;
  remoteKey: string | null;
}

export interface OrcaWorkspace {
  id: string;
  repoId: string;
  path: string;
  name: string;
  /** Orca follows the branch name until a person names the workspace. */
  autoNamed: boolean;
  main: boolean;
  visible: boolean;
  pinned: boolean;
  /** GitHub pull request number. */
  pullRequest: number | null;
}

export interface OrcaSession {
  agent: string;
  /** The agent CLI's own id for this conversation. */
  id: string;
  title: string;
  /** The title was chosen, not cut from the first prompt. */
  named: boolean;
  cwd: string | null;
  branch: string | null;
  model: string | null;
  /** When it was last used. */
  updatedAt: string;
  /** The agent's own file for it. */
  file: string;
  /** When that file was last written, which is what T3 Code's own import goes by. */
  savedAt: string;
  messageCount: number;
  /** The Orca chat that holds it, when one does. */
  chatId: string | null;
  /** That chat is open in a tab. */
  open: boolean;
  busy: boolean;
}

/**
 * Changes when the conversation goes on. Its time and its file change for less: Orca writes a new
 * name into them.
 */
export const revisionOf = (session: OrcaSession): string => String(session.messageCount);

export interface OrcaSide {
  label: string;
  repos: OrcaRepo[];
  workspaces: OrcaWorkspace[];
  sessions: OrcaSession[];
  /** Agent CLIs Orca can start. */
  agents: string[];
}

/**
 * How the two copies of a conversation relate:
 * - shared: both apps open the same agent session file
 * - copy: a byte copy of the agent's files, because T3 Code keeps its own privately
 * - text: the messages only, in a new session or thread
 */
export type LinkKind = "shared" | "copy" | "text";

export interface ProjectLink {
  t3: string;
  orca: string;
  /** The title both sides last agreed on. */
  title: string;
}

export interface ThreadLink {
  t3: string;
  agent: string;
  session: string;
  kind: LinkKind;
  /** The side the conversation started on. */
  from: "t3" | "orca";
  title: string | null;
  pinned: boolean | null;
  pullRequest: number | null;
  /** Each side's revision at the last sync; "" until the next run reads the one this run made. */
  t3Seen: string;
  orcaSeen: string;
  /** The session file this tool wrote for Orca. */
  file?: string;
  /** What it wrote for Orca, as a stamp: only a copy that still is just that is ever replaced. */
  written?: string;
  /** Times a text copy in T3 Code was replaced by a newer one. */
  revision?: number;
  /** Orca had a chat for it once, so a chat the user closed is not opened again. */
  opened?: boolean;
}

export interface Links {
  projects: ProjectLink[];
  threads: ThreadLink[];
}
