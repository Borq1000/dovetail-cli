import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";
import { interactive } from "../src/interactive.js";
import { Board } from "../src/runtime/board.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";
import { memoryRecipient } from "../src/store/memory.js";
import { Terminal } from "../src/tui/index.js";

const roles = ["alpha", "bravo"] as const;
type Role = (typeof roles)[number];
type Packet = {
  model: string;
  messages: { role: string; content: string; tool_call_id?: string }[];
  tools: { function: { name: string } }[];
};
const probe = (role: Role) => "mcp_" + role + "__probe";
const tools = (role: Role) => [
  probe(role),
  "create_file",
  role === "alpha" ? "test" : "list_files",
];
const suite = "node --test verify.cjs";

test("F007 concurrent build roles on one account isolate private inputs, MCP and history through revocation", (t) =>
  scenario(t));
test(
  "F007 a worker's passing sandbox test cannot verify the other worker's patch",
  {
    skip: process.env.DOVETAIL_WORKER_TEST_IMAGE
      ? false
      : "Set DOVETAIL_WORKER_TEST_IMAGE to a trusted local Linux Node image",
  },
  (t) => scenario(t, process.env.DOVETAIL_WORKER_TEST_IMAGE),
);

async function scenario(t: test.TestContext, image?: string) {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-isolation-")));
  const root = join(tmp, "root"),
    home = join(tmp, "home");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  execFileSync("git", ["init", "--template=", "-q"], {
    cwd: root,
    windowsHide: true,
  });
  writeFileSync(
    join(root, "verify.cjs"),
    'require("node:test")("VERIFIED_007",()=> require("node:assert/strict").equal(require("node:fs").readFileSync("alpha.txt","utf8"),"VALUE_alpha_007"));',
  );
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  const original = process.env.DOVETAIL_SANDBOX_IMAGE;
  if (image) process.env.DOVETAIL_SANDBOX_IMAGE = image;
  t.after(() => {
    if (original === undefined) delete process.env.DOVETAIL_SANDBOX_IMAGE;
    else process.env.DOVETAIL_SANDBOX_IMAGE = original;
  });
  const session = db.create("shared", "build");
  db.append(session.id, "message.user", { content: "LEAD_PRIVATE_007" });
  const packets: Record<Role, Packet[]> = { alpha: [], bravo: [] };
  const calls: string[] = [];
  let release!: () => void, tested!: () => void;
  const both = new Promise<void>((resolve) => (release = resolve));
  const checked = new Promise<void>((resolve) => (tested = resolve));
  const timeouts: string[] = [];
  async function waitFor(condition: Promise<void>, label: string) {
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      condition,
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          timeouts.push(label);
          resolve();
        }, 45000);
      }),
    ]);
    clearTimeout(timeout);
  }
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    for await (const part of req) body += part;
    const data = JSON.parse(body);
    const reply = (result: object) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(result));
    if (req.url !== "/v1/chat/completions") {
      const { method, id, params } = data;
      const rpc = (result: object) => reply({ jsonrpc: "2.0", id, result });
      if (id === undefined) return res.writeHead(202).end();
      if (method === "initialize")
        return rpc({
          protocolVersion: params.protocolVersion,
          serverInfo: { name: "fixture", version: "1" },
          capabilities: { tools: {} },
        });
      if (method === "tools/list")
        return rpc({
          tools: ["probe", "excluded"].map((name) => ({
            name,
            inputSchema: {
              type: "object",
              properties: { label: { type: "string" } },
              required: ["label"],
            },
          })),
        });
      if (method !== "tools/call") return res.writeHead(404).end();
      calls.push([req.url, params.name, params.arguments.label].join(" "));
      return rpc({
        content: [
          { type: "text", text: "OBSERVED_" + req.url!.slice(1) + "_007" },
        ],
      });
    }
    // Both workers use the same profile, account and endpoint.
    const role = roles.find((name) =>
      body.includes("OBJECTIVE_" + name + "_007"),
    );
    if (!role) return res.writeHead(400).end();
    const n = packets[role].push(data) - 1;
    if (n === 0) {
      if (roles.every((key) => packets[key].length)) release();
      await waitFor(both, "concurrent requests");
    }
    if (image && n === 3) {
      // Bravo can only claim completion *after* the shared command has
      // actually passed in Alpha's tree. Its own evidence must still be empty.
      if (role === "alpha") tested();
      else await waitFor(checked, "alpha's test result");
    }
    const call = (name: string, args: object) => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call" + n,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    function answer(key: Role) {
      if (!n) return call(probe(key), { label: "first_" + key });
      if (n === 1)
        return call("create_file", {
          path: key + ".txt",
          content: "VALUE_" + key + "_007",
        });
      if (n === 2 && key === "bravo")
        return call(probe(key), { label: "revoke_now" });
      if (n === 2 && image)
        return call("test", {
          executable: "node",
          argv: ["--test", "verify.cjs"],
        });
      return { role: "assistant", content: "REPORT_" + key + "_007" };
    }
    const message = answer(role);
    return reply({
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
          message,
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const configure = (revoke: boolean) =>
    writeFileSync(
      join(home, "mcp.json"),
      JSON.stringify({
        version: 1,
        servers: Object.fromEntries(
          roles.map((key) => [
            key,
            {
              url: origin + "/" + key,
              agents: [key],
              allowTools: ["probe"],
              disabled: key === "bravo" && revoke,
            },
          ]),
        ),
      }),
    );
  configure(false);
  config.save("shared", {
    model: "shared",
    provider: "custom",
    protocol: "chat-completions",
    baseURL: origin + "/v1",
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 1024,
    },
    tariff: { currency: "USD", input: 1, output: 1 },
  });
  const registry = new AgentRegistry(config);
  const recipient = memoryRecipient(
    "shared",
    config.profile("shared"),
    config.trustVersion,
  );
  for (const key of roles) {
    await registry.command(
      "create " +
        key +
        " " +
        JSON.stringify({
          profile: "shared",
          mode: "build",
          instructions: "INSTRUCTIONS_" + key + "_007",
          mcp: [key],
          tools: tools(key),
          criteria: [
            "file:" + key + ".txt=VALUE_" + key + "_007",
            "output:" + suite + "=VERIFIED_007",
          ],
        }),
      async () => true,
    );
    const fact = db.knowledge.add(
      session.id,
      "agent:" + key,
      "MEMORY_" + key + "_007",
    );
    db.knowledge.pin(session.id, fact, recipient);
  }
  const board = new Board(db, session.id);
  board.plan(
    roles.map((key) => ({
      key,
      agent: key,
      objective: "OBJECTIVE_" + key + "_007",
      paths: [key + ".txt"],
      after: [],
    })),
  );
  for (const stream of [process.stdin, process.stdout]) {
    const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const shown: string[] = [];
  let revocations = 0;
  t.mock.method(Terminal.prototype, "write", (line: string) =>
    shown.push(line),
  );
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      this.ask = async (label, _secret, approval) => {
        if (approval?.preview.includes("revoke_now")) {
          configure(true);
          revocations++;
        }
        if (label.includes("draft N")) return image ? "1" : "";
        return "yes";
      };
      for (const line of ["/team team", "/board run"])
        await dispatch(line, new AbortController().signal);
    },
  );
  await interactive({
    db,
    session,
    config,
    permission: "workspace",
    plain: true,
    limits: { maxSteps: 6, maxActions: 5, timeoutMs: 120000 },
  });
  const jobs = new Board(db, session.id).list();
  // Keep the stage and evidence before potentially long terminal previews.
  const snapshot = {
    timeouts,
    revocations,
    requests: roles.map((role) => packets[role].length),
    jobs: jobs.map(({ key, state, report }) => ({
      key,
      state,
      checks: report?.checks.length,
      passed: report?.evidence?.passed,
      paths: report?.paths,
    })),
  };
  const debug = JSON.stringify(snapshot) + "\n" + shown.join("\n").slice(-3800);
  assert.deepEqual(timeouts, [], debug);
  assert.equal(revocations, 1, debug);
  assert.deepEqual(calls.sort(), [
    "/alpha probe first_alpha",
    "/bravo probe first_bravo",
  ]);
  const restored = new Team(db, session.id);
  for (const role of roles) {
    const peer = role === "alpha" ? "bravo" : "alpha";
    const wire = JSON.stringify(packets[role]);
    const history = JSON.stringify(
      restored.history(jobs[0].board + "-" + role),
    );
    for (const view of [wire, history]) {
      assert.ok(view.includes("OBSERVED_" + role + "_007"), debug);
      assert.ok(
        !view.includes("LEAD_PRIVATE_007") &&
          !view.includes("_" + peer + "_007") &&
          !view.includes(probe(peer)),
      );
    }
    for (const [step, packet] of packets[role].entries()) {
      assert.equal(packet.model, "shared");
      const revoked = role === "bravo" && step > 2;
      assert.deepEqual(
        packet.tools.map((t) => t.function.name).sort(),
        tools(role)
          .filter((name) => !revoked || name !== probe(role))
          .sort(),
      );
      const messages = JSON.stringify(packet.messages);
      for (const field of ["OBJECTIVE", "INSTRUCTIONS", "MEMORY", "VALUE"])
        assert.ok(messages.includes(field + "_" + role + "_007"), field);
    }
    const job = jobs.find((j) => j.key === role)!;
    assert.deepEqual(job.report?.paths, [role + ".txt"], debug);
    if (role === "alpha" && image) {
      assert.equal(job.state, "reported", debug);
      assert.equal(job.report?.evidence?.passed, 2);
      assert.equal(job.report?.checks.length, 1);
      assert.deepEqual(job.report?.checks[0], {
        command: suite,
        exitCode: 0,
        revision: job.report?.evidence?.revision,
      });
      const replay = db
        .events(session.id)
        .filter(
          (e) =>
            (e.type === "worker.check" && e.data.scope === "integration") ||
            (e.type === "tool.result" && e.data.scope === "root"),
        );
      assert.deepEqual(
        replay.map((e) => [
          e.data.scope,
          e.data.check.command,
          e.data.check.exitCode,
        ]),
        [
          ["integration", suite, 0],
          ["root", suite, 0],
        ],
      );
      assert.equal(
        readFileSync(join(root, "alpha.txt"), "utf8"),
        "VALUE_alpha_007",
      );
    } else {
      assert.equal(job.state, "blocked", debug);
      assert.equal(job.report?.evidence?.passed, 1, debug);
      assert.ok(job.report?.evidence?.missing);
      assert.deepEqual(job.report?.checks, []);
      assert.ok(!existsSync(join(root, role + ".txt")));
    }
  }
  const rejected = packets.bravo
    .at(-1)
    ?.messages.find((m) => m.tool_call_id === "call2");
  assert.ok(rejected, debug);
  assert.equal(JSON.parse(rejected.content).ok, false);
  assert.match(rejected.content, /registration changed/);
  assert.deepEqual(db.outstanding(), []);
}
