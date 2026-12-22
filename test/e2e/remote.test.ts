import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";

import { Harness, missing, texts } from "./harness.ts";

const REMOTE = "https://github.com/example/alpha.git";

describe("T3 Code on another machine", { skip: missing }, () => {
  let app: Harness;
  let there: string;
  let here: string;
  let url: string;

  const run = (command: string, ...args: string[]) =>
    app.run(command, "--t3-url", url, "--yes", ...args);

  before(async () => {
    app = new Harness({ apart: true });
    // Two clones of one repository, at different places.
    there = app.repo("alpha", REMOTE, app.t3UserHome);
    here = app.repo("work/alpha", REMOTE);
    app.session("claude", there, "Fix login", ["Fix the login", "Fixed in auth.ts"]);
    await app.start();
    url = `http://127.0.0.1:${app.t3Port}`;
    const projectId = await app.t3.createProject("Alpha", there);
    await app.t3.importRecent({ id: projectId, root: there });
    for (const thread of await app.t3Threads()) await app.t3.activateThread(thread.id);
    await app.antigravityThread(projectId, there, "Unread", []);
    const nowhere = app.repo("only-there", undefined, app.t3UserHome);
    await app.t3.createProject("Only there", nowhere);
    await app.orca.addRepo(here, "Alpha", true);
  });

  after(() => app?.stop());

  test("asks for a pairing code first", () => {
    const { code, output } = run("to-orca");
    assert.equal(code, 1);
    assert.match(output, /not signed in/);
    assert.match(output, /t3 auth pairing create/);
  });

  test("copies the messages into the clone on this machine", async () => {
    const pairing = execFileSync("t3", ["auth", "pairing", "create", "--json"], {
      encoding: "utf8",
    });
    const { credential } = JSON.parse(pairing) as { credential: string };
    const { code, output } = run("to-orca", "--t3-code", credential);
    assert.equal(code, output.includes("✗") ? 1 : 0, output);
    assert.match(output, /T3 Code project has no known folder on this machine/);
    const chat = await app.chat("Fix login");
    assert.equal(chat.agent, "claude");
    assert.equal(chat.cwd, here);
    assert.equal(chat.open, true);
    assert.deepEqual(texts(await app.orca.messages(chat)), ["Fix the login", "Fixed in auth.ts"]);
    assert.equal((await app.orca.read()).repos.length, 1);
  });

  test("the sign-in is kept for later runs", () => {
    assert.match(run("to-orca", "--project", "alpha").output, /Nothing to do/);
  });

  test("copies Orca's conversations to the other machine", async () => {
    app.session("codex", here, "Explain", ["Explain the build", "It uses vite"], 30);
    const { code, output } = run("sync");
    assert.equal(code, 0, output);
    const thread = await app.t3Thread("Explain the build");
    assert.equal(thread.hasRuns, false);
    assert.deepEqual(texts(await app.t3.messages(thread.id)), ["Explain the build", "It uses vite"]);
  });

  test("both copies follow the original while nobody continues them", async () => {
    app.session("codex", here, "Explain", ["Explain the build", "It uses vite", "Why?", "Speed"]);
    const longer = ["Fix the login", "Fixed in auth.ts", "Add a test", "Added"];
    app.session("claude", there, "Fix login", longer);
    const project = (await app.t3.read({ natives: "none", cache: {} })).projects.find(
      (entry) => entry.root === there,
    )!;
    await app.t3.importRecent({ id: project.id, root: there });
    const { code, output } = run("sync");
    assert.equal(code, 0, output);

    const thread = await app.t3Thread("Explain the build");
    assert.equal((await app.t3.messages(thread.id)).length, 4);
    const chat = await app.chat("Fix login");
    assert.deepEqual(texts(await app.orca.messages({ ...chat, chatId: null })), longer);
    assert.match(run("sync").output, /Nothing to do/);
  });

  test("a copy somebody continued is never overwritten", async () => {
    const chat = await app.chat("Fix login");
    const lines = readFileSync(chat.file, "utf8").trim().split("\n");
    const last = lines.findLast((line) => line.includes('"type":"user"'))!;
    appendFileSync(chat.file, `${last.replace("Add a test", "Only said in Orca")}\n`);
    const longer = ["Fix the login", "Fixed in auth.ts", "Add a test", "Added", "More", "Done"];
    app.session("claude", there, "Fix login", longer);
    const { projects } = await app.t3.read({ natives: "none", cache: {} });
    await app.t3.importRecent(projects.find((entry) => entry.root === there)!);

    const { output } = run("sync");
    assert.match(output, /continued on both sides; each keeps its own version/);
    assert.match(readFileSync(chat.file, "utf8"), /Only said in Orca/);
  });

  test("no agent was started", () => assert.deepEqual(app.agentLaunches(), []));
});
