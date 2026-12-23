// Resumes the sessions this tool writes with the real Claude Code and Codex, against a local
// stand-in for their APIs, to see that the model is sent the whole conversation.
//
//   CLAUDE_BIN  the `claude` command
//   CODEX_BIN   the `codex` command

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";

import { writeTextSession } from "../../src/sessions/text.ts";
import { stableUuid } from "../../src/util/misc.ts";
import { realPath } from "../../src/util/paths.ts";
import { talk } from "./harness.ts";

const WORDS = ["What is the plan?", "First the parser.", "Do that.", "The parser is done."];
const NEXT = "And what is next?";

const claude = process.env["CLAUDE_BIN"];
const codex = process.env["CODEX_BIN"];

type Events = [event: string, data: Record<string, unknown>][];

const CLAUDE_REPLY: Events = [
  [
    "message_start",
    {
      message: {
        ...{ id: "msg_1", type: "message", role: "assistant", model: "m", content: [] },
        ...{ stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
      },
    },
  ],
  ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "The tests." } }],
  ["content_block_stop", { index: 0 }],
  ["message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
  ["message_stop", {}],
];

const CODEX_ITEM = {
  ...{ type: "message", id: "msg_1", role: "assistant", status: "completed" },
  content: [{ type: "output_text", text: "The tests.", annotations: [] }],
};
const CODEX_REPLY: Events = [
  ["response.created", { response: { id: "resp_1" } }],
  ["response.output_item.done", { output_index: 0, item: CODEX_ITEM }],
  [
    "response.completed",
    {
      response: {
        ...{ id: "resp_1", output: [CODEX_ITEM] },
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ],
];

describe("sessions this tool writes", () => {
  let server: Server;
  let url: string;
  let root: string;
  let project: string;
  let env: Record<string, string>;
  const requests: string[] = [];

  before(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        const path = request.url ?? "";
        const reply = /\/v1\/messages(\?|$)/.test(path)
          ? CLAUDE_REPLY
          : path.includes("/responses")
            ? CODEX_REPLY
            : null;
        if (!reply) return response.writeHead(200, { "content-type": "application/json" }).end("{}");
        requests.push(body);
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const [type, data] of reply) {
          response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        }
        return response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    root = realPath(mkdtempSync(join(process.env["E2E_TMP"] ?? "/tmp", "t2o-")));
    project = join(root, "project");
    for (const dir of [project, join(root, ".claude"), join(root, ".codex")]) mkdirSync(dir);
    process.env["CLAUDE_CONFIG_DIR"] = join(root, ".claude");
    process.env["CODEX_HOME"] = join(root, ".codex");
    env = {
      ...{ HOME: root, PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, LANG: "C.UTF-8" },
      CLAUDE_CONFIG_DIR: join(root, ".claude"),
      CODEX_HOME: join(root, ".codex"),
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: "none",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      STAND_IN_KEY: "none",
    };
  });

  after(() => {
    server?.close();
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const write = (agent: "claude" | "codex"): string => {
    const id = stableUuid(`resume ${agent}`);
    const messages = talk(WORDS, Date.now() - 3600e3);
    const rest = { branch: "main", title: "Parser", model: null, messages };
    writeTextSession({ agent, id, cwd: project, ...rest });
    return id;
  };

  const resume = async (command: string, args: string[]): Promise<string> => {
    requests.length = 0;
    const child = promisify(execFile)(command, args, { cwd: project, env, timeout: 90_000 });
    child.child.stdin?.end();
    const { stdout } = await child;
    return stdout;
  };

  const assertWholeConversation = () => {
    const request = requests.find((body) => body.includes(NEXT));
    assert.ok(request, "the model was asked");
    let from = 0;
    for (const words of [...WORDS, NEXT]) {
      const at = request.indexOf(JSON.stringify(words).slice(1, -1), from);
      assert.ok(at >= 0, `"${words}" is sent, in order`);
      from = at;
    }
  };

  test("Claude Code continues one", { skip: !claude && "set CLAUDE_BIN" }, async () => {
    const id = write("claude");
    const output = await resume(claude!, ["-p", NEXT, "--resume", id, "--output-format", "json"]);
    assert.equal((JSON.parse(output) as { session_id: string }).session_id, id);
    assertWholeConversation();
  });

  test("Codex continues one", { skip: !codex && "set CODEX_BIN" }, async () => {
    const id = write("codex");
    writeFileSync(
      join(root, ".codex", "config.toml"),
      `model = "gpt-5.5"\nmodel_provider = "stand-in"\n[model_providers.stand-in]\nname = "stand-in"\nbase_url = "${url}/v1"\nwire_api = "responses"\nenv_key = "STAND_IN_KEY"\n`,
    );
    const output = await resume(codex!, ["exec", "--skip-git-repo-check", "resume", id, NEXT]);
    assert.match(output, /The tests\./);
    assertWholeConversation();
  });
});
