import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";

import { settleReply, type OrcaConnection, type Reply } from "./connection.ts";

const CONNECT_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const LOOPBACK = "127.0.0.1";

/** What this client understands. The second one is what lets a chat rest until its first message. */
const CLIENT_CAPABILITIES = [
  "agent-session.structured.v1",
  "agentSession.create.message.v1",
  "agent-session.structured.claude.v1",
  "agent-session.structured.registered-agents.v1",
  "agent-session.structured.pi-dialogs.v1",
];

interface Offer {
  available: boolean;
  pairingUrl?: string;
  deviceId?: string;
  guidance?: string;
}

interface PairingCode {
  endpoint: string;
  deviceToken: string;
  publicKeyB64: string;
}

interface Pending {
  method: string;
  resolve: (value: never) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const fromBase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));

/** Orca's end-to-end encrypted WebSocket, opened with a pairing this tool makes for one run. */
export class PairedChannel {
  private readonly socket: WebSocket;
  private readonly key: Uint8Array;
  private readonly token: string;
  private readonly forget: () => Promise<void>;
  private readonly pending = new Map<string, Pending>();

  private constructor(
    socket: WebSocket,
    key: Uint8Array,
    token: string,
    forget: () => Promise<void>,
  ) {
    this.socket = socket;
    this.key = key;
    this.token = token;
    this.forget = forget;
    socket.onmessage = (event) => this.receive(event.data);
    socket.onclose = () => this.failAll(new Error("Orca closed the paired connection."));
  }

  static async open(orca: OrcaConnection): Promise<PairedChannel> {
    const { devices } = await orca.call<{ devices: { deviceId: string }[] }>("pairing.listDevices");
    const offer = await orca.call<Offer>("pairing.createOffer", {
      scope: "runtime",
      address: LOOPBACK,
    });
    if (!offer.available || !offer.pairingUrl || !offer.deviceId) {
      throw new Error(`Orca cannot accept a local client. ${offer.guidance ?? ""}`.trim());
    }
    // Orca hands out a link nobody has used yet again instead of making a second one. That link
    // belongs to whoever printed it, so only a pairing made here is removed afterwards.
    const { deviceId } = offer;
    const reused = devices.some((device) => device.deviceId === deviceId);
    const forget = async () => {
      if (!reused) await orca.call("pairing.revokeDevice", { deviceId });
    };
    try {
      return await PairedChannel.connect(readPairingUrl(offer.pairingUrl), forget);
    } catch (error) {
      await forget().catch(() => {});
      throw error;
    }
  }

  private static connect(
    code: PairingCode,
    forget: () => Promise<void>,
  ): Promise<PairedChannel> {
    const own = nacl.box.keyPair();
    const key = nacl.box.before(fromBase64(code.publicKeyB64), own.secretKey);
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(code.endpoint);
      const fail = (message: string) => {
        clearTimeout(timer);
        socket.onclose = null;
        socket.close();
        reject(new Error(message));
      };
      const timer = setTimeout(
        () => fail("Orca did not finish the paired sign-in in time."),
        CONNECT_TIMEOUT_MS,
      );
      socket.onclose = (event) => fail(`Orca refused the paired connection (${event.code}).`);
      socket.onopen = () =>
        socket.send(JSON.stringify({ type: "e2ee_hello", publicKeyB64: toBase64(own.publicKey) }));
      let greeted = false;
      socket.onmessage = (event) => {
        if (!greeted) {
          greeted = true;
          const auth = {
            type: "e2ee_auth",
            deviceToken: code.deviceToken,
            clientCapabilities: CLIENT_CAPABILITIES,
          };
          socket.send(seal(JSON.stringify(auth), key));
          return;
        }
        const reply = open(String(event.data), key);
        if (!reply || (JSON.parse(reply) as { type?: string }).type !== "e2ee_authenticated") {
          return fail("Orca did not accept the paired sign-in.");
        }
        clearTimeout(timer);
        resolve(new PairedChannel(socket, key, code.deviceToken, forget));
      };
    });
  }

  call<T>(method: string, params: unknown): Promise<T> {
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Orca did not answer ${method} within ${CALL_TIMEOUT_MS / 1000}s.`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { method, resolve, reject, timer });
      const request = JSON.stringify({ id, deviceToken: this.token, method, params });
      this.socket.send(seal(request, this.key));
    });
  }

  async close(): Promise<void> {
    this.failAll(new Error("The paired connection was closed."));
    this.socket.onclose = null;
    this.socket.close();
    await this.forget();
  }

  private receive(data: unknown): void {
    const text = typeof data === "string" ? open(data, this.key) : null;
    if (!text) return; // Binary frames carry terminal output, which this client never asks for.
    const reply = JSON.parse(text) as Reply<never>;
    const call = this.pending.get(reply.id ?? "");
    if (!call) return;
    if (reply._keepalive) {
      call.timer.refresh();
      return;
    }
    this.pending.delete(reply.id!);
    clearTimeout(call.timer);
    settleReply(call.method, reply, call.resolve, call.reject);
  }

  private failAll(error: Error): void {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }
}

export function readPairingUrl(url: string): PairingCode {
  const code = new URL(url).searchParams.get("code");
  if (!code) throw new Error("Orca returned a pairing link without a code.");
  return JSON.parse(Buffer.from(code, "base64url").toString("utf8")) as PairingCode;
}

export function seal(text: string, key: Uint8Array): string {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const sealed = nacl.box.after(new TextEncoder().encode(text), nonce, key);
  return toBase64(Buffer.concat([nonce, sealed]));
}

export function open(frame: string, key: Uint8Array): string | null {
  const bytes = fromBase64(frame);
  const nonce = bytes.subarray(0, nacl.box.nonceLength);
  if (nonce.length < nacl.box.nonceLength) return null;
  const text = nacl.box.open.after(bytes.subarray(nacl.box.nonceLength), nonce, key);
  return text && new TextDecoder().decode(text);
}
