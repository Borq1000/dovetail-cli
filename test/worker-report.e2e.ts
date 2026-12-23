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
import { Board } from "../src/runtime/board.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";

type Packet = {
  model: string;
  messages: { role: string; content: string; tool_call_id?: string }[];
};
test("F008 loopback coordinator receives observations and labelled conclusions without forwarding transcripts or unrelated reports", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-report-")));
  const root = join(dir, "root"),
    home = join(dir, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  execFileSync("git", ["init", "--template=", "-q"], {
    cwd: root,
    windowsHide: true,
  });
  writeFileSync(join(root, "source.txt"), "LOCAL_FILE_187");
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const session = db.create("lead", "plan");
  const packets: Packet[] = [];
  const job = (key: string, agent: string, after: string[] = []) => ({
    key,
    agent,
    after,
    objective: "Inspect " + key,
    paths: [],
    profile: key,
  });
  const assignments = [
    job("alpha", "architect"),
    job("beta", "researcher"),
    job("follow", "reviewer", ["alpha"]),
    job("scoped", "limited", ["alpha"]),
    job("pending", "pending", ["alpha"]),
    job("missing", "missing", ["alpha"]),
  ];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const packet: Packet = JSON.parse(body);
    const { model } = packet;
    const round = packets.filter((p) => p.model === model).length;
    packets.push(packet);
    const tool = (name: string, args: object) => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: name,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    function answer() {
      if (model === "lead") {
        if (!round) return tool("team_plan", { assignments });
        if (round === 1) return tool("team_run", {});
      }
      if (model === "pending") return tool("read_file", { path: "source.txt" });
      if (model === "alpha") {
        if (!round) return tool("read_file", { path: "source.txt" });
        return {
          role: "assistant",
          content: JSON.stringify({
            summary: "SUMMARY_187",
            decisions: ["DECISION_187"],
            limitations: ["LIMIT_187"],
            risks: ["RISK_187"],
            questions: ["QUESTION_187"],
            nextActions: ["NEXT_187"],
            paths: ["FORGED_187"],
            checks: [{ command: "FORGED_187" }],
            history: "EXTRA_187",
          }),
        };
      }
      return { role: "assistant", content: "Plain account from " + model };
    }
    const message = answer();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
            message,
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  for (const model of ["lead", ...assignments.map((a) => a.profile)])
    config.save(model, {
      model,
      provider: "custom",
      protocol: "chat-completions",
      baseURL:
        "http://127.0.0.1:" +
        (server.address() as { port: number }).port +
        "/v1",
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 1024,
      },
      tariff: { currency: "USD", input: 1, output: 1 },
    });
  await new AgentRegistry(config).command(
    "create limited " +
      JSON.stringify({
        profile: "scoped",
        mode: "review",
        instructions: "Assess files",
        readPaths: ["source.txt"],
      }),
    async () => true,
  );
  for (const model of ["pending", "missing"])
    await new AgentRegistry(config).command(
      "create " +
        model +
        " " +
        JSON.stringify({
          profile: model,
          mode: "review",
          instructions: "Inspect source",
          maxSteps: 1,
          criteria: [
            model === "pending"
              ? "human:PRIVATE_PENDING_187"
              : "output:node --test=PRIVATE_MISSING_187",
          ],
        }),
      async () => true,
    );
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
      for (const line of ["/team team", "Plan privately LEAD_ONLY_187"])
        await dispatch(line, new AbortController().signal);
    },
  );
  await interactive({
    db,
    session,
    config,
    permission: "ask",
    plain: true,
    limits: { maxSteps: 6, maxActions: 5, timeoutMs: 60000 },
  });
  const jobs = new Board(db, session.id).list();
  assert.equal(
    jobs.filter((j) => j.state === "reported").length,
    4,
    lines.join("\n").slice(-1800),
  );
  const select = (model: string) => packets.filter((p) => p.model === model);
  const wire = (model: string) => JSON.stringify(select(model));
  const lead = select("lead");
  assert.doesNotMatch(JSON.stringify(lead[0].messages), /final public report/);
  assert.match(wire("alpha"), /final public report/);
  assert.match(wire("alpha"), /LOCAL_FILE_187/);
  assert.match(wire("lead"), /Plain account from beta/);
  assert.doesNotMatch(wire("follow"), /Plain account from beta|LEAD_ONLY_187/);
  assert.doesNotMatch(
    wire("scoped"),
    /DECISION_187|SUMMARY_187|Untrusted dependencies/,
  );
  for (const model of ["lead", "follow"]) {
    const text = wire(model);
    for (const field of [
      "SUMMARY",
      "DECISION",
      "LIMIT",
      "RISK",
      "QUESTION",
      "NEXT",
    ])
      assert.ok(text.includes(field + "_187"), field);
    assert.doesNotMatch(text, /EXTRA_187|LOCAL_FILE_187|FORGED_187/);
  }
  const returned = lead
    .at(-1)!
    .messages.find((m) => m.tool_call_id === "team_run")!;
  const report = JSON.parse(JSON.parse(returned.content).content)[0].report;
  assert.deepEqual(report, jobs[0].report);
  assert.equal(report?.selfReport?.untrusted, true);
  assert.equal(report.truncated, true);
  assert.deepEqual(report.paths, []);
  assert.deepEqual(report.checks, []);
  assert.deepEqual(report.actions, [{ name: "read_file", ok: 1, failed: 0 }]);
  assert.match(db.export(session.id), /LOCAL_FILE_187/);
  const members = db
    .runtimeEvents(session.id)
    .filter((e) => e.type === "runtime.member")
    .map((e) => e.data);
  for (const [model, state] of [
    ["pending", "paused"],
    ["missing", "blocked"],
  ]) {
    const marker = "PRIVATE_" + model.toUpperCase() + "_187";
    assert.ok(wire(model).includes(marker), model);
    assert.ok(!wire("lead").includes(marker), model);
    assert.equal(jobs.find((j) => j.key === model)?.state, "blocked");
    assert.equal(members.findLast((m) => m.profile === model)?.state, state);
    assert.ok(
      !JSON.stringify(members).includes(marker),
      model + " criteria in shared member journal",
    );
  }
  assert.ok(
    !JSON.stringify(members.map((m) => m.task)).includes("DECISION_187"),
    "dependency packet copied into the shared member task",
  );
});
