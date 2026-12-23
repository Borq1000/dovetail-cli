import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";
import { registerAdapter } from "../src/providers/index.js";

test("approval history omits arguments, and MCP list cannot poison the next action under narrower permissions", async (t) => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-policy-")));
  const home = join(temp, "home"),
    root = join(temp, "root");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  const session = db.create("lead", "build");
  let calls = 0;
  registerAdapter("policy-transition", () => ({
    async listModels() {
      throw Error("unexpected lookup");
    },
    async probe() {
      throw Error("unexpected probe");
    },
    estimate() {
      return { input: 100, output: 20 };
    },
    async *generate(req) {
      calls++;
      assert(!req.tools?.some((t) => t.name.startsWith("mcp_")));
      yield { type: "text.delta", text: "finished review" };
      yield { type: "usage", usage: { input: 80, output: 10 } };
      yield { type: "completed" };
    },
  }));
  config.save("lead", {
    provider: "custom",
    protocol: "policy-transition",
    model: "review",
    baseURL: "http://127.0.0.1:1",
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 512,
    },
    tariff: { currency: "USD", input: 1, output: 1 },
  });
  db.append(session.id, "permission.decision", {
    name: "show_decision",
    approved: false,
    request: "receipt987",
    arguments: "PRIVATE_DATA",
  });
  for (const stream of [process.stdin, process.stdout]) {
    const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const shown: string[] = [];
  t.mock.method(Terminal.prototype, "write", (line: string) =>
    shown.push(line),
  );
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      this.ask = async () => "yes";
      for (const line of [
        "/approvals history",
        "/mcp list",
        "/permissions auto",
        "/plan",
        "review one",
        "/build",
        "/permissions ask",
        "/mcp list",
        "/permissions accept-edits",
        "/plan",
        "review two",
      ])
        await dispatch(line, new AbortController().signal);
    },
  );
  await interactive({
    db,
    session,
    config,
    permission: "ask",
    plain: true,
    limits: { maxSteps: 4, maxActions: 4, timeoutMs: 20000 },
  });
  assert.match(shown.join(" "), /receipt987/);
  assert.doesNotMatch(shown.join(" "), /PRIVATE_DATA/);
  assert.equal(calls, 2, shown.join(" ").slice(-600));
});
