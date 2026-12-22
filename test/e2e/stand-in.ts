// Plays an agent CLI: `node stand-in.ts <name> <log> <arguments>`. It knows its version, writes down
// what else it is started for, and never runs a conversation.

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const VERSIONS: Record<string, string> = {
  claude: "2.1.354 (Claude Code)",
  codex: "codex-cli 0.162.1",
  agy: "1.5.22",
};

const [name = "", log = "", ...args] = process.argv.slice(2);
const writeDown = (what: string): void => appendFileSync(log, `${name} ${what}\n`);

if (args.includes("--version")) console.log(VERSIONS[name]);
else if (args.includes("--help")) console.log(`Usage: ${name}`);
else if (name === "codex" && args.includes("app-server")) serve();
else {
  writeDown(args.join(" "));
  process.exitCode = 1;
}

/**
 * Both apps start `codex app-server` to look at Codex as well as to run a conversation in it, T3
 * Code even with the same arguments. What they ask of it next tells the two apart, so this answers
 * the greeting and refuses the rest.
 */
function serve(): void {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line) as { id?: number | string; method?: string };
    if (id === undefined || method === undefined) return;
    writeDown(`app-server ${method}`);
    const codexHome = process.env["CODEX_HOME"] ?? `${process.env["HOME"]}/.codex`;
    const reply =
      method === "initialize"
        ? { result: { userAgent: name, codexHome, platformFamily: "unix", platformOs: "linux" } }
        : { error: { code: -32601, message: "Method not found" } };
    console.log(JSON.stringify({ id, ...reply }));
  });
}
