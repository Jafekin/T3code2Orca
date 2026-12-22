import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { acquireLock, readJson, writeFileAtomic } from "../src/util/files.ts";
import { mapLimit, parseSince, stableUuid } from "../src/util/misc.ts";
import { findExecutable, run } from "../src/util/proc.ts";

const root = mkdtempSync(join(tmpdir(), "t2o files "));
after(() => rmSync(root, { recursive: true, force: true }));

test("replaces a file in one step and leaves nothing behind", () => {
  const path = join(root, "deep", "state.json");
  writeFileAtomic(path, '{"a":1}');
  writeFileAtomic(path, '{"a":2}');
  assert.deepEqual(readJson(path), { a: 2 });
  assert.equal(readJson(join(root, "missing.json")), null);
});

test("a second run waits for the first, but not for one that died", () => {
  const release = acquireLock(root);
  const lock = join(root, "run.lock");
  assert.equal(readFileSync(lock, "utf8"), String(process.pid));
  release();
  assert.equal(existsSync(lock), false);

  // The parent of this process is alive; no process has the highest possible id.
  writeFileSync(lock, String(process.ppid));
  assert.throws(() => acquireLock(root), /Another t3code2orca run/);
  writeFileSync(lock, "2147483646");
  acquireLock(root)();
  assert.equal(existsSync(lock), false);
});

test("runs a command with spaces in its path and arguments", async () => {
  const windows = process.platform === "win32";
  const name = windows ? "say it.cmd" : "say it";
  const script = windows ? "@echo off\r\necho [%~1] [%~2]\r\n" : '#!/bin/sh\necho "[$1] [$2]"\n';
  writeFileSync(join(root, name), script);
  if (!windows) chmodSync(join(root, name), 0o755);
  const command = findExecutable([name], [root]);
  assert.ok(command);
  assert.equal((await run(command, ["one two", "three"])).trim(), "[one two] [three]");
  await assert.rejects(run(process.execPath, ["-e", "console.error('no'); process.exit(3)"]), /no/);
});

test("the same name always gets the same, valid UUID", () => {
  const id = stableUuid("a");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(stableUuid("a"), id);
  assert.notEqual(stableUuid("b"), id);
});

test("reads spans and dates", () => {
  const now = Date.parse("2026-12-31T00:00:00Z");
  assert.equal(parseSince("30d", now), Date.parse("2026-12-01T00:00:00Z"));
  assert.equal(parseSince("12h", now), Date.parse("2026-12-30T12:00:00Z"));
  assert.equal(parseSince("2026-01-02", now), Date.parse("2026-01-02"));
  assert.throws(() => parseSince("soon", now), /Cannot read "soon"/);
});

test("works on a few items at a time, in order", async () => {
  let running = 0;
  let most = 0;
  const result = await mapLimit([1, 2, 3, 4, 5], 2, async (item) => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    return item * 2;
  });
  assert.deepEqual(result, [2, 4, 6, 8, 10]);
  assert.equal(most, 2);
});
