import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";
import { interactive } from "../src/interactive.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";

test("F092 F096 main and routed reviewers negotiate separately and correlate interleaved results", async (t) => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-model50-")));
  const root = join(temp, "root"),
    home = join(temp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  execFileSync("git", ["init", "--template=", "-q"], {
    cwd: root,
    windowsHide: true,
  });
  for (const id of ["alpha", "beta"])
    writeFileSync(join(root, id + ".txt"), "LOCAL_" + id + "_50");
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const packets: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const again = packets.some((p) => p.model === body.model);
    packets.push(body);
    const usage = { prompt_tokens: 120, completion_tokens: 10 };
    if (body.model === "plain") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { content: "No files consulted." },
              finish_reason: "stop",
            },
          ],
          usage,
        }),
      );
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    const frame = (value: unknown) =>
      res.write("data: " + JSON.stringify(value) + "\n\n");
    const chunk = (delta: unknown, finish_reason: string | null = null) =>
      frame({ choices: [{ delta, finish_reason }] });
    if (!again) {
      chunk({
        tool_calls: [1, 0].map((index) => ({
          index,
          id: "wire_" + index,
          type: "function",
          function: { name: "read_file", arguments: '{"path":"' },
        })),
      });
      chunk(
        {
          tool_calls: ["alpha", "beta"].map((id, index) => ({
            index,
            function: { arguments: id + '.txt"}' },
          })),
        },
        "tool_calls",
      );
    } else chunk({ content: "Inspected the files." }, "stop");
    frame({ choices: [], usage });
    res.end("data: [DONE]\n\n");
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  for (const model of ["lead", "rich", "plain"]) {
    const support = model === "plain" ? "unknown" : "yes";
    config.save(model, {
      model,
      provider: "custom",
      protocol: "chat-completions",
      baseURL: "http://127.0.0.1:" + addr.port,
      capabilities: {
        tools: support,
        streaming: support,
        streamingTools: support,
        parallelTools: support,
        contextTokens: 65536,
      },
    });
  }
  const session = db.create("lead", "plan");
  for (const stream of [process.stdin, process.stdout]) {
    const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const lines: string[] = [];
  t.mock.method(Terminal.prototype, "write", (line: string) =>
    lines.push(line),
  );
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      this.ask = async () => "yes";
      for (const cmd of [
        "Inspect both inputs",
        "/route review plain",
        "/delegate review Assess scope",
        "/route review rich",
        "/delegate review Review both files",
      ])
        await dispatch(cmd, AbortSignal.timeout(30000));
    },
  );
  await interactive({
    db,
    session,
    config,
    permission: "ask",
    plain: true,
    limits: { maxSteps: 4, maxActions: 4, timeoutMs: 30000 },
  });
  assert.deepEqual(
    packets.map((p) => p.model),
    ["lead", "lead", "plain", "rich", "rich"],
    lines.join("\n").slice(-1800),
  );
  assert.equal(packets[2].stream, false);
  assert.ok(!("tools" in packets[2]));
  assert.doesNotMatch(
    JSON.stringify(packets[2]),
    /LOCAL_alpha_50|LOCAL_beta_50/,
  );
  for (const start of [0, 3]) {
    assert.equal(packets[start].stream, true);
    assert.ok(
      packets[start].tools.some((t: any) => t.function.name === "read_file"),
    );
    const replies = packets[start + 1].messages.filter(
      (m: any) => m.role === "tool",
    );
    assert.deepEqual(
      replies.map((m: any) => m.tool_call_id),
      ["wire_0", "wire_1"],
    );
    assert.match(replies[0].content, /LOCAL_alpha_50/);
    assert.match(replies[1].content, /LOCAL_beta_50/);
  }
});
