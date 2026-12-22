// A small client for the RPC protocol of T3 Code's WebSocket API (effect/rpc over JSON frames).

const CALL_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 15_000;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type Frame =
  | { _tag: "Exit"; requestId: string; exit: { _tag: "Success"; value?: unknown } | Failure }
  | { _tag: "Defect"; defect: unknown }
  | { _tag: "Ping" }
  | { _tag: "Pong" | "Chunk" | "ClientEnd" };

interface Failure {
  _tag: "Failure";
  cause: unknown;
}

export class T3Rpc {
  private readonly socket: WebSocket;
  private readonly pending = new Map<string, Pending>();
  private nextId = 1;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = (event) => this.receive(String(event.data));
    socket.onclose = (event) =>
      this.failAll(new Error(`T3 Code closed the connection (${event.code || "no code"}).`));
  }

  static connect(url: URL): Promise<T3Rpc> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error("T3 Code did not open a WebSocket connection in time."));
      }, CONNECT_TIMEOUT_MS);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve(new T3Rpc(socket));
      };
      socket.onclose = (event) => {
        clearTimeout(timer);
        reject(new Error(`T3 Code refused the WebSocket connection (${event.code}).`));
      };
    });
  }

  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  call(tag: string, payload: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`T3 Code did not answer ${tag} within ${timeoutMs / 1000}s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  close(): void {
    this.failAll(new Error("The connection was closed."));
    this.socket.close();
  }

  private receive(data: string): void {
    const parsed = JSON.parse(data) as Frame | Frame[];
    for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
      if (frame._tag === "Ping") {
        this.socket.send(JSON.stringify({ _tag: "Pong" }));
      } else if (frame._tag === "Defect") {
        this.failAll(new Error(`T3 Code reported a fault: ${describe(frame.defect)}`));
      } else if (frame._tag === "Exit") {
        const call = this.pending.get(frame.requestId);
        if (!call) continue;
        this.pending.delete(frame.requestId);
        clearTimeout(call.timer);
        if (frame.exit._tag === "Success") call.resolve(frame.exit.value);
        else call.reject(new Error(describe(frame.exit.cause)));
      }
    }
  }

  private failAll(error: Error): void {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }
}

/** The first readable message inside a failure, which nests differently per error type. */
function describe(cause: unknown): string {
  const seen = new Set<unknown>();
  const find = (value: unknown): string | null => {
    if (typeof value !== "object" || value === null || seen.has(value)) return null;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of ["detail", "message"]) {
      if (typeof record[key] === "string" && record[key] !== "") return record[key];
    }
    for (const nested of Object.values(record)) {
      const found = find(nested);
      if (found) return found;
    }
    return typeof record["_tag"] === "string" ? record["_tag"] : null;
  };
  return typeof cause === "string" ? cause : (find(cause) ?? JSON.stringify(cause).slice(0, 300));
}
