import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";

import {
  ManagedOrca,
  resolveManagedLaunch,
  stageManagedRuntime,
} from "../src/orca/managed.ts";
import { UserError } from "../src/util/misc.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "t2o-managed-")));
after(() => rmSync(root, { recursive: true, force: true }));

const DUMMY_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const STUB_ORCAD = `
const fs = require("node:fs");
const path = require("node:path");

const dir = path.dirname(fs.realpathSync(process.argv[1]));
const targetFile = path.join(dir, ".server-target");
const runtimeNodeFile = path.join(dir, ".runtime-node");
if (fs.existsSync(targetFile) || fs.existsSync(runtimeNodeFile)) {
  const sha = fs.readFileSync(runtimeNodeFile, "utf8").trim();
  const bundled = path.join(dir, "..", "runtimes", "node-" + sha, "bin", "node");
  if (!fs.existsSync(bundled)) {
    console.error("orcad: failed to launch: O [Error]: The bundled Orca runtime is missing");
    process.exit(78);
  }
  if (fs.realpathSync(process.execPath) !== fs.realpathSync(bundled)) {
    console.error("orcad: failed to launch: Start the Orca server with its bundled Node.js runtime");
    process.exit(78);
  }
}

const dataDir = process.env.ORCA_USER_DATA;
if (!dataDir || process.env.ORCA_USER_DATA_PATH !== dataDir) {
  console.error("orcad: missing ORCA_USER_DATA env");
  process.exit(2);
}

// Simulate runtime files written next to orcad.js (must stay in staged dir, never templateDir).
fs.writeFileSync(path.join(dir, ".orcad-pid"), String(process.pid));
fs.writeFileSync(path.join(dir, "orcad.log"), "started\\n");

fs.writeFileSync(
  path.join(dataDir, "orca-runtime.json"),
  JSON.stringify({
    runtimeId: "stub-runtime",
    pid: process.pid,
    authToken: "stub-token",
    args: process.argv.slice(2),
    stagedDir: dir,
    transports: [],
  }),
);

// Emit stderr after readiness to ensure draining stays healthy.
process.stderr.write("orcad: ready on loopback\\n");
const keepAlive = setInterval(() => {}, 10_000);
process.on("SIGTERM", () => {
  clearInterval(keepAlive);
  process.exit(0);
});
`;

describe("ManagedOrca staging, runtime resolution, and diagnostics", () => {
  test("stageManagedRuntime places orcad.js under <root>/orcad, symlinks sibling runtimes, and skips transient files", () => {
    const home = join(root, "stage-home");
    const remoteRoot = join(home, ".orca-remote");
    const slotDir = join(remoteRoot, "orcad-0.1.0+testslot0001");
    const nodeBinDir = join(remoteRoot, "runtimes", `node-${DUMMY_SHA}`, "bin");
    const stageRoot = join(root, "stage-root");
    mkdirSync(join(slotDir, "bin"), { recursive: true });
    mkdirSync(join(slotDir, "tmp"), { recursive: true });
    mkdirSync(nodeBinDir, { recursive: true });
    mkdirSync(stageRoot, { recursive: true });

    writeFileSync(join(slotDir, "orcad.js"), "// stub orcad\n");
    writeFileSync(join(slotDir, "orcad-server.js"), "// stub server\n");
    writeFileSync(join(slotDir, ".server-target"), "linux-x64-glibc\n");
    writeFileSync(join(slotDir, ".runtime-node"), `${DUMMY_SHA}\n`);
    writeFileSync(join(slotDir, "bin", "helper"), "#!/bin/sh\n", { mode: 0o755 });
    // Pre-existing transient runtime artifacts in templateDir must not be linked into staged dir.
    writeFileSync(join(slotDir, ".orcad-pid"), "99999\n");
    writeFileSync(join(slotDir, "orcad.log"), "prior-log\n");
    writeFileSync(join(slotDir, ".orcad-stop-request"), "stop\n");
    writeFileSync(join(slotDir, "tmp", "stale.tmp"), "stale\n");
    const bundledNode = join(nodeBinDir, "node");
    writeFileSync(bundledNode, "#!/bin/sh\n", { mode: 0o755 });

    const staged = stageManagedRuntime(stageRoot, slotDir);
    assert.equal(staged.runtimeDir, join(stageRoot, "orcad"));
    assert.equal(staged.binDir, join(stageRoot, "orcad", "bin"));
    assert.equal(staged.tempDir, join(stageRoot, "tmp"));
    assert.equal(staged.runtimesLink, join(stageRoot, "runtimes"));

    const stagedOrcad = join(staged.runtimeDir, "orcad.js");
    assert.equal(existsSync(stagedOrcad), true);
    assert.equal(lstatSync(stagedOrcad).isSymbolicLink(), false);
    assert.equal(existsSync(join(staged.runtimeDir, ".server-target")), true);
    assert.equal(existsSync(join(staged.runtimeDir, ".runtime-node")), true);
    assert.equal(existsSync(join(staged.binDir, "helper")), true);

    // Exact path lookup performed by orcad.js: dirname(realpathSync(argv[1]))/../runtimes/node-<sha>/bin/node.
    const resolvedFromOrcad = join(
      dirname(realpathSync(stagedOrcad)),
      "..",
      "runtimes",
      `node-${DUMMY_SHA}`,
      "bin",
      "node",
    );
    assert.equal(existsSync(resolvedFromOrcad), true);
    assert.equal(realpathSync(resolvedFromOrcad), realpathSync(bundledNode));

    // Transient runtime files from templateDir were not symlinked into staged runtimeDir.
    assert.equal(existsSync(join(staged.runtimeDir, ".orcad-pid")), false);
    assert.equal(existsSync(join(staged.runtimeDir, "orcad.log")), false);
    assert.equal(existsSync(join(staged.runtimeDir, ".orcad-stop-request")), false);
    assert.equal(existsSync(join(staged.runtimeDir, "tmp")), false);

    // Writing runtime artifacts into staged dir does not pollute original templateDir.
    writeFileSync(join(staged.runtimeDir, ".orcad-pid"), "12345\n");
    writeFileSync(join(staged.runtimeDir, "orcad.log"), "private-log\n");
    assert.equal(readFileSync(join(slotDir, ".orcad-pid"), "utf8"), "99999\n");
    assert.equal(readFileSync(join(slotDir, "orcad.log"), "utf8"), "prior-log\n");

    // Cleanup of stageRoot removes only symlinks/copies and preserves original templateDir and runtimes.
    rmSync(stageRoot, { recursive: true, force: true });
    assert.equal(existsSync(join(slotDir, "orcad.js")), true);
    assert.equal(existsSync(bundledNode), true);
    assert.equal(readFileSync(join(slotDir, "orcad.log"), "utf8"), "prior-log\n");
  });

  test(
    "ManagedOrca.start launches stub orcad.js with sibling bundled node, writes orca-runtime.json, and cleans up without polluting source",
    { skip: process.platform === "win32" },
    async () => {
      const home = join(root, "launch-ok-home");
      const remoteRoot = join(home, ".orca-remote");
      const slotDir = join(remoteRoot, "orcad-0.1.0+testslot0002");
      const nodeBinDir = join(remoteRoot, "runtimes", `node-${DUMMY_SHA}`, "bin");
      const profileDir = join(root, "launch-ok-profile");
      mkdirSync(slotDir, { recursive: true });
      mkdirSync(nodeBinDir, { recursive: true });
      mkdirSync(profileDir, { recursive: true });

      writeFileSync(join(slotDir, "orcad.js"), STUB_ORCAD);
      writeFileSync(join(slotDir, ".server-target"), "linux-x64-glibc\n");
      writeFileSync(join(slotDir, ".runtime-node"), `${DUMMY_SHA}\n`);
      const bundledNode = join(nodeBinDir, "node");
      symlinkSync(process.execPath, bundledNode);

      const managed = await ManagedOrca.start(
        profileDir,
        false,
        new AbortController().signal,
        {
          templateDir: slotDir,
          platform: "linux",
          home,
          timeoutMs: 10_000,
        },
      );
      try {
        const runtime = JSON.parse(readFileSync(join(profileDir, "orca-runtime.json"), "utf8")) as {
          pid: number;
          args: string[];
          stagedDir: string;
        };
        assert.equal(typeof runtime.pid, "number");
        assert.ok(runtime.args.includes("--port"));
        assert.ok(runtime.args.includes("0"));
        assert.ok(runtime.args.includes("--bind"));
        assert.ok(runtime.args.includes("127.0.0.1"));
        assert.ok(runtime.args.includes("--no-pairing"));
        assert.equal(runtime.stagedDir.endsWith("/orcad"), true);
        // Source slot directory must remain clean (no pid/log written into it).
        assert.equal(existsSync(join(slotDir, ".orcad-pid")), false);
        assert.equal(existsSync(join(slotDir, "orcad.log")), false);
      } finally {
        await managed.close();
      }
      // Original template slot and runtimes remain intact after close().
      assert.equal(existsSync(join(slotDir, "orcad.js")), true);
      assert.equal(existsSync(bundledNode), true);
    },
  );

  test("ManagedOrca.start surfaces exit code and stderr summary on early crash (exit 78)", async () => {
    const slotDir = join(root, "crash-78-slot");
    const profileDir = join(root, "crash-78-profile");
    mkdirSync(slotDir, { recursive: true });
    mkdirSync(profileDir, { recursive: true });

    // Intentionally omit sibling `runtimes/` so stub fails with exit 78 like headless Linux.
    writeFileSync(join(slotDir, "orcad.js"), STUB_ORCAD);
    writeFileSync(join(slotDir, ".server-target"), "linux-x64-glibc\n");
    writeFileSync(join(slotDir, ".runtime-node"), `${DUMMY_SHA}\n`);

    await assert.rejects(
      () =>
        ManagedOrca.start(profileDir, false, new AbortController().signal, {
          templateDir: slotDir,
          platform: "linux",
          home: join(root, "empty-home"),
          nodePath: process.execPath,
          timeoutMs: 5_000,
        }),
      (error: unknown) => {
        assert.ok(error instanceof UserError);
        assert.match(error.message, /exit 78/);
        assert.match(error.message, /The bundled Orca runtime is missing/);
        assert.equal(error.hint, "Check the profile and Orca logs.");
        return true;
      },
    );
  });

  test("ManagedOrca.start keeps a bounded rolling stderr tail on verbose crashes and reports timeout diagnostics", async () => {
    const noisySlot = join(root, "crash-noisy-slot");
    const noisyProfile = join(root, "crash-noisy-profile");
    mkdirSync(noisySlot, { recursive: true });
    mkdirSync(noisyProfile, { recursive: true });
    writeFileSync(
      join(noisySlot, "orcad.js"),
      `
process.stderr.write("LEADING_NOISE_MARKER\\n" + "x".repeat(8192) + "\\nFINAL_FAILURE_MARKER\\n");
process.exit(42);
`,
    );

    await assert.rejects(
      () =>
        ManagedOrca.start(noisyProfile, false, new AbortController().signal, {
          templateDir: noisySlot,
          platform: "linux",
          home: join(root, "empty-home"),
          nodePath: process.execPath,
          timeoutMs: 5_000,
        }),
      (error: unknown) => {
        assert.ok(error instanceof UserError);
        assert.match(error.message, /exit 42/);
        assert.match(error.message, /FINAL_FAILURE_MARKER/);
        assert.doesNotMatch(error.message, /LEADING_NOISE_MARKER/);
        return true;
      },
    );

    const slowSlot = join(root, "timeout-slot");
    const slowProfile = join(root, "timeout-profile");
    mkdirSync(slowSlot, { recursive: true });
    mkdirSync(slowProfile, { recursive: true });
    writeFileSync(
      join(slowSlot, "orcad.js"),
      `
process.stderr.write("waiting-for-lock-diagnostic\\n");
const timer = setInterval(() => {}, 10_000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
`,
    );

    await assert.rejects(
      () =>
        ManagedOrca.start(slowProfile, false, new AbortController().signal, {
          templateDir: slowSlot,
          platform: "linux",
          home: join(root, "empty-home"),
          nodePath: process.execPath,
          timeoutMs: 400,
        }),
      (error: unknown) => {
        assert.ok(error instanceof UserError);
        assert.match(error.message, /timed out waiting for orca-runtime\.json/);
        assert.match(error.message, /waiting-for-lock-diagnostic/);
        return true;
      },
    );
  });

  test(
    "resolveManagedLaunch preserves macOS sandbox-exec and Orca Agents.app paths with <root>/orcad staging",
    { skip: process.platform !== "darwin" },
    () => {
      const appContents = join(root, "MockOrca.app", "Contents");
      const macTemplate = join(appContents, "Resources", "orcad-template");
      const macRunnerDir = join(appContents, "Helpers", "Orca Agents.app", "Contents", "MacOS");
      const macBinDir = join(appContents, "MacOS");
      const stageRoot = join(root, "mac-stage-root");
      const profileDir = join(root, "mac-profile");
      for (const dir of [macTemplate, macRunnerDir, macBinDir, stageRoot, profileDir]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(join(macTemplate, "orcad.js"), "// mac orcad\n");
      const macRunner = join(macRunnerDir, "Orca Agents");
      writeFileSync(macRunner, "#!/bin/sh\n", { mode: 0o755 });
      const providerExec = join(macBinDir, "orca-provider-exec");
      writeFileSync(providerExec, "#!/bin/sh\n", { mode: 0o755 });

      const staged = stageManagedRuntime(stageRoot, macTemplate);
      assert.equal(staged.runtimesLink, null);

      const spec = resolveManagedLaunch({
        templateDir: macTemplate,
        profileDir,
        runtimeDir: staged.runtimeDir,
        sandboxRuntimeDir: stageRoot,
        platform: "darwin",
      });
      assert.equal(spec.sandboxed, true);
      assert.equal(spec.command, "/usr/bin/sandbox-exec");
      assert.equal(spec.providerExec, providerExec);
      assert.ok(spec.args.includes(`PROFILE=${realpathSync(profileDir)}`));
      assert.ok(spec.args.includes(`RUNTIME=${realpathSync(stageRoot)}`));
      assert.ok(spec.args.includes(macRunner));
      assert.ok(spec.args.includes(join(stageRoot, "orcad", "orcad.js")));
      assert.ok(spec.args.includes("--no-pairing"));

      // Omitting sandboxRuntimeDir keeps backwards-compatible RUNTIME=realpathSync(runtimeDir).
      const defaultSandbox = resolveManagedLaunch({
        templateDir: macTemplate,
        profileDir,
        runtimeDir: staged.runtimeDir,
        platform: "darwin",
      });
      assert.ok(defaultSandbox.args.includes(`RUNTIME=${realpathSync(staged.runtimeDir)}`));
    },
  );
});
