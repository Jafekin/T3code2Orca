import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isProcessAlive, readJson, writeFileAtomic } from "../util/files.ts";
import { errorMessage, UserError } from "../util/misc.ts";
import { t3BaseDir, toolHome } from "../util/paths.ts";
import { findExecutable, run } from "../util/proc.ts";
import { T3Rpc } from "./rpc.ts";

const PROTOCOL = 2;
const CLIENT_NAME = "t3code2orca";
/** Read, and change threads and projects. */
const SCOPES = ["orchestration:read", "orchestration:operate"];
/** On another machine there is no command to make the code a text import signs in with. */
const REMOTE_SCOPES = [...SCOPES, "access:write"];
const TOKEN_TTL = "12h";
/** What an imported thread may do until its user allows more, and all this tool asks for itself. */
const LINK_ACCESS = "approval-required";
const REQUEST_TIMEOUT_MS = 60_000;

export interface T3Options {
  baseDir?: string | undefined;
  /** A T3 Code server on another machine, such as http://nas:3773 */
  url?: string | undefined;
  /** A one-time pairing code from that server, needed the first time. */
  code?: string | undefined;
}

interface SignIn {
  token: string;
  /** Makes a one-time code that signs in a linked environment. */
  linkCode: () => Promise<string>;
  end: () => Promise<void>;
}

export class T3HttpError extends Error {
  readonly status: number;
  constructor(status: number, path: string, body: string) {
    super(`T3 Code answered ${status} to ${path}: ${describeBody(body)}`);
    this.name = "T3HttpError";
    this.status = status;
  }
}

function describeBody(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: string; reason?: string; code?: string };
    return parsed.message ?? parsed.reason ?? parsed.code ?? body.slice(0, 300);
  } catch {
    return body.slice(0, 300) || "no reply body";
  }
}

/** A signed-in connection to one running T3 Code server. */
export class T3Connection {
  readonly origin: string;
  readonly local: boolean;
  readonly environmentId: string;
  readonly label: string;
  readonly version: string;
  /** This server's data folder, when it runs on this machine. */
  readonly baseDir: string | null;
  private readonly signIn: () => Promise<SignIn>;
  private session: SignIn | null = null;
  private socket: T3Rpc | null = null;
  private mcp: { token: string; sessionId: string } | null = null;

  private constructor(
    origin: string,
    baseDir: string | null,
    descriptor: Descriptor,
    signIn: () => Promise<SignIn>,
  ) {
    this.origin = origin;
    this.baseDir = baseDir;
    this.local = baseDir !== null;
    this.environmentId = descriptor.environmentId;
    this.label = descriptor.label;
    this.version = descriptor.serverVersion;
    this.signIn = signIn;
  }

  static async open(options: T3Options): Promise<T3Connection> {
    if (options.url) return openRemote(options.url, options.code);
    const baseDir = t3BaseDir(options.baseDir);
    const runtime = readJson<{ origin: string; pid: number }>(
      join(baseDir, "userdata", "server-runtime.json"),
    );
    if (!runtime?.origin || !isProcessAlive(runtime.pid)) {
      throw new UserError(
        `T3 Code is not running (looked in ${baseDir}).`,
        "Start T3 Code, or pass --t3-url for a server on another machine.",
      );
    }
    const descriptor = await readDescriptor(runtime.origin);
    return new T3Connection(runtime.origin, baseDir, descriptor, () => signInWithCli(baseDir));
  }

  static remote(origin: string, descriptor: Descriptor, token: string): T3Connection {
    const connection: T3Connection = new T3Connection(origin, null, descriptor, async () => ({
      token,
      linkCode: async () => {
        const input = { access: LINK_ACCESS, purpose: "peer-link", label: CLIENT_NAME };
        const path = "/api/auth/pairing-token";
        return (await connection.post<{ credential: string }>(path, input)).credential;
      },
      // Kept for the next run, so closing does not end it.
      end: async () => {},
    }));
    return connection;
  }

  async get<T>(path: string): Promise<T> {
    return (await this.request("GET", path)) as T;
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    return (await this.request("POST", path, body)) as T;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      this.session ??= await this.signIn();
      const response = await fetch(this.origin + path, {
        method,
        headers: {
          authorization: `Bearer ${this.session.token}`,
          "x-t3-orchestration-protocol": String(PROTOCOL),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      if (response.status === 401 && attempt === 0 && this.local) {
        // A long `sync --watch` outlives its sign-in.
        this.session = null;
        continue;
      }
      if (response.status === 401 && !this.local) {
        throw new UserError(
          `${this.origin} no longer accepts this tool's sign-in.`,
          "Create a new pairing code there with `t3 auth pairing create` and pass it as --t3-code.",
        );
      }
      if (!response.ok) throw new T3HttpError(response.status, path, text);
      return text === "" ? undefined : JSON.parse(text);
    }
  }

  /** Calls a method of the WebSocket API the T3 Code apps use. */
  async rpc<T>(method: string, payload: unknown, timeoutMs?: number): Promise<T> {
    if (!this.socket?.open) {
      const { ticket } = await this.post<{ ticket: string }>("/api/auth/websocket-ticket");
      const url = new URL("/ws", this.origin.replace(/^http/, "ws"));
      url.searchParams.set("orchestrationProtocol", String(PROTOCOL));
      url.searchParams.set("wsTicket", ticket);
      this.socket = await T3Rpc.connect(url);
    }
    return (await this.socket.call(method, payload, timeoutMs)) as T;
  }

  command(command: { type: string; threadId: string } & Record<string, unknown>): Promise<unknown> {
    return this.rpc("orchestration.dispatchCommand", {
      commandId: `${CLIENT_NAME}:${randomUUID()}`,
      ...command,
    });
  }

  /**
   * Calls a tool that T3 Code offers to linked environments only: the way it moves a conversation
   * from one environment to another. Signs in like `t3 environment link`, at the lowest access
   * that may create a thread.
   */
  async linkTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    this.mcp ??= await this.openLink();
    const reply = await this.postMcp(this.mcp, {
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "tools/call",
      params: { name, arguments: args },
    });
    const result = reply?.["result"] as
      | { isError?: boolean; structuredContent?: T; content?: { text?: string }[] }
      | undefined;
    if (!result || result.isError) {
      const failure = (reply?.["error"] as { message?: string } | undefined)?.message;
      throw new Error(
        `T3 Code refused ${name}: ${describeBody(failure ?? result?.content?.[0]?.text ?? "")}`,
      );
    }
    return result.structuredContent as T;
  }

  private async openLink(): Promise<{ token: string; sessionId: string }> {
    this.session ??= await this.signIn();
    const token = await signInLink(this.origin, await this.session.linkCode());
    const link = { token, sessionId: "" };
    await this.postMcp(link, {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: "1" },
      },
    });
    if (!link.sessionId) throw new Error("T3 Code did not start an MCP session.");
    await this.postMcp(link, { jsonrpc: "2.0", method: "notifications/initialized" });
    return link;
  }

  private async postMcp(
    link: { token: string; sessionId: string },
    body: unknown,
  ): Promise<Record<string, unknown> | null> {
    const response = await fetch(`${this.origin}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${link.token}`,
        "content-type": "application/json",
        "t3-mode-limit": `${LINK_ACCESS}/default`,
        ...(link.sessionId
          ? { "mcp-session-id": link.sessionId, "mcp-protocol-version": "2025-06-18" }
          : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    link.sessionId ||= response.headers.get("mcp-session-id") ?? "";
    const text = await response.text();
    if (!response.ok) throw new T3HttpError(response.status, "/mcp", text);
    const json = response.headers.get("content-type")?.includes("text/event-stream")
      ? text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("")
      : text;
    return json === "" ? null : (JSON.parse(json) as Record<string, unknown>);
  }

  /** Ends every sign-in this connection made. */
  async close(): Promise<void> {
    this.socket?.close();
    this.socket = null;
    if (this.mcp) {
      await postForm(this.origin, "/oauth/mcp/revoke", { token: this.mcp.token }).catch(() => {});
      this.mcp = null;
    }
    await this.session?.end().catch(() => {});
    this.session = null;
  }
}

interface Descriptor {
  environmentId: string;
  label: string;
  serverVersion: string;
  orchestrationProtocolVersion: number;
}

async function readDescriptor(origin: string): Promise<Descriptor> {
  let descriptor: Descriptor;
  try {
    const response = await fetch(`${origin}/.well-known/t3/environment`, {
      signal: AbortSignal.timeout(10_000),
    });
    descriptor = (await response.json()) as Descriptor;
  } catch (error) {
    throw new UserError(`No T3 Code server answers at ${origin} (${errorMessage(error)}).`);
  }
  if (typeof descriptor?.environmentId !== "string") {
    throw new UserError(`${origin} does not answer as T3 Code.`);
  }
  if (descriptor.orchestrationProtocolVersion !== PROTOCOL) {
    throw new UserError(
      `T3 Code ${descriptor.serverVersion} speaks protocol ${descriptor.orchestrationProtocolVersion}; this tool speaks ${PROTOCOL}.`,
      "Update t3code2orca or T3 Code. Nothing was changed.",
    );
  }
  return descriptor;
}

/** The `t3` command: on PATH, where its installer puts it, or the newest downloaded version. */
export function findT3Cli(baseDir: string): string | null {
  const names = process.platform === "win32" ? ["t3.cmd", "t3.exe"] : ["t3"];
  const versions = join(baseDir, "runtime", "versions");
  let downloaded: string[] = [];
  try {
    downloaded = readdirSync(versions)
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map((version) => join(versions, version));
  } catch {
    // No downloaded versions.
  }
  return findExecutable(names, [
    join(homedir(), ".local", "bin"),
    join(baseDir, "bin"),
    ...downloaded,
  ]);
}

async function signInWithCli(baseDir: string): Promise<SignIn> {
  const cli = findT3Cli(baseDir);
  if (!cli) {
    throw new UserError(
      "The `t3` command was not found, so this tool cannot sign in to T3 Code.",
      "Add it from the T3 Code Welcome page (Add to PATH) or https://t3.codes/install, or pass --t3-url with a pairing code from Settings → Sharing & access.",
    );
  }
  const auth = (...args: string[]) => run(cli, ["auth", ...args, "--base-dir", baseDir]);
  const issue = async <T>(kind: string[], ttl: string): Promise<T> => {
    const scopes = SCOPES.flatMap((scope) => ["--scope", scope]);
    const output = await auth(...kind, ...scopes, "--ttl", ttl, "--label", CLIENT_NAME, "--json");
    return JSON.parse(output.slice(output.indexOf("{"))) as T;
  };
  const { token, sessionId } = await issue<{ token: string; sessionId: string }>(
    ["session", "issue"],
    TOKEN_TTL,
  );
  return {
    token,
    linkCode: async () =>
      (await issue<{ credential: string }>(["pairing", "create"], "2m")).credential,
    end: async () => {
      await auth("session", "revoke", sessionId);
    },
  };
}

async function postForm(
  origin: string,
  path: string,
  fields: Record<string, string>,
): Promise<Record<string, unknown>> {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new T3HttpError(response.status, path, text);
  return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
}

/** The OAuth sign-in of an environment link: register, approve with the code, exchange. */
async function signInLink(origin: string, code: string): Promise<string> {
  const redirectUri = "http://127.0.0.1/t3code2orca";
  const resource = `${origin}/mcp`;
  const postJson = async (path: string, body: unknown) => {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throw new T3HttpError(response.status, path, text);
    return JSON.parse(text) as Record<string, string>;
  };
  const client = await postJson("/oauth/mcp/register", {
    client_name: CLIENT_NAME,
    redirect_uris: [redirectUri],
    software_id: "t3code-peer-link",
  });
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const decided = await postJson("/oauth/mcp/decision", {
    authorization: {
      response_type: "code",
      client_id: client["client_id"],
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      resource,
    },
    decision: { _tag: "pairing-code", access: LINK_ACCESS, code },
  });
  const answer = new URL(decided["redirectTo"]!).searchParams;
  const authorization = answer.get("code");
  if (!authorization || answer.get("state") !== state) {
    throw new Error(answer.get("error_description") ?? "T3 Code did not approve the sign-in.");
  }
  const issued = await postForm(origin, "/oauth/mcp/token", {
    grant_type: "authorization_code",
    code: authorization,
    redirect_uri: redirectUri,
    client_id: client["client_id"]!,
    code_verifier: verifier,
    resource,
  });
  return String(issued["access_token"]);
}

type SavedSignIns = Record<string, { token: string; expiresAt: string }>;

async function openRemote(url: string, code: string | undefined): Promise<T3Connection> {
  let origin: string;
  try {
    origin = new URL(/^https?:\/\//i.test(url) ? url : `http://${url}`).origin;
  } catch {
    throw new UserError(`Cannot read "${url}" as an address.`, "Use one like http://nas:3773.");
  }
  const descriptor = await readDescriptor(origin);
  const path = join(toolHome(), "sign-ins.json");
  const saved = readJson<SavedSignIns>(path) ?? {};
  if (code) {
    const issued = await postForm(origin, "/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: code.trim(),
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: REMOTE_SCOPES.join(" "),
      client_label: CLIENT_NAME,
    }).catch((error: unknown) => {
      throw new UserError(
        `T3 Code did not accept the pairing code (${errorMessage(error)}).`,
        "Codes work once and expire quickly. Create a new one with `t3 auth pairing create`.",
      );
    });
    saved[descriptor.environmentId] = {
      token: String(issued["access_token"]),
      expiresAt: new Date(Date.now() + Number(issued["expires_in"]) * 1000).toISOString(),
    };
    writeFileAtomic(path, JSON.stringify(saved, null, 2));
  }
  const signIn = saved[descriptor.environmentId];
  if (!signIn || Date.parse(signIn.expiresAt) <= Date.now()) {
    throw new UserError(
      `This tool is not signed in to ${descriptor.label} (${origin}).`,
      "Run `t3 auth pairing create` on that machine and pass the code as --t3-code.",
    );
  }
  return T3Connection.remote(origin, descriptor, signIn.token);
}
