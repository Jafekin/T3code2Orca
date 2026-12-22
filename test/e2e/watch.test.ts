import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { Harness, missing } from "./harness.ts";

// Mostly waiting, so it has its own apps and runs beside the other files.
describe("sync --watch", { skip: missing }, () => {
  let app: Harness;

  before(async () => {
    app = new Harness();
    const root = app.repo("alpha");
    app.session("claude", root, "Fix login", ["Fix the login", "Fixed in auth.ts"]);
    await app.start();
    const id = await app.t3.createProject("Alpha", root);
    await app.t3.importRecent({ id, root });
    for (const thread of await app.t3Threads()) await app.t3.activateThread(thread.id);
  });

  after(() => app?.stop());

  test("follows changes, outlives a restart of Orca, and stops cleanly", async () => {
    const watcher = app.watch("sync", "--watch", "--interval", "10s", "--yes");
    try {
      await app.until("the first round", () => watcher.has(/Watching/));
      const busy = app.run("sync", "--yes");
      assert.equal(busy.code, 1);
      assert.match(busy.output, /Another t3code2orca run/);

      const { id } = await app.t3Thread("Fix login");
      await app.t3.renameThread(id, "Renamed while watching");
      await app.until("the new name", () => app.chat("Renamed while watching"));

      await app.stopOrca();
      await app.until("the notice", () => watcher.has(/Orca is not running/));
      await app.startOrca();
      await app.until("the return", () => watcher.has(/Connected again/));
      await app.t3.renameThread(id, "Fix login");
      await app.until("the old name", () => app.chat("Fix login"));
    } finally {
      assert.equal(await watcher.interrupt(), 0);
    }
    assert.equal(app.exists("tool", "run.lock"), false);
  });
});
