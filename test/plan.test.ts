import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type {
  Links,
  OrcaRepo,
  OrcaSession,
  OrcaSide,
  OrcaWorkspace,
  PullRequest,
  T3Project,
  T3Side,
  T3Thread,
  ThreadLink,
} from "../src/model.ts";
import { collectAntigravityWarnings } from "../src/main.ts";
import { PathMap } from "../src/pathmap.ts";
import {
  makePlan,
  type Direction,
  type FileFacts,
  type PlanOptions,
  type Step,
} from "../src/plan.ts";
import { formatPlan } from "../src/report.ts";

const NOW = Date.parse("2026-12-22T00:00:00Z");
const daysAgo = (days: number) => new Date(NOW - days * 86400e3).toISOString();

const project = (over: Partial<T3Project> = {}): T3Project => ({
  id: "p",
  title: "App",
  root: "/code/app",
  remoteKey: "github.com/me/app",
  archived: false,
  scratch: false,
  ...over,
});

const thread = (over: Partial<T3Thread> = {}): T3Thread => ({
  id: "t",
  projectId: "p",
  title: "Fix it",
  worktreePath: null,
  branch: null,
  driver: "claudeAgent",
  model: null,
  archived: false,
  settled: false,
  pinned: false,
  updatedAt: daysAgo(1),
  hasRuns: true,
  busy: false,
  subagent: false,
  empty: false,
  pullRequest: null,
  nativeId: "native",
  mixed: false,
  conversations: [],
  ...over,
});

const repo = (over: Partial<OrcaRepo> = {}): OrcaRepo => ({
  id: "r",
  name: "App",
  path: "/code/app",
  git: true,
  remoteKey: "github.com/me/app",
  ...over,
});

const workspace = (over: Partial<OrcaWorkspace> = {}): OrcaWorkspace => ({
  id: "w",
  repoId: "r",
  path: "/code/app",
  name: "main",
  autoNamed: true,
  main: true,
  visible: true,
  pinned: false,
  pullRequest: null,
  ...over,
});

const session = (over: Partial<OrcaSession> = {}): OrcaSession => ({
  agent: "claude",
  id: "native",
  title: "Fix it",
  named: false,
  cwd: "/code/app",
  branch: "main",
  model: null,
  updatedAt: daysAgo(1),
  file: "/sessions/native.jsonl",
  savedAt: daysAgo(1),
  messageCount: 2,
  chatId: null,
  open: false,
  busy: false,
  ...over,
});

const link = (over: Partial<ThreadLink> = {}): ThreadLink => ({
  t3: "t",
  agent: "claude",
  session: "native",
  kind: "shared",
  from: "t3",
  title: "Fix it",
  pinned: null,
  pullRequest: null,
  t3Seen: "",
  orcaSeen: "2",
  opened: true,
  ...over,
});

interface World {
  t3?: Partial<T3Side>;
  orca?: Partial<OrcaSide>;
  links?: Partial<Links>;
  options?: Partial<PlanOptions>;
  files?: Partial<FileFacts>;
  map?: PathMap;
  to?: Direction[];
}

function plan(world: World) {
  const t3 = { local: true, label: "t3", projects: [project()], threads: [], ...world.t3 };
  const orca = {
    ...{ label: "orca", repos: [repo()], workspaces: [workspace()], sessions: [] },
    agents: ["claude", "codex", "antigravity"],
    ...world.orca,
  };
  const links = { projects: [], threads: [], ...world.links };
  const directions = new Set<Direction>(world.to ?? ["t3-to-orca", "orca-to-t3"]);
  const { steps, skipped, notices } = makePlan(
    t3,
    orca,
    links,
    world.map ?? new PathMap([], t3.local),
    {
      directions,
      ...{ projects: [], since: null, sessionsSince: NOW - 30 * 86400e3, open: "active" },
      ...{ archived: false, prefer: "t3", textOnly: false, textAgent: "claude", now: NOW },
      ...world.options,
    },
    {
      canonical: (path) => path,
      folder: () => ({ exists: true, git: true }),
      privateStamp: () => null,
      untouched: () => true,
      textId: (id) => `text-${id}`,
      importedId: (entry) => `imported-${entry.id}`,
      chatBlocker: () => null,
      ...world.files,
    },
  );
  return { steps, links, skipped: [...skipped.keys()], notices };
}

const does = (steps: Step[]) => steps.map((step) => step.do);
const only = <K extends Step["do"]>(steps: Step[], what: K): Extract<Step, { do: K }> => {
  assert.deepEqual(does(steps), [what]);
  return steps[0] as Extract<Step, { do: K }>;
};

describe("projects", () => {
  test("are paired by folder and otherwise added", () => {
    assert.deepEqual(plan({}).steps, []);
    const { steps } = plan({ orca: { repos: [repo({ path: "/code/other" })] } });
    assert.deepEqual(does(steps), ["orca.addRepo", "t3.addProject"]);
  });

  test("on one machine, two clones of one repository stay two projects", () => {
    const { steps } = plan({ orca: { repos: [repo({ path: "/code/clone" })] }, to: ["t3-to-orca"] });
    only(steps, "orca.addRepo");
  });

  test("a project removed on one side is not brought back", () => {
    const projects = [{ t3: "p", orca: "gone", title: "App" }];
    const removed = plan({ orca: { repos: [], workspaces: [] }, links: { projects } });
    assert.deepEqual(removed.steps, []);
    assert.deepEqual(removed.skipped, ["project was removed from Orca"]);
  });

  test("asking for a removed project by name brings it back", () => {
    const projects = [{ t3: "p", orca: "gone", title: "App" }];
    const world = { orca: { repos: [], workspaces: [] }, links: { projects } };
    only(plan({ ...world, options: { projects: ["app"] } }).steps, "orca.addRepo");
  });

  test("a new name wins over the one both had", () => {
    const { links } = plan({});
    assert.deepEqual(links.projects, [{ t3: "p", orca: "r", title: "App" }]);
    const renamed = plan({ orca: { repos: [repo({ name: "New" })] }, links });
    assert.equal(only(renamed.steps, "t3.renameProject").title, "New");
  });

  test("--project takes a name or a folder", () => {
    const t3 = { projects: [project(), project({ id: "q", title: "Lib", root: "/code/lib" })] };
    const orca = { repos: [], workspaces: [] };
    for (const wanted of ["lib", "/code/lib/"]) {
      const { steps } = plan({ t3, orca, options: { projects: [wanted] } });
      assert.equal(only(steps, "orca.addRepo").project.id, "q");
    }
  });

  test("archived ones and an unused scratch folder are left alone", () => {
    const orca = { repos: [], workspaces: [] };
    const archived = plan({ t3: { projects: [project({ archived: true })] }, orca });
    assert.deepEqual(archived.steps, []);
    assert.ok(archived.notices.some((n) => /--archived/.test(n) && /App/.test(n)));
    assert.deepEqual(plan({ t3: { projects: [project({ scratch: true })] }, orca }).steps, []);
    // --archived brings archived T3 projects into scope.
    const included = plan({
      t3: { projects: [project({ archived: true })] },
      orca,
      options: { archived: true },
    });
    assert.equal(only(included.steps, "orca.addRepo").project.id, "p");
  });

  test("previously removed projects emit actionable restore notices", () => {
    const projects = [{ t3: "p", orca: "gone", title: "App" }];
    const removed = plan({ orca: { repos: [], workspaces: [] }, links: { projects } });
    assert.ok(removed.notices.some((n) => /--project "App"/.test(n)));
  });

  test("surfaces folder warnings (e.g. dubious ownership) on orca.addRepo and plan notices", () => {
    const res = plan({
      orca: { repos: [], workspaces: [] },
      files: { folder: () => ({ exists: true, git: false, warning: "safe.directory needed" }) },
    });
    const add = only(res.steps, "orca.addRepo");
    assert.equal(add.git, false);
    assert.equal(add.warning, "safe.directory needed");
    assert.deepEqual(res.notices, ["safe.directory needed"]);
  });
});

describe("T3 Code threads", () => {
  const add = (over: Partial<T3Thread>, world: World = {}) =>
    plan({ ...world, t3: { threads: [thread(over)], ...world.t3 } });

  test("share the agent's session when Orca lists it", () => {
    const step = only(add({}, { orca: { sessions: [session()] } }).steps, "orca.addThread");
    const { kind, session: id, listed, open } = step;
    assert.deepEqual({ kind, id, listed, open }, {
      ...{ kind: "shared", id: "native", listed: true, open: true },
    });
  });

  test("need nothing when they are finished and Orca lists them", () => {
    const { steps, links } = add({ settled: true }, { orca: { sessions: [session()] } });
    assert.deepEqual(steps, []);
    assert.equal(links.threads.length, 1);
  });

  test("are copied from T3 Code's private Antigravity home", () => {
    const { steps } = add({ driver: "antigravity" }, { files: { privateStamp: () => "1" } });
    const { kind, agent, session: id } = only(steps, "orca.addThread");
    assert.deepEqual({ kind, agent, id }, { kind: "copy", agent: "antigravity", id: "native" });
  });

  test("fall back from Antigravity to textAgent when agy is not installed in Orca", () => {
    const files = { privateStamp: () => "1" };
    // With Claude available, falls back to a readable Claude text session (no zombie copy).
    const fallback = add(
      { driver: "antigravity" },
      { orca: { agents: ["claude", "codex"] }, files },
    );
    const step = only(fallback.steps, "orca.addThread");
    assert.deepEqual([step.kind, step.agent, step.session], ["text", "claude", "text-t"]);

    // With no textAgent either, skips with a clear message instead of producing a zombie copy.
    const noFallback = add(
      { driver: "antigravity" },
      { orca: { agents: [] }, options: { textAgent: null }, files },
    );
    assert.deepEqual(noFallback.steps, []);
    assert.match(noFallback.skipped[0]!, /Antigravity \(agy\) is not installed/);
  });

  test("go as text when their agent's session is out of reach", () => {
    const cursor = only(add({ driver: "cursor" }).steps, "orca.addThread");
    assert.deepEqual([cursor.kind, cursor.agent, cursor.session], ["text", "claude", "text-t"]);
    const codex = only(add({ driver: "codex" }).steps, "orca.addThread");
    assert.equal(codex.agent, "codex", "its own agent, not the one for others");
    const nobody = add({ driver: "cursor" }, { options: { textAgent: null } });
    assert.deepEqual(nobody.steps, []);
    assert.match(nobody.skipped[0]!, /neither Claude nor Codex/);
  });

  test("stay in the history while Orca lacks their agent, and open once it has it", () => {
    const sessions = [session()];
    const lacking = add({}, { orca: { sessions, agents: [] } });
    assert.deepEqual(lacking.steps, []);
    assert.match(lacking.skipped[0]!, /Claude is not installed/);
    only(add({}, { orca: { sessions }, links: lacking.links }).steps, "orca.addThread");
  });

  test("that T3 Code imported from a copy made for Orca are not copied again", () => {
    const original = thread({ id: "t", driver: "cursor", nativeId: null, settled: true });
    const echo = thread({ id: "import:claudeAgent:text-t", nativeId: "text-t", hasRuns: false });
    const copy = session({ id: "text-t" });
    for (const threads of [
      [original, echo],
      [echo, original],
    ]) {
      const { steps, links } = plan({ t3: { threads }, orca: { sessions: [copy] } });
      assert.deepEqual(steps, []);
      assert.deepEqual(links.threads.map((entry) => entry.t3), ["t"]);
    }
  });

  test("wait while a turn runs", () => {
    const { steps, skipped } = add({ busy: true });
    assert.deepEqual(steps, []);
    assert.match(skipped[0]!, /running a turn/);
  });

  test("of subagents, archived, empty and older ones are left out", () => {
    for (const over of [
      { subagent: true },
      { archived: true },
      { empty: true, nativeId: null },
      { updatedAt: daysAgo(9) },
    ]) {
      const { steps } = add(over, { options: { since: NOW - 7 * 86400e3 } });
      assert.deepEqual(steps, [], JSON.stringify(over));
    }
    assert.equal(add({ archived: true }, { options: { archived: true } }).steps.length, 1);
  });

  test("fall back to the project when their worktree is gone", () => {
    const folder = (path: string) => ({ exists: path === "/code/app", git: true });
    const { steps } = add({ worktreePath: "/trees/x" }, { files: { folder } });
    const { path, worktree } = only(steps, "orca.addThread");
    assert.deepEqual({ path, worktree }, { path: "/code/app", worktree: null });
  });

  test("tell a worktree of their own from one they share", () => {
    const own = only(add({ worktreePath: "/trees/x" }).steps, "orca.addThread");
    assert.equal(own.worktree, "own");
    const threads = [
      thread({ worktreePath: "/trees/x" }),
      thread({ id: "u", nativeId: "other", worktreePath: "/trees/x" }),
    ];
    const { steps } = plan({ t3: { threads } });
    assert.deepEqual(
      steps.map((step) => step.do === "orca.addThread" && step.worktree),
      ["shared", "shared"],
    );
  });

  test("open once: a chat the user closed stays closed", () => {
    const closed = { sessions: [session({ chatId: "c" })] };
    assert.deepEqual(add({}, { orca: closed, links: { threads: [link()] } }).steps, []);
    const never = { links: { threads: [link({ opened: undefined })] } };
    const later = add({}, { orca: { sessions: [session()] }, ...never });
    only(later.steps, "orca.addThread");
  });

  test("stay in the history while Orca refuses chats of their agent", () => {
    const chatBlocker = (agent: string) => (agent === "antigravity" ? "agy uses an API key" : null);
    const files = { privateStamp: () => "1", chatBlocker };
    const first = only(add({ driver: "antigravity" }, { files }).steps, "orca.addThread");
    assert.deepEqual([first.kind, first.open], ["copy", false]);
    const copied = {
      orca: { sessions: [session({ agent: "antigravity" })] },
      links: { threads: [link({ agent: "antigravity", kind: "copy", opened: undefined })] },
    };
    const refused = add({ driver: "antigravity" }, { ...copied, files });
    assert.deepEqual(refused.steps, []);
    assert.deepEqual(refused.skipped, ["chat not opened in Orca: agy uses an API key"]);
    const fixed = add({ driver: "antigravity" }, copied);
    assert.equal(only(fixed.steps, "orca.addThread").open, true);
  });

  describe("that switched agents", () => {
    const mixed = (driver: string, over: Partial<T3Thread> = {}): Partial<T3Thread> => ({
      driver,
      mixed: true,
      conversations: [
        { driver: "pi", nativeId: "before" },
        { driver, nativeId: "native" },
      ],
      ...over,
    });

    test("go as text, since only T3 Code has all of their turns", () => {
      const sessions = [session(), session({ agent: "pi", id: "before" })];
      const step = only(add(mixed("claudeAgent"), { orca: { sessions } }).steps, "orca.addThread");
      const { kind, agent, session: id, listed, replaces } = step;
      assert.deepEqual(
        { kind, agent, id, listed, replaces },
        { kind: "text", agent: "claude", id: "text-t", listed: false, replaces: null },
      );
      // An Antigravity session is not copied, and Claude continues the text.
      const files = { privateStamp: () => "1" };
      const antigravity = only(add(mixed("antigravity"), { files }).steps, "orca.addThread");
      assert.deepEqual([antigravity.kind, antigravity.agent], ["text", "claude"]);
    });

    test("replace a copy made before, as long as it is not a chat", () => {
      const old = link({ agent: "antigravity", kind: "copy", opened: undefined, written: "w" });
      const world = { orca: { sessions: [session({ agent: "antigravity" })] } };
      const before = { ...world, links: { threads: [old] } };
      const step = only(add(mixed("antigravity"), before).steps, "orca.addThread");
      assert.deepEqual([step.kind, step.session, step.replaces], ["text", "text-t", old]);
      // A finished thread's copy in the history is replaced the same way.
      const settled = add(mixed("antigravity", { settled: true }), before);
      assert.equal(only(settled.steps, "orca.addThread").open, false);
      // A chat stays as it is.
      const chat = { orca: { sessions: [session({ chatId: "c" })] }, links: { threads: [link()] } };
      assert.deepEqual(add(mixed("claudeAgent"), chat).steps, []);
      // So does a text copy.
      const text = link({ kind: "text", session: "text-t", opened: undefined });
      const copied = { orca: { sessions: [session({ id: "text-t" })] }, links: { threads: [text] } };
      const again = only(add(mixed("claudeAgent"), copied).steps, "orca.addThread");
      assert.deepEqual([again.listed, again.replaces], [true, null]);
    });
  });
});

describe("Orca's conversations", () => {
  const add = (over: Partial<OrcaSession>, world: World = {}) =>
    plan({ ...world, orca: { sessions: [session(over)], ...world.orca } });

  test("that a T3 Code thread switched away from are not imported", () => {
    const conversations = [
      { driver: "codex", nativeId: "before" },
      { driver: "claudeAgent", nativeId: "native" },
    ];
    const threads = [thread({ mixed: true, conversations })];
    const sessions = [session({ agent: "codex", id: "before" })];
    const { steps } = plan({ t3: { threads }, orca: { sessions }, to: ["orca-to-t3"] });
    assert.deepEqual(steps, []);
  });

  test("of Claude, Codex and Pi go through T3 Code's own import", () => {
    const { sessions, extra } = only(add({}).steps, "t3.importRecent");
    assert.deepEqual([sessions.length, extra], [1, 0]);
  });

  test("of others, on another machine or on request go as text", () => {
    only(add({ agent: "antigravity" }).steps, "t3.addThread");
    only(add({}, { options: { textOnly: true } }).steps, "t3.addThread");
    const map = new PathMap([{ t3: "/srv/app", orca: "/code/app" }], false);
    const t3 = { local: false, projects: [project({ root: "/srv/app" })] };
    only(add({}, { t3, map }).steps, "t3.addThread");
  });

  test("that T3 Code's import no longer reaches go as text", () => {
    const old = { updatedAt: daysAgo(40), savedAt: daysAgo(40) };
    assert.deepEqual(add(old).steps, [], "older than the default 30 days");
    only(add(old, { options: { sessionsSince: 0 } }).steps, "t3.addThread");
  });

  test("announces what T3 Code's import brings along", () => {
    const sessions = [session(), session({ id: "older", updatedAt: daysAgo(20) })];
    const { steps } = plan({
      orca: { sessions },
      options: { sessionsSince: NOW - 7 * 86400e3 },
    });
    assert.equal(only(steps, "t3.importRecent").extra, 1);
  });

  test("outside any project, empty or running are left alone", () => {
    assert.deepEqual(add({ cwd: "/elsewhere" }).steps, []);
    assert.deepEqual(add({ cwd: null }).steps, []);
    assert.deepEqual(add({ messageCount: 0 }).steps, []);
    assert.match(add({ busy: true }).skipped[0]!, /running a turn in Orca/);
  });

  test("that T3 Code owns are not imported again, whatever thread holds them", () => {
    for (const over of [{ archived: true }, { subagent: true }, { projectId: "elsewhere" }]) {
      const { steps } = add({}, { t3: { threads: [thread(over)] }, to: ["orca-to-t3"] });
      assert.deepEqual(steps, [], JSON.stringify(over));
    }
  });

  test("carry their worktree over", () => {
    const tree = workspace({ id: "x", path: "/trees/x", main: false });
    const { steps } = add(
      { agent: "grok", cwd: "/trees/x/src" },
      { orca: { sessions: [session({ agent: "grok", cwd: "/trees/x/src" })], workspaces: [workspace(), tree] } },
    );
    assert.equal(only(steps, "t3.addThread").worktreePath, "/trees/x");
  });
});

describe("linked conversations", () => {
  const both = (
    t3: Partial<T3Thread>,
    orca: Partial<OrcaSession>,
    saved: Partial<ThreadLink> = {},
    world: World = {},
  ) =>
    plan({
      t3: { threads: [thread(t3)] },
      orca: { sessions: [session({ chatId: "c", open: true, ...orca })] },
      links: { threads: [link(saved)] },
      ...world,
    });

  test("the side that renamed it wins", () => {
    assert.equal(only(both({ title: "New" }, {}).steps, "orca.renameChat").title, "New");
    assert.equal(only(both({}, { title: "New" }).steps, "t3.renameThread").title, "New");
  });

  test("when both did, --prefer decides", () => {
    const titles = [{ title: "A" }, { title: "B" }] as const;
    only(both(...titles).steps, "orca.renameChat");
    only(both(...titles, {}, { options: { prefer: "orca" } }).steps, "t3.renameThread");
    const skipped = both(...titles, {}, { options: { prefer: "skip" } });
    assert.deepEqual(skipped.steps, []);
    assert.match(skipped.skipped[0]!, /both sides changed it/);
  });

  test("a migration never writes to the side it reads from", () => {
    assert.deepEqual(both({}, { title: "New" }, {}, { to: ["t3-to-orca"] }).steps, []);
  });

  test("a title Orca cut from the first prompt renames nothing", () => {
    assert.deepEqual(both({}, { title: "Please fix…", chatId: null }).steps, []);
  });

  test("news in a shared session update what T3 Code imported", () => {
    const { steps } = both({ hasRuns: false }, { messageCount: 4 });
    assert.equal(only(steps, "t3.importRecent").refresh.length, 1);
    const shared = both({ hasRuns: false }, { messageCount: 4 }, {
      history: { chatId: "c", seen: daysAgo(1), cursor: { epoch: "e", sequence: 2 } },
    }, { to: ["orca-to-t3"] });
    assert.equal(only(shared.steps, "t3.importRecent").refresh.length, 1);
    const continued = both({ hasRuns: true }, { messageCount: 4 });
    assert.deepEqual(continued.steps, [], "T3 Code reads the session itself when it goes on");
  });

  test("a copy follows its original until someone continues it", () => {
    const files = { privateStamp: () => "new" };
    const agy = { agent: "antigravity" };
    const saved = { ...agy, kind: "copy", t3Seen: "old" } as const;
    const t3 = { driver: "antigravity" };
    only(both(t3, agy, saved, { files }).steps, "orca.refresh");
    const goneOn = [
      both(t3, { ...agy, messageCount: 3 }, saved, { files }),
      both(t3, agy, saved, { files: { ...files, untouched: () => false } }),
    ];
    for (const { steps, skipped } of goneOn) {
      assert.deepEqual(steps, []);
      assert.match(skipped[0]!, /continued on both sides/);
    }
  });

  test("a text copy in T3 Code is replaced only before its first turn", () => {
    const saved = { kind: "text", from: "orca", session: "other", agent: "grok" } as const;
    const orca = { id: "other", agent: "grok", messageCount: 4 };
    const fresh = only(both({ hasRuns: false }, orca, saved).steps, "t3.addThread");
    assert.equal(fresh.replaces?.t3, "t");
    assert.match(both({ hasRuns: true }, orca, saved).skipped[0]!, /continued on both sides/);
  });

  test("what one side deleted stays on the other", () => {
    const links = { threads: [link()] };
    assert.deepEqual(plan({ t3: { threads: [thread()] }, links }).steps, []);
    assert.deepEqual(plan({ orca: { sessions: [session()] }, links }).steps, []);
  });
});

describe("a worktree with a single thread", () => {
  const pullRequest: PullRequest = {
    ...{ host: "github.com", repository: "me/app", number: 7 },
    url: "https://github.com/me/app/pull/7",
  };
  const at = (
    t3: Partial<T3Thread>,
    orca: Partial<OrcaWorkspace>,
    saved: Partial<ThreadLink> = {},
  ) =>
    plan({
      t3: { threads: [thread({ worktreePath: "/trees/x", ...t3 })] },
      orca: {
        sessions: [session({ chatId: "c", cwd: "/trees/x" })],
        workspaces: [workspace(), workspace({ id: "x", path: "/trees/x", main: false, ...orca })],
      },
      links: { threads: [link(saved)] },
    }).steps;

  test("shares its pin", () => {
    assert.equal(only(at({ pinned: true }, {}), "orca.updateWorkspace").pinned, true);
    assert.equal(only(at({}, { pinned: true }), "t3.pinThread").pinned, true);
    const unpinned = at({ pinned: true }, { pinned: false }, { pinned: true });
    assert.equal(only(unpinned, "t3.pinThread").pinned, false);
  });

  test("shares its pull request", () => {
    assert.equal(only(at({ pullRequest }, {}), "orca.updateWorkspace").pullRequest, 7);
    const linked = only(at({}, { pullRequest: 7 }), "t3.linkPullRequest");
    assert.deepEqual(linked.pullRequest, pullRequest);
    assert.deepEqual(at({ pullRequest }, { pullRequest: 7 }), []);
  });

  test("keeps a merge request of another host to itself", () => {
    const other = { ...pullRequest, host: "gitlab.com" };
    assert.deepEqual(at({ pullRequest: other }, {}), []);
  });
});

test("finds links again that an earlier run made", () => {
  const { links, steps } = plan({
    t3: {
      threads: [
        thread({ id: "t", driver: "cursor", nativeId: null }),
        thread({ id: "imported-old", driver: "codex", nativeId: null, hasRuns: false }),
      ],
    },
    orca: {
      sessions: [
        session({ id: "text-t", chatId: "c" }),
        session({ id: "old", agent: "grok", chatId: "d" }),
      ],
    },
  });
  assert.deepEqual(steps, []);
  assert.deepEqual(
    links.threads.map(({ t3, session: id, kind, from }) => [t3, id, kind, from]),
    [
      ["t", "text-t", "text", "t3"],
      ["imported-old", "old", "text", "orca"],
    ],
  );
});

describe("per-chat native history", () => {
  const options = { nativeHistory: true };
  const to: Direction[] = ["t3-to-orca"];
  const runs = ["codex", "claudeAgent"].map((driver, i) => ({
    id: "run" + i, driver, instanceId: driver, ordinal: i + 1, session: i,
    model: "model" + i, effort: "high", status: "completed",
  }));
  const mixed = thread({ runs, mixed: true,
    conversations: [{ driver: "codex", nativeId: "before" }, { driver: "claudeAgent", nativeId: "native" }] });
  const history = { chatId: "chat", seen: "", cursor: { epoch: "e", sequence: 2 } };

  test("link an unchanged side chat once its busy parent arrives, in either shell order", () => {
    const fork = { parentThreadId: "main", sideChat: true, sourceRunId: "turn", sourceOrdinal: 1 };
    const parent = thread({ id: "main", nativeId: "other", runs, title: "Parent" });
    const child = { ...mixed, fork };
    const pending = link({ chatId: "chat", history: { ...history, seen: child.updatedAt },
      fork: { ...fork, chatId: "chat", workspaceId: "w", childBoundary: { kind: "start" }, inheritedMessages: 0 } });
    const sessions = [session({ chatId: "chat", journalRevision: "e:2" }), session({ id: "other" })];
    const withThreads = (threads: T3Thread[], saved: ThreadLink = pending) =>
      plan({ options, to, t3: { threads }, orca: { sessions }, links: { threads: [structuredClone(saved)] } });
    assert.deepEqual(withThreads([child]).steps, []);
    assert.deepEqual(withThreads([child, { ...parent, busy: true }]).steps, []);
    for (const threads of [[parent, child], [child, parent]]) {
      const { steps } = withThreads(threads);
      assert.deepEqual(does(steps), ["orca.addThread", "orca.history", "orca.history"]);
      const last = steps.at(-1);
      assert.ok(last?.do === "orca.history");
      assert.equal(last.thread.id, "t");
    }
    const backfill = withThreads([child], { ...pending, fork: undefined });
    only(backfill.steps, "orca.history");
    const continued = withThreads([child], { ...pending, fork: undefined,
      history: { ...history, cursor: { epoch: "changed", sequence: 2 } } });
    assert.deepEqual(continued.steps, []);
  });

  test("an already paired side chat stays closed when no history changed", () => {
    const fork = { parentThreadId: "parent", sideChat: true, sourceRunId: null };
    const child = link({ chatId: "chat", history: { ...history, seen: mixed.updatedAt },
      fork: { ...fork, chatId: "chat", workspaceId: "w", parentChatId: "other",
        childBoundary: { kind: "start" }, inheritedMessages: 0 } });
    const parent = link({ t3: "parent", chatId: "other", session: "other",
      history: { ...history, chatId: "other", seen: mixed.updatedAt } });
    const sessions = [session({ chatId: "chat" }), session({ id: "other", chatId: "other" })];
    const result = plan({ options, to, t3: { threads: [{ ...mixed, fork }] }, orca: { sessions },
      links: { threads: [child, parent] } });
    assert.deepEqual(result.steps, []);
  });

  test("one resumable chat carries the whole thread, even in closed Session History", () => {
    for (const settled of [true, false]) {
      const t3 = { threads: [{ ...mixed, settled }] };
      const orca = { sessions: [session(), session({ agent: "codex", id: "before" })] };
      const { steps, links } = plan({ to, t3, orca, options });
      assert.deepEqual(does(steps), ["orca.addThread", "orca.history"]);
      const add = steps[0]!;
      assert.ok(add.do === "orca.addThread");
      assert.deepEqual([add.open, add.nativeHistory, add.agent, add.kind], [!settled, true, "claude", "shared"]);
      assert.equal(links.threads.length, 1);
      assert.equal(links.threads[0]?.session, "native");
    }
  });

  test("recover a welcome import with no T3 runs and look up only its selected Codex file", () => {
    const imported = thread({ id: "import:codex:native", hasRuns: false, runs: [], driver: "codex" });
    const orca = { sessions: [session({ agent: "codex" })] };
    const { steps, links } = plan({ to, t3: { threads: [imported] }, orca, options });
    assert.deepEqual(does(steps), ["orca.addThread", "orca.history"]);
    assert.equal(links.threads[0]?.from, "t3");
    assert.equal(links.threads[0]?.sourceFile, orca.sessions[0]!.file);
  });

  test("retry an interrupted write without opening a tab again or touching a used chat", () => {
    const pending = (change: Partial<OrcaSession>, over: Partial<T3Thread> = {}, seen = "") =>
      plan({ options, to, t3: { threads: [{ ...mixed, ...over }] },
        orca: { sessions: [session({ chatId: "chat", journalRevision: "e:2", ...change })] },
        links: { threads: [link({ chatId: "chat", history: { ...history, seen } })] } });
    only(pending({}).steps, "orca.history");
    assert.deepEqual(pending({}, {}, mixed.updatedAt).steps, []);
    for (const change of [{ chatId: "elsewhere" }, { busy: true }, { journalRevision: "e:3" },
      { journalRevision: "changed:2" }, { historyUnavailable: true }]) {
      assert.deepEqual(pending(change).steps, []);
    }
    assert.deepEqual(pending({}, { busy: true }).steps, []);
    assert.deepEqual(pending({}, { driver: "codex", nativeId: "before", title: "Changed" }).steps, []);
  });

  test("a pre-existing native chat is left alone, including after the tool loses its links", () => {
    const orca = { sessions: [session({ chatId: "held" })] };
    const result = plan({ to, t3: { threads: [mixed] }, orca, options });
    assert.deepEqual(result.steps, []);
    assert.match(result.skipped[0]!, /already belongs/);
  });

  test("a copied session and its journal advance in one offline job, never in a portable sync", () => {
    const agy = "antigravity";
    const current = thread({ driver: agy, runs: [{ ...runs[0]!, driver: agy, completedAt: daysAgo(1) }] });
    const replan = (nativeHistory: boolean, untouched = true, stamp: string | null = "new") => plan({
      options: { nativeHistory }, to: nativeHistory ? to : undefined,
      t3: { threads: [current] },
      orca: { sessions: [session({ agent: agy, chatId: "chat", journalRevision: "e:2" })] },
      links: { threads: [link({ kind: "copy", agent: agy, written: "owned", t3Seen: "old",
        chatId: "chat", history: { ...history, seen: current.updatedAt } })] },
      files: { privateStamp: () => stamp, untouched: () => untouched },
    });
    const normal = replan(false);
    assert.deepEqual(normal.steps, []);
    assert.match(normal.skipped[0]!, /--native-history/);
    assert.deepEqual(replan(true, false).steps, []);
    assert.deepEqual(replan(true, true, null).steps, []);
    assert.deepEqual(replan(true, true, "old").steps, []);
    const update = only(replan(true).steps, "orca.history");
    assert.equal(update.refreshPath, "/code/app");
  });

  test("the Pi path and its UUID keep one chat, even when it is a relocated copy", () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const saved = link({ agent: "pi", session: id, kind: "relocated", chatId: "chat", history,
      file: "/owned", written: "stamp" });
    const orca = { sessions: [session({ agent: "pi", id: "/new/time_" + id + ".jsonl", chatId: "chat" })] };
    const t3 = { threads: [thread({ driver: "pi", runs, nativeId: "/old/original" })] };
    const { steps } = plan({ options, to, t3, orca, links: { threads: [saved] } });
    only(steps, "orca.history");
    assert.equal(saved.kind, "relocated");
    assert.equal(saved.written, "stamp");
    assert.equal(saved.history, history);
  });

  test("a mapped Pi directory gets its own copy, ordinary sessions keep their id", () => {
    const old = "/old/app";
    const map = new PathMap([{ t3: old, orca: "/code/app" }], true);
    const t3 = { projects: [project({ root: old })], threads: [thread({ driver: "pi", runs })] };
    const orca = { agents: ["pi"], sessions: [session({ agent: "pi", cwd: old })] };
    const { steps } = plan({ t3, orca, map, to, options });
    const add = steps[0]!;
    assert.ok(add.do === "orca.addThread");
    assert.equal(add.kind, "relocated");
    assert.equal(add.path, "/code/app");
    assert.equal(add.sourceFile, orca.sessions[0]!.file);
    assert.notEqual(add.session, "native");
  });
});

describe("multi-harness Orca imports", () => {
  const to: Direction[] = ["orca-to-t3"];
  const changed = session({ agent: "codex", id: "new", chatId: "chat", aliases: ["claude:old"],
    switches: [{ fromAgent: "claude", toAgent: "codex", toModel: "test" }], journalRevision: "e:4" });

  test("do not import other handles, or let a project scan bring the partial files back", () => {
    const sessions = [changed, session({ id: "old" }), session({ id: "another" })];
    const { steps } = plan({ to, orca: { sessions } });
    assert.deepEqual(does(steps), ["t3.addThread", "t3.addThread"]);
    assert.deepEqual(steps.map((s) => s.do === "t3.addThread" && s.session.id), ["new", "another"]);
  });

  test("a changed chat id association updates its existing copy and reserves the old handle", () => {
    const saved = link({ kind: "text", from: "orca", chatId: "chat", session: "old" });
    const t3 = { threads: [thread({ hasRuns: false, nativeId: null })] };
    const orca = { sessions: [changed, session({ id: "old" })] };
    const { steps } = plan({ to, t3, orca, links: { threads: [saved] } });
    const add = only(steps, "t3.addThread");
    assert.equal(add.replaces, saved);
    assert.equal(saved.session, "new");
    assert.deepEqual(saved.aliases, ["claude:old"]);
  });

  test("an unreadable journal cannot be substituted with only the final provider file", () => {
    const sessions = [session({ chatId: "chat", historyUnavailable: true }), session({ id: "other" })];
    const { steps, skipped } = plan({ to, orca: { sessions } });
    assert.equal(only(steps, "t3.addThread").session.id, "other");
    assert.match(skipped[0]!, /could not be read completely/);
  });
});

test("other messages next to a T3 mixed session cannot trigger a scan of earlier providers", () => {
  const t3 = { threads: [thread({ mixed: true, conversations: [
    { driver: "codex", nativeId: "previous" }, { driver: "claudeAgent", nativeId: "native" },
  ] })] };
  const orca = { sessions: [session(), session({ agent: "codex", id: "previous" }), session({ id: "other" })] };
  const { steps } = plan({ to: ["orca-to-t3"], orca, t3 });
  assert.equal(only(steps, "t3.addThread").session.id, "other");
});

describe("v0.2.1 self-healing and Notes display", () => {
  const to: Direction[] = ["t3-to-orca"];

  test("renders Notes and Antigravity preflight warnings even when plan has no steps (Nothing to do.)", () => {
    const t3Side: T3Side = {
      local: true,
      label: "t3",
      projects: [project()],
      threads: [thread({ driver: "antigravity", settled: true })],
    };
    const orcaSide: OrcaSide = {
      label: "orca",
      repos: [repo()],
      workspaces: [workspace()],
      sessions: [session({ agent: "antigravity", chatId: "c1" })],
      agents: ["claude", "codex"],
    };
    const savedLinks: Links = {
      projects: [{ t3: "p", orca: "r", title: "App" }],
      threads: [link({ agent: "antigravity", kind: "copy", chatId: "c1", opened: true })],
    };
    const map = new PathMap([], true);
    const built = makePlan(
      t3Side,
      orcaSide,
      savedLinks,
      map,
      {
        directions: new Set(to),
        projects: [],
        since: null,
        sessionsSince: NOW - 30 * 86400e3,
        open: "active",
        archived: false,
        prefer: "t3",
        textOnly: false,
        textAgent: "claude",
        now: NOW,
      },
      {
        canonical: (p) => p,
        folder: () => ({ exists: true, git: true }),
        privateStamp: () => "1",
        untouched: () => true,
        textId: (id) => `text-${id}`,
        importedId: (entry) => `imported-${entry.id}`,
        chatBlocker: () => null,
      },
    );
    assert.deepEqual(built.steps, []);
    const warnings = collectAntigravityWarnings(built, t3Side, orcaSide, savedLinks, map);
    assert.ok(warnings.length > 0);
    built.notices.push(...warnings);
    const formatted = formatPlan(built, false);
    assert.match(formatted, /Notes/);
    assert.match(formatted, /Antigravity CLI \(agy\) is not installed/);
  });

  test("repairs persisted title: null dirty links (missing target, unopened session, and open chat) idempotently", () => {
    // 1. Half-committed dirty link whose target session is missing from Orca -> replaces cleanly.
    const dirtyMissing = link({ title: null, opened: undefined, chatId: undefined });
    const healMissing = plan({
      to,
      t3: { threads: [thread({ settled: true })] },
      orca: { sessions: [] },
      links: { threads: [dirtyMissing] },
    });
    const addMissing = only(healMissing.steps, "orca.addThread");
    assert.equal(addMissing.replaces, dirtyMissing);

    // 2. Half-committed dirty link whose target session exists without chat -> finalizes cleanly.
    const dirtyUnopened = link({ title: null, opened: undefined, chatId: undefined });
    const healUnopened = plan({
      to,
      t3: { threads: [thread({ settled: true })] },
      orca: { sessions: [session({ chatId: null })] },
      links: { threads: [dirtyUnopened] },
    });
    const addUnopened = only(healUnopened.steps, "orca.addThread");
    assert.equal(addUnopened.listed, true);
    assert.equal(addUnopened.open, false);

    // 3. Half-committed dirty link with existing chatId -> renames chat to persist title.
    const dirtyChat = link({ title: null, opened: true, chatId: "c1" });
    const healChat = plan({
      to,
      t3: { threads: [thread({ title: "Fix it" })] },
      orca: { sessions: [session({ chatId: "c1", title: "Fix it" })] },
      links: { threads: [dirtyChat] },
    });
    assert.equal(only(healChat.steps, "orca.renameChat").title, "Fix it");

    // 4. Once healed (`title` set), a repeat run is completely idempotent (0 steps).
    const clean = link({ title: "Fix it", opened: true, chatId: "c1" });
    const repeat = plan({
      to,
      t3: { threads: [thread({ title: "Fix it" })] },
      orca: { sessions: [session({ chatId: "c1", title: "Fix it" })] },
      links: { threads: [clean] },
    });
    assert.deepEqual(repeat.steps, []);
  });

  test("incrementally refreshes polluted already-linked Antigravity copies and is idempotent afterward", () => {
    const agyThread = thread({ driver: "antigravity", settled: true });
    const agySession = session({ agent: "antigravity", chatId: null });
    const saved = link({
      agent: "antigravity",
      kind: "copy",
      opened: undefined,
      written: "copy-stamp",
      t3Seen: "src-stamp",
      orcaSeen: "2",
    });

    const polluted = plan({
      to,
      t3: { threads: [agyThread] },
      orca: { sessions: [agySession], agents: ["antigravity", "claude"] },
      links: { threads: [structuredClone(saved)] },
      files: {
        privateStamp: () => "src-stamp",
        untouched: () => true,
        pollutedCopy: () => true,
      },
    });
    assert.equal(only(polluted.steps, "orca.refresh").thread.id, "t");

    // After sanitization, pollutedCopy returns false => repeat run plans nothing.
    const clean = plan({
      to,
      t3: { threads: [agyThread] },
      orca: { sessions: [agySession], agents: ["antigravity", "claude"] },
      links: { threads: [structuredClone(saved)] },
      files: {
        privateStamp: () => "src-stamp",
        untouched: () => true,
        pollutedCopy: () => false,
      },
    });
    assert.deepEqual(clean.steps, []);
  });

  test("downgrades existing zombie Antigravity copies to textAgent when agy is unavailable (or notices if none)", () => {
    const agyThread = thread({ driver: "antigravity", settled: true });
    const agySession = session({ agent: "antigravity", chatId: null });
    const zombie = link({
      agent: "antigravity",
      kind: "copy",
      opened: undefined,
      chatId: undefined,
      written: "copy-stamp",
    });

    // With textAgent (claude) available -> replaces zombie copy with readable claude text copy.
    const healed = plan({
      to,
      t3: { threads: [agyThread] },
      orca: { sessions: [agySession], agents: ["claude", "codex"] },
      links: { threads: [zombie] },
      options: { textAgent: "claude" },
    });
    const step = only(healed.steps, "orca.addThread");
    assert.deepEqual([step.kind, step.agent, step.session, step.replaces], ["text", "claude", "text-t", zombie]);

    // After replacement with claude text link -> repeat run is idempotent.
    const repeat = plan({
      to,
      t3: { threads: [agyThread] },
      orca: { sessions: [session({ agent: "claude", id: "text-t", chatId: null })], agents: ["claude", "codex"] },
      links: { threads: [link({ agent: "claude", kind: "text", session: "text-t", opened: undefined })] },
      options: { textAgent: "claude" },
    });
    assert.deepEqual(repeat.steps, []);

    // With neither agy nor textAgent -> emits actionable notice instead of silently pretending nothing is wrong.
    const noFallback = plan({
      to,
      t3: { threads: [agyThread] },
      orca: { sessions: [agySession], agents: [] },
      links: { threads: [structuredClone(zombie)] },
      options: { textAgent: null },
    });
    assert.deepEqual(noFallback.steps, []);
    assert.ok(noFallback.notices.some((n) => /Antigravity CLI \(agy\) is not installed/.test(n)));
  });

  test("--native-history backfills empty-DB links and untouched v0.2.1 chats (including side chats) idempotently", () => {
    const runs = [{
      id: "run-1", ordinal: 1, driver: "claudeAgent", instanceId: "claude",
      model: "claude-sonnet", effort: null, session: 0, status: "completed",
      startedAt: daysAgo(2), completedAt: daysAgo(1),
    }];
    const parentThread = thread({ id: "t-parent", nativeId: "n-parent", title: "Parent", runs });
    const sideThread = thread({
      id: "t-side", nativeId: "n-side", title: "Side", runs,
      fork: { parentThreadId: "t-parent", sideChat: true, sourceRunId: "run-1", sourceOrdinal: 1 },
    });

    // Case A: linux-host-a scenario — links exist with opened: true, but agent-session-domain.db has 0 rows (chatId: null).
    const emptyDbLink = link({ t3: "t-parent", session: "n-parent", opened: true, chatId: "stale-id" });
    const emptyDbPlan = plan({
      to,
      options: { nativeHistory: true },
      t3: { threads: [parentThread] },
      orca: { sessions: [session({ id: "n-parent", chatId: null })] },
      links: { threads: [emptyDbLink] },
    });
    assert.deepEqual(does(emptyDbPlan.steps), ["orca.addThread", "orca.history"]);
    const adoptStep = emptyDbPlan.steps[0]!;
    assert.ok(adoptStep.do === "orca.addThread");
    assert.equal(adoptStep.listed, true);
    assert.equal(adoptStep.nativeHistory, true);
    assert.equal(adoptStep.open, false);

    // Case B: linux-host-b scenario — v0.2.1 created untouched Orca chats without link.history (parent + side chat).
    const parentV021 = link({ t3: "t-parent", session: "n-parent", title: "Parent", chatId: "chat-p", opened: true });
    const sideV021 = link({ t3: "t-side", session: "n-side", title: "Side", chatId: "chat-s", opened: true });
    const backfillPlan = plan({
      to,
      options: { nativeHistory: true },
      t3: { threads: [parentThread, sideThread] },
      orca: {
        sessions: [
          session({ id: "n-parent", title: "Parent", chatId: "chat-p", journalRevision: "ep-1:2" }),
          session({ id: "n-side", title: "Side", chatId: "chat-s", journalRevision: "ep-2:2" }),
        ],
      },
      links: { threads: [parentV021, sideV021] },
      files: { canBackfillHistory: () => true },
    });
    assert.deepEqual(does(backfillPlan.steps), ["orca.history", "orca.history"]);
    assert.ok(backfillPlan.steps[0]!.do === "orca.history" && backfillPlan.steps[0]!.backfill?.chatId === "chat-p");
    assert.ok(backfillPlan.steps[1]!.do === "orca.history" && backfillPlan.steps[1]!.backfill?.chatId === "chat-s");

    // Once history + fork are installed, a repeat run is completely idempotent (0 steps).
    const afterBackfill = plan({
      to,
      options: { nativeHistory: true },
      t3: { threads: [parentThread, sideThread] },
      orca: {
        sessions: [
          session({ id: "n-parent", title: "Parent", chatId: "chat-p", journalRevision: "ep-1:4" }),
          session({ id: "n-side", title: "Side", chatId: "chat-s", journalRevision: "ep-2:4" }),
        ],
      },
      links: {
        threads: [
          link({
            t3: "t-parent", session: "n-parent", title: "Parent", chatId: "chat-p", opened: true,
            history: { chatId: "chat-p", source: "claude:n-parent", seen: parentThread.updatedAt, cursor: { epoch: "ep-1", sequence: 4 } },
          }),
          link({
            t3: "t-side", session: "n-side", title: "Side", chatId: "chat-s", opened: true,
            history: { chatId: "chat-s", source: "claude:n-side", seen: sideThread.updatedAt, cursor: { epoch: "ep-2", sequence: 4 } },
            fork: {
              ...sideThread.fork!, chatId: "chat-s", workspaceId: "w",
              parentChatId: "chat-p", parentWorkspaceId: "w",
              sourceItemId: "item-1", sourceMessage: 2,
              inheritedMessages: 0, childBoundary: { kind: "start" },
            },
          }),
        ],
      },
    });
    assert.deepEqual(afterBackfill.steps, []);

    // A chat that already has user activity in Orca is skipped cleanly instead of failing apply.
    const usedPlan = plan({
      to,
      options: { nativeHistory: true },
      t3: { threads: [parentThread] },
      orca: { sessions: [session({ id: "n-parent", title: "Parent", chatId: "chat-p", journalRevision: "ep-1:2" })] },
      links: { threads: [link({ t3: "t-parent", session: "n-parent", title: "Parent", chatId: "chat-p", opened: true })] },
      files: { canBackfillHistory: () => false },
    });
    assert.deepEqual(usedPlan.steps, []);
    assert.ok(usedPlan.skipped.some((reason) => /user activity/.test(reason)));
  });
});
