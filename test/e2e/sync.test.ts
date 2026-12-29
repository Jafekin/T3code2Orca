import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, describe, test } from "node:test";

import { OrcaApi } from "../../src/orca/api.ts";
import { Harness, missing, talk, texts } from "./harness.ts";

describe("T3 Code and Orca on one machine", { skip: missing }, () => {
  let app: Harness;
  let alpha: string;
  let beta: string;
  let feature: string;
  let cache: { id: string; threadId: string };

  const nothingToDo = (...args: string[]) => {
    const again = app.run(...args, "--yes");
    assert.match(again.output, /Nothing to do/);
  };

  before(async () => {
    app = new Harness();
    alpha = app.repo("alpha", "https://github.com/example/alpha.git");
    beta = app.repo("beta");
    feature = app.worktree(alpha, "feature-x");
    app.session("claude", alpha, "Fix login", ["Fix the login", "Fixed in auth.ts"]);
    app.session("codex", alpha, "Explain build", ["Explain the build", "It uses vite"]);
    app.session("claude", feature, "Feature X", ["Build feature X", "Built"]);
    await app.start();

    // T3 Code has alpha, with everything active, and one thread in its private Antigravity home.
    const projectId = await app.t3.createProject("Alpha", alpha);
    await app.t3.importRecent({ id: projectId, root: alpha });
    for (const thread of await app.t3Threads()) await app.t3.activateThread(thread.id);
    cache = await app.antigravityThread(projectId, alpha, "Design cache", ["Design it", "LRU"]);
    const { id } = await app.t3Thread("Feature X");
    await app.t3.pinThread(id, true);
    await app.t3.linkPullRequest(id, {
      host: "github.com",
      repository: "example/alpha",
      number: 42,
      url: "https://github.com/example/alpha/pull/42",
    });
  });

  after(() => app?.stop());

  test("a dry run changes nothing", async () => {
    const { code, output } = app.run("to-orca", "--dry-run");
    assert.equal(code, 0, output);
    assert.match(output, /open chat "Design cache" \(Antigravity, copied session\)/);
    assert.match(output, /nothing was changed/);
    assert.equal((await app.orca.read()).repos.length, 0);
    assert.equal(app.exists("tool"), false);
  });

  test("--json prints the plan for programs", () => {
    const { planned, notices, ...rest } = JSON.parse(app.run("to-orca", "--dry-run", "--json").output);
    assert.deepEqual(rest, { applied: false, skipped: {}, results: [], failed: 0 });
    assert.ok(Array.isArray(notices));
    assert.deepEqual(planned[0], { app: "Orca", group: "Alpha", text: `add project ${alpha}` });
    assert.equal(planned.length, 5, "the project and its four conversations");
  });

  test("without --yes and without a terminal nothing is applied", async () => {
    assert.match(app.run("to-orca").output, /Add --yes to apply/);
    assert.equal((await app.orca.read()).repos.length, 0);
  });

  test("moves projects, worktrees and conversations to Orca", async () => {
    const { code, output } = app.run("to-orca", "--yes");
    assert.equal(code, 0, output);

    const orca = await app.orca.read();
    assert.deepEqual(
      orca.repos.map(({ name, path, git }) => ({ name, path, git })),
      [{ name: "Alpha", path: alpha, git: true }],
    );
    const workspace = orca.workspaces.find((entry) => entry.path === feature);
    assert.ok(workspace);
    const { visible, name, pinned, pullRequest } = workspace;
    assert.deepEqual(
      { visible, name, pinned, pullRequest },
      { visible: true, name: "Feature X", pinned: true, pullRequest: 42 },
    );

    for (const [title, agent, words] of [
      ["Fix login", "claude", ["Fix the login", "Fixed in auth.ts"]],
      ["Explain the build", "codex", ["Explain the build", "It uses vite"]],
      ["Feature X", "claude", ["Build feature X", "Built"]],
      ["Design cache", "antigravity", ["Design it", "LRU"]],
    ] as const) {
      const chat = await app.chat(title);
      assert.equal(chat.agent, agent);
      assert.equal(chat.open, true, `${title} is open`);
      assert.deepEqual(texts(await app.orca.messages(chat)), words);
    }
  });

  test("no agent was started, and the sign-in to Antigravity stayed private", () => {
    assert.deepEqual(app.agentLaunches(), []);
    assert.equal(app.exists("home/.gemini/antigravity-cli/conversations", `${cache.id}.db`), true);
    assert.equal(app.exists("home/.gemini/antigravity-cli/antigravity-oauth-token"), false);
  });

  test("the sign-ins and the pairing it used are gone", async () => {
    const { devices } = await app.orca.connection.call<{ devices: unknown[] }>(
      "pairing.listDevices",
    );
    assert.deepEqual(devices, []);
    const sessions = execFileSync("t3", ["auth", "session", "list", "--json"], {
      encoding: "utf8",
    });
    // The harness has one of its own under the same label.
    assert.equal(sessions.match(/"label": ?"t3code2orca"/g)?.length, 1, sessions);
  });

  test("a second run finds nothing to do", () => nothingToDo("to-orca"));

  test("moves Orca's own projects and conversations to T3 Code", async () => {
    await app.orca.addRepo(beta, "Beta", true);
    app.session("codex", beta, "Refactor", ["Refactor beta", "Done"], 20);
    app.session("claude", beta, "Ancient", ["Old question", "Old answer"], 60 * 24 * 45);
    const { code, output } = app.run("to-t3", "--yes", "--since", "90d");
    assert.equal(code, 0, output);

    const refactor = await app.t3Thread("Refactor beta");
    assert.equal(refactor.driver, "codex");
    assert.ok(refactor.nativeId, "continues the same Codex session");
    assert.equal(refactor.settled, true, "it was not open in Orca");
    assert.deepEqual(texts(await app.t3.messages(refactor.id)), ["Refactor beta", "Done"]);

    // T3 Code imports 30 days by itself; older ones arrive as text.
    const ancient = await app.t3Thread("Ancient");
    assert.equal(ancient.nativeId, null);
    assert.deepEqual(texts(await app.t3.messages(ancient.id)), ["Old question", "Old answer"]);
    assert.deepEqual(app.agentLaunches(), []);
  });

  test("nothing is imported twice", () => {
    nothingToDo("to-t3", "--since", "90d");
    nothingToDo("sync");
  });

  test("status counts both apps and what is linked", () => {
    const { t3, orca, linked } = JSON.parse(app.run("status", "--json").output);
    assert.deepEqual([t3.projects, t3.threads], [2, 6]);
    assert.deepEqual([orca.projects, orca.sessions, orca.chats], [2, 6, 4]);
    assert.deepEqual(linked, { projects: 2, conversations: 6 });
    assert.match(app.run("status").output, /Linked +2 projects, 6 conversations/);
  });

  test("sync carries renames both ways", async () => {
    const login = await app.t3Thread("Fix login");
    await app.t3.renameThread(login.id, "Fix login for good");
    const build = await app.chat("Explain the build");
    await app.orca.renameChat(build.chatId!, "How the build works");
    const { code, output } = app.run("sync", "--yes", "--json");
    assert.equal(code, 0, output);
    const { applied, results, failed } = JSON.parse(output);
    assert.deepEqual([applied, failed], [true, 0]);
    const done = { group: "Updates", error: null, notes: [] };
    assert.deepEqual(results, [
      { app: "Orca", text: 'rename chat to "Fix login for good"', ...done },
      { app: "T3 Code", text: 'rename thread to "How the build works"', ...done },
    ]);
    await app.chat("Fix login for good");
    await app.t3Thread("How the build works");
    nothingToDo("sync");
  });

  test("when both sides renamed it, --prefer decides", async () => {
    const thread = await app.t3Thread("Fix login for good");
    const chat = await app.chat("Fix login for good");
    await app.t3.renameThread(thread.id, "T3 name");
    await app.orca.renameChat(chat.chatId!, "Orca name");
    assert.match(app.run("sync", "--yes", "--prefer", "skip").output, /both sides changed it/);
    await app.t3Thread("T3 name");
    await app.chat("Orca name");
    app.run("sync", "--yes", "--prefer", "orca");
    await app.t3Thread("Orca name");
    nothingToDo("sync");
  });

  test("sync brings along what was said since", async () => {
    // In a session both share, only T3 Code's view needs an update.
    app.session("codex", beta, "Refactor", ["Refactor beta", "Done", "Also tests", "Tests done"], 20);
    // T3 Code's private Antigravity conversation went on.
    const words = ["Design it", "LRU", "And a TTL?", "Ten minutes"];
    app.writeAntigravity(cache.id, alpha, words);
    const { code, output } = app.run("sync", "--yes");
    assert.equal(code, 0, output);
    const refactor = await app.t3Thread("Refactor beta");
    assert.equal((await app.t3.messages(refactor.id)).length, 4);
    // Orca's open chat catches up when it is continued; the session it continues has it all.
    const copy = await app.chat("Design cache");
    assert.deepEqual(texts(await app.orca.messages({ ...copy, chatId: null })), words);
    nothingToDo("sync");
  });

  test("T3 Code's import does not bring back a copy made for Orca", async () => {
    // A thread without a session Orca could share, so Orca gets its messages in a new one.
    const { projects } = await app.t3.read({ natives: "none", cache: {} });
    await app.t3.importText({
      source: { environmentId: "e2e", threadId: "only-text", handoffId: "1" },
      projectId: projects.find((entry) => entry.root === beta)!.id,
      title: "Only text",
      ...{ instanceId: "codex", model: "gpt-5.5", worktreePath: null, branch: null },
      messages: talk(["Only text here", "Indeed"], Date.now() - 60_000),
    });
    app.run("sync", "--yes");
    assert.equal((await app.chat("Only text")).open, true);
    // Something new to import makes T3 Code read all of the project's sessions.
    app.session("codex", beta, "Another", ["Another one", "Sure"], 5);
    assert.equal(app.run("sync", "--yes").code, 0);
    await app.t3Thread("Another one");
    await app.t3Thread("Only text");
    assert.equal((await app.t3Threads()).filter((thread) => /Only text/.test(thread.title)).length, 1);
    nothingToDo("sync");
  });

  test("a conversation deleted on one side stays on the other and does not come back", async () => {
    const { id } = await app.t3Thread("Refactor beta");
    await app.t3.deleteThread(id);
    nothingToDo("sync");
    await assert.rejects(app.t3Thread("Refactor beta"));
  });

  test("lost links are found again instead of copied twice", async () => {
    const before = await app.t3Threads();
    execFileSync("rm", ["-r", app.toolHome]);
    const { output } = app.run("sync", "--dry-run", "--since", "90d");
    assert.doesNotMatch(output, /Ancient|Design cache|Orca name/);
    assert.equal((await app.t3Threads()).length, before.length);
  });

  test("a chat opened without the pairing starts its agent, and that is noticed", async () => {
    assert.deepEqual(app.agentLaunches(), []);
    const { connection } = app.orca;
    const unpaired = Object.create(connection, { paired: { value: async () => connection } });
    const { workspaces } = await app.orca.read();
    const workspaceId = workspaces.find((entry) => entry.path === beta)!.id;
    const { id: session } = await app.chat("Refactor beta");
    await new OrcaApi(unpaired).openChat({ workspaceId, agent: "codex", session });
    await app.until("Codex", () => assert.notDeepEqual(app.agentLaunches(), []));
  });
});
