import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { OrcaRepo, T3Project } from "../src/model.ts";
import { parseMap, PathMap } from "../src/pathmap.ts";
import {
  antigravityHome,
  deepestContaining,
  joinInside,
  orcaDataDirs,
  pathKey,
  relativeInside,
  resolveOrcaDataDir,
  samePath,
} from "../src/util/paths.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "t2o-paths-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

test("compares paths by the rules of the system they come from", () => {
  assert.ok(samePath("C:\\Users\\Me\\code\\", "c:/users/me/code", "linux"));
  assert.ok(samePath("\\\\?\\C:\\code", "C:\\code", "win32"));
  assert.ok(samePath("\\\\nas\\share\\a", "\\\\NAS\\share\\a", "win32"));
  assert.ok(samePath("/Users/me/Code", "/users/me/code/", "darwin"));
  assert.ok(!samePath("/home/me/Code", "/home/me/code", "linux"));
  assert.ok(samePath("/Users/me/caf\u00e9", "/Users/me/cafe\u0301", "darwin"));
  assert.equal(pathKey("/", "linux"), "/");
  assert.equal(pathKey("C:\\", "win32"), "c:/");
});

test("a backslash is part of the name on POSIX", () => {
  assert.ok(!samePath("/home/me/a\\b", "/home/me/a/b", "linux"));
});

test("finds the rest of a path below a folder", () => {
  assert.equal(relativeInside("/code/app", "/code/app", "linux"), "");
  assert.equal(relativeInside("/code/app", "/code/app/src/x", "linux"), "src/x");
  assert.equal(relativeInside("/code/app", "/code/apple", "linux"), null);
  assert.equal(relativeInside("/", "/code", "linux"), "code");
  assert.equal(relativeInside("C:\\Code", "c:\\code\\App\\Src", "linux"), "App/Src");
  assert.equal(relativeInside("\\\\nas\\share", "\\\\nas\\share\\a", "win32"), "a");
});

test("joins in the style of the root", () => {
  assert.equal(joinInside("C:\\code", "a/b"), "C:\\code\\a\\b");
  assert.equal(joinInside("/code/", "a/b"), "/code/a/b");
  assert.equal(joinInside("/", "a"), "/a");
  assert.equal(joinInside("/code", ""), "/code");
});

test("picks the innermost folder", () => {
  const folders = ["/code", "/code/app", "/code/app-two"];
  const find = (path: string) => deepestContaining(folders, (folder) => folder, path);
  assert.equal(find("/code/app/src"), "/code/app");
  assert.equal(find("/code/other"), "/code");
  assert.equal(find("/elsewhere"), null);
});

const project = (root: string, remoteKey: string | null): T3Project => ({
  ...{ id: root, title: root, root, remoteKey, archived: false, scratch: false },
});
const repo = (path: string, remoteKey: string | null): OrcaRepo => ({
  ...{ id: path, name: path, path, remoteKey, git: true },
});

test("on one machine a path is its own translation", () => {
  const map = new PathMap([], true);
  assert.equal(map.toOrca("/code/app"), "/code/app");
  assert.equal(map.toT3("/code/app"), "/code/app");
});

test("translates between a Linux server and a Windows desktop", () => {
  const map = new PathMap([parseMap("/home/me/code=C:\\Users\\me\\code")], false);
  assert.equal(map.toOrca("/home/me/code/app/src"), "C:\\Users\\me\\code\\app\\src");
  assert.equal(map.toT3("c:\\users\\me\\Code\\app"), "/home/me/code/app");
  assert.equal(map.toOrca("/srv/other"), null);
});

test("the most specific rule wins", () => {
  const map = new PathMap([parseMap("/a=/x"), parseMap("/a/b=/y")], false);
  assert.equal(map.toOrca("/a/b/c"), "/y/c");
  assert.equal(map.toOrca("/a/c"), "/x/c");
});

test("pairs the clones of one repository, unless it was cloned twice", () => {
  const key = "github.com/me/app";
  const one = new PathMap([], false).withClones(
    [project("/srv/app", key)],
    [repo("C:\\app", key), repo("C:\\other", null)],
  );
  assert.equal(one.toOrca("/srv/app/src"), "C:\\app\\src");
  const two = new PathMap([], false).withClones(
    [project("/srv/app", key)],
    [repo("C:\\app", key), repo("C:\\app-two", key)],
  );
  assert.equal(two.toOrca("/srv/app"), null);
});

test("refuses a --map it cannot read", () => {
  assert.throws(() => parseMap("/only-one"), /Cannot read --map/);
  assert.throws(() => parseMap("=/x"), /Cannot read --map/);
});

test("discovers Linux Orca data dirs including ~/.local/share/Orca, ~/.orca, and hosts/<machineKey>", () => {
  const home = join(tempRoot, "linux-home");
  const hostA = join(home, ".orca", "hosts", "linux-arm64");
  const emptyHost = join(home, ".orca", "hosts", "unused");
  mkdirSync(hostA, { recursive: true });
  mkdirSync(emptyHost, { recursive: true });
  writeFileSync(join(hostA, "agent-session-domain.db"), "");

  const dirs = orcaDataDirs(undefined, { platform: "linux", home, env: {} });
  assert.deepEqual(dirs, [
    join(home, ".config", "orca"),
    join(home, ".local", "share", "Orca"),
    join(home, ".orca"),
    hostA,
  ]);

  // Explicit env override takes precedence.
  assert.deepEqual(
    orcaDataDirs(undefined, { platform: "linux", home, env: { ORCA_USER_DATA_PATH: "~/custom-orca" } }),
    [join(home, "custom-orca")],
  );
  assert.deepEqual(
    orcaDataDirs(undefined, { platform: "linux", home, env: { ORCA_USER_DATA: "/srv/orca" } }),
    ["/srv/orca"],
  );
});

test("resolveOrcaDataDir picks real profile directory on Linux instead of blindly [0]", () => {
  const home = join(tempRoot, "resolve-home");
  const configDir = join(home, ".config", "orca");
  const headlessDir = join(home, ".orca");
  const hostDir = join(home, ".orca", "hosts", "box1");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(headlessDir, { recursive: true });
  mkdirSync(hostDir, { recursive: true });

  // Only hostDir has agent-session-domain.db => picks hostDir even though ~/.config/orca exists.
  writeFileSync(join(hostDir, "agent-session-domain.db"), "");
  assert.equal(resolveOrcaDataDir(undefined, { platform: "linux", home, env: {} }), hostDir);

  // When ~/.orca has agent-session-domain.db, ~/.orca wins over hosts subdir and empty ~/.config/orca.
  writeFileSync(join(headlessDir, "agent-session-domain.db"), "");
  assert.equal(resolveOrcaDataDir(undefined, { platform: "linux", home, env: {} }), headlessDir);

  // A live runtime in ~/.local/share/Orca wins over an inactive DB in ~/.orca.
  const xdgDataDir = join(home, ".local", "share", "Orca");
  mkdirSync(xdgDataDir, { recursive: true });
  writeFileSync(join(xdgDataDir, "orca-runtime.json"), "{}");
  assert.equal(resolveOrcaDataDir(undefined, { platform: "linux", home, env: {} }), xdgDataDir);

  // When no directory exists yet on Linux, falls back to ~/.orca.
  const freshHome = join(tempRoot, "fresh-linux-home");
  assert.equal(
    resolveOrcaDataDir(undefined, { platform: "linux", home: freshHome, env: {} }),
    join(freshHome, ".orca"),
  );
});

test("antigravityHome respects ANTIGRAVITY_APP_DATA_DIR and GEMINI_HOME", () => {
  const home = "/home/tester";
  assert.equal(
    antigravityHome({ home, env: {} }),
    join(home, ".gemini", "antigravity-cli"),
  );
  assert.equal(
    antigravityHome({ home, env: { GEMINI_HOME: "~/custom-gemini" } }),
    join(home, "custom-gemini", "antigravity-cli"),
  );
  assert.equal(
    antigravityHome({
      home,
      env: { GEMINI_HOME: "/ignored", ANTIGRAVITY_APP_DATA_DIR: "/mnt/data/agy" },
    }),
    "/mnt/data/agy",
  );
});
