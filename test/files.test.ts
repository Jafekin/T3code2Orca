import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { acquireLock, moveSync, readJson, writeFileAtomic } from "../src/util/files.ts";
import { inspectFolder } from "../src/util/git.ts";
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

test("moveSync falls back cleanly on EXDEV for both files and directories", () => {
  const exdev = () => {
    const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException;
    err.code = "EXDEV";
    throw err;
  };
  const srcFile = join(root, "exdev-src.txt");
  const dstFile = join(root, "exdev-dst", "moved.txt");
  writeFileSync(srcFile, "hello cross-volume", { mode: 0o600 });
  moveSync(srcFile, dstFile, exdev);
  assert.equal(existsSync(srcFile), false);
  assert.equal(readFileSync(dstFile, "utf8"), "hello cross-volume");
  if (process.platform !== "win32") {
    assert.equal(statSync(dstFile).mode & 0o777, 0o600);
  }

  // Replacing an existing destination file atomically on EXDEV.
  const srcFile2 = join(root, "exdev-src2.txt");
  writeFileSync(srcFile2, "updated");
  moveSync(srcFile2, dstFile, exdev);
  assert.equal(existsSync(srcFile2), false);
  assert.equal(readFileSync(dstFile, "utf8"), "updated");

  // Directory EXDEV move preserves nested files and removes source after publication.
  const srcDir = join(root, "exdev-dir-src");
  const dstDir = join(root, "exdev-dir-dst");
  mkdirSync(join(srcDir, "nested"), { recursive: true });
  writeFileSync(join(srcDir, "nested", "a.txt"), "nested-data");
  moveSync(srcDir, dstDir, exdev);
  assert.equal(existsSync(srcDir), false);
  assert.equal(readFileSync(join(dstDir, "nested", "a.txt"), "utf8"), "nested-data");
});

test("inspectFolder detects git roots, monorepo subdirs, linked worktrees, and dubious ownership", () => {
  const plain = join(root, "plain-dir");
  mkdirSync(plain, { recursive: true });
  assert.deepEqual(inspectFolder(plain), { exists: true, git: false });
  assert.deepEqual(inspectFolder(join(root, "does-not-exist")), { exists: false, git: false });

  // Real git repo + monorepo subdir + linked worktree.
  const repo = join(root, "git-repo");
  const sub = join(repo, "packages", "web");
  mkdirSync(sub, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "hi\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

  const rootInfo = inspectFolder(repo);
  assert.equal(rootInfo.exists, true);
  assert.equal(rootInfo.git, true);
  assert.equal(rootInfo.subdirectory, false);
  assert.equal(rootInfo.linkedWorktree, false);

  const subInfo = inspectFolder(sub);
  assert.equal(subInfo.git, true);
  assert.equal(subInfo.subdirectory, true);
  assert.equal(subInfo.linkedWorktree, false);

  const wt = join(root, "git-wt");
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat", wt], { cwd: repo });
  const wtInfo = inspectFolder(wt);
  assert.equal(wtInfo.git, true);
  assert.equal(wtInfo.linkedWorktree, true);
  assert.equal(wtInfo.subdirectory, false);

  // Pure-FS fallback when `git` binary is missing (ENOENT).
  const enoent = () => ({ ok: false as const, stderr: "spawn git ENOENT", enoent: true });
  assert.equal(inspectFolder(sub, enoent).git, true);
  assert.equal(inspectFolder(sub, enoent).subdirectory, true);
  assert.equal(inspectFolder(wt, enoent).git, true);
  assert.equal(inspectFolder(wt, enoent).linkedWorktree, true);

  // Dubious ownership degrades to plain folder with safe.directory hint.
  const dubious = () => ({
    ok: false as const,
    stderr: `fatal: detected dubious ownership in repository at '${repo}'`,
  });
  const dubiousInfo = inspectFolder(repo, dubious);
  assert.equal(dubiousInfo.exists, true);
  assert.equal(dubiousInfo.git, false);
  assert.equal(dubiousInfo.dubiousOwnership, true);
  assert.match(dubiousInfo.warning!, /safe\.directory/);
});
