import assert from "node:assert/strict";
import { test } from "node:test";

import type { OrcaRepo, T3Project } from "../src/model.ts";
import { parseMap, PathMap } from "../src/pathmap.ts";
import {
  deepestContaining,
  joinInside,
  pathKey,
  relativeInside,
  samePath,
} from "../src/util/paths.ts";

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
