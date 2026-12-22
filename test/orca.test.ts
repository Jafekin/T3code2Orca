import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import nacl from "tweetnacl";

import { fingerprint } from "../src/orca/api.ts";
import { OrcaConnection } from "../src/orca/connection.ts";
import { open, readPairingUrl, seal } from "../src/orca/paired.ts";
import { sha256 } from "../src/util/misc.ts";

const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "t2o-"));
const endpoint = windows ? `\\\\.\\pipe\\t2o-${randomUUID()}` : join(root, "o.sock");
let server: Server;

/** A stand-in for Orca's local socket: one JSON line in, one or more out. */
before(async () => {
  server = createServer((socket) => {
    socket.on("data", (data) => {
      const { id, authToken, method, params } = JSON.parse(data.toString());
      const reply = (body: object) => socket.write(`${JSON.stringify({ id, ...body })}\n`);
      if (authToken !== "right") {
        reply({ ok: false, error: { code: "unauthorized", message: "Invalid auth token" } });
      } else if (method === "status.get") {
        const hostDescriptor = { installationId: "installation" };
        reply({ ok: true, result: { appVersion: "1.2.3", hostDescriptor, capabilities: ["a"] } });
      } else if (method === "slow") {
        socket.write('{"_keepalive":true}\n{"id":');
        setTimeout(() => socket.write(`${JSON.stringify(id)},"ok":true,"result":"late"}\n`), 20);
      } else if (method === "hang up") socket.end();
      else reply({ ok: true, result: params });
    });
  });
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
});

after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const writeRuntime = (authToken: string, pid = process.pid) =>
  writeFileSync(
    join(root, "orca-runtime.json"),
    JSON.stringify({
      ...{ runtimeId: "r", pid, authToken },
      transports: [
        { kind: "websocket", endpoint: "ws://127.0.0.1:1" },
        { kind: windows ? "named-pipe" : "unix", endpoint },
      ],
    }),
  );

test("talks to Orca over its local socket", async () => {
  writeRuntime("right");
  const orca = await OrcaConnection.open(root);
  assert.equal(orca.installationId, "installation");
  assert.equal(orca.version, "1.2.3");
  assert.deepEqual(await orca.call("echo", { text: "你好\n" }), { text: "你好\n" });
  assert.equal(await orca.call("slow"), "late");
  await assert.rejects(orca.call("hang up"), /closed the connection/);
});

test("says so when Orca refuses or is not running", async () => {
  writeRuntime("wrong");
  await assert.rejects(OrcaConnection.open(root), /Invalid auth token/);
  writeRuntime("right", 2147483646);
  await assert.rejects(OrcaConnection.open(root), /Orca is not running/);
});

test("seals frames only the other key can open", () => {
  const mine = nacl.box.keyPair();
  const theirs = nacl.box.keyPair();
  const sent = nacl.box.before(theirs.publicKey, mine.secretKey);
  const received = nacl.box.before(mine.publicKey, theirs.secretKey);
  assert.equal(open(seal("héllo", sent), received), "héllo");
  assert.equal(open(seal("héllo", sent), nacl.randomBytes(32)), null);
  assert.equal(open("AAAA", received), null);
});

test("reads a pairing link", () => {
  const offer = { endpoint: "ws://127.0.0.1:1", deviceToken: "t", publicKeyB64: "k" };
  const code = Buffer.from(JSON.stringify(offer)).toString("base64url");
  assert.deepEqual(readPairingUrl(`orca://pair?code=${code}`), offer);
});

test("fingerprints a request as Orca does", () => {
  const digest = fingerprint("create", "s", { b: 1, a: { d: undefined, c: [null] } });
  const canonical = '{"fields":{"a":{"c":[null]},"b":1},"method":"create","sessionId":"s"}';
  assert.equal(digest, sha256(canonical));
});
