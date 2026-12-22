import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

import { isProcessAlive, readJson } from "../util/files.ts";
import { UserError } from "../util/misc.ts";
import { orcaDataDirs } from "../util/paths.ts";
import { PairedChannel } from "./paired.ts";

const CALL_TIMEOUT_MS = 60_000;

interface RuntimeFile {
  runtimeId: string;
  pid: number;
  authToken: string | null;
  transports?: { kind: string; endpoint: string }[];
}

interface Status {
  runtimeProtocolVersion?: number;
  appVersion?: string;
  machineName?: string;
  capabilities?: string[];
  hostDescriptor?: { installationId?: string };
}

export class OrcaRpcError extends Error {
  readonly code: string;
  constructor(method: string, code: string, message: string) {
    super(`Orca refused ${method}: ${message}`);
    this.name = "OrcaRpcError";
    this.code = code;
  }
}

/** The running Orca on this machine, reached the way its own CLI reaches it. */
export class OrcaConnection {
  readonly dataDir: string;
  readonly installationId: string;
  readonly label: string;
  readonly version: string;
  readonly capabilities: ReadonlySet<string>;
  private readonly runtime: { endpoint: string; authToken: string };
  private channel: Promise<PairedChannel> | null = null;

  private constructor(
    dataDir: string,
    runtime: { endpoint: string; authToken: string },
    status: Status,
  ) {
    this.dataDir = dataDir;
    this.runtime = runtime;
    // Builds before host descriptors have no stable id of their own; the profile folder is one.
    this.installationId = status.hostDescriptor?.installationId ?? dataDir;
    this.label = status.machineName ?? "this computer";
    this.version = status.appVersion ?? "unknown version";
    this.capabilities = new Set(status.capabilities ?? []);
  }

  static async open(dataDir?: string): Promise<OrcaConnection> {
    const dirs = orcaDataDirs(dataDir);
    for (const dir of dirs) {
      const file = readJson<RuntimeFile>(join(dir, "orca-runtime.json"));
      const endpoint = file?.transports?.find(
        ({ kind }) => kind === "unix" || kind === "named-pipe",
      )?.endpoint;
      if (!file?.authToken || !endpoint || !isProcessAlive(file.pid)) continue;
      assertOwnSocket(endpoint);
      const runtime = { endpoint, authToken: file.authToken };
      const status = await callSocket<Status>(runtime, "status.get", undefined, 15_000);
      return new OrcaConnection(dir, runtime, status);
    }
    throw new UserError(
      `Orca is not running on this machine (looked in ${dirs.join(", ")}).`,
      "Open the Orca app or run `orca serve` (`orca-ide serve` on Linux), then try again.",
    );
  }

  call<T>(method: string, params?: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
    return callSocket<T>(this.runtime, method, params, timeoutMs);
  }

  /**
   * An encrypted client connection. Orca lets such a client add a chat that rests until its first
   * message; over the local socket, adding one starts its agent at once.
   */
  paired(): Promise<PairedChannel> {
    this.channel ??= PairedChannel.open(this);
    return this.channel;
  }

  async close(): Promise<void> {
    const channel = await this.channel?.catch(() => null);
    this.channel = null;
    await channel?.close();
  }
}

/** The socket file must be ours: its path can sit in a shared folder, and the token goes to it. */
function assertOwnSocket(endpoint: string): void {
  const uid = process.getuid?.();
  if (uid === undefined || endpoint.startsWith("\\\\")) return;
  let owner: number;
  try {
    owner = lstatSync(endpoint).uid;
  } catch {
    return; // The connection attempt reports a missing socket.
  }
  if (owner !== uid) throw new UserError(`The Orca socket at ${endpoint} belongs to another user.`);
}

function callSocket<T>(
  runtime: { endpoint: string; authToken: string },
  method: string,
  params: unknown,
  timeoutMs: number,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const socket = createConnection(runtime.endpoint);
    let buffered = "";
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      settle();
    };
    const fail = (message: string) => finish(() => reject(new Error(message)));
    const timer = setTimeout(
      () => fail(`Orca did not answer ${method} within ${timeoutMs / 1000}s.`),
      timeoutMs,
    );
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id, authToken: runtime.authToken, method, params })}\n`);
    });
    socket.on("error", (error) => fail(`Could not reach Orca: ${error.message}`));
    socket.on("close", () => fail(`Orca closed the connection before answering ${method}.`));
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (line === "") continue;
        const reply = JSON.parse(line) as Reply<T>;
        if (reply._keepalive) {
          timer.refresh();
          continue;
        }
        return finish(() => settleReply(method, reply, resolve, reject));
      }
    });
  });
}

export interface Reply<T> {
  id?: string;
  ok?: boolean;
  result?: T;
  error?: { code: string; message: string };
  _keepalive?: true;
}

export function settleReply<T>(
  method: string,
  reply: Reply<T>,
  resolve: (value: T) => void,
  reject: (error: Error) => void,
): void {
  if (reply.ok) resolve(reply.result as T);
  else {
    const { code = "unknown", message = "no reason given" } = reply.error ?? {};
    reject(new OrcaRpcError(method, code, message));
  }
}
