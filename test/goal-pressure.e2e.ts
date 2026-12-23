import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { GoalQueue } from "../src/queue.js";
import { Board } from "../src/runtime/board.js";
import { Store } from "../src/store/index.js";

type Packet = {
  model: string;
  messages: { role: string; content: string; tool_call_id?: string }[];
};

test("F239 team /goal survives six automatic folds, rejects old proof on restart and finishes without replay", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-goal-fold-")));
  const root = join(tmp, "repo"),
    home = join(tmp, "state");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  execFileSync("git", ["init", "--template=", "-q"], {
    cwd: root,
    windowsHide: true,
  });
  const objective = "Create report.txt containing the exact text North";
  const constraint = "Leave route.txt unchanged";
  const check = "node --test report.test.cjs";
  const route = join(root, "route.txt");
  const reportDigest = createHash("sha256").update("North").digest("hex");
  writeFileSync(route, "North");
  writeFileSync(
    join(root, "report.test.cjs"),
    `
    const read = path => require("node:fs").readFileSync(path,"utf8");
    require("node:test")("report matches route", () =>
      require("node:assert/strict").equal(read("report.txt"),read("route.txt")));
  `,
  );
  const traces = Array.from({ length: 8 }, (_, i) => "trace-" + i + ".txt");
  for (const path of traces)
    writeFileSync(
      join(root, path),
      path + "x".repeat(15000) + "PRIVATE_MIDDLE" + "z".repeat(15000),
    );

  const assignments = [
    {
      key: "route",
      agent: "architect",
      profile: "planner",
      objective: "Read route.txt",
      paths: [],
      after: [],
    },
    {
      key: "audit",
      agent: "reviewer",
      profile: "reviewer",
      objective: "Compare report.txt with the supplied route",
      paths: [],
      after: ["route"],
    },
  ];
  const suite = { executable: "node", argv: ["--test", "report.test.cjs"] };
  const steps: [string, object][] = [
    ["team_plan", { assignments }],
    ["create_file", { path: "report.txt", content: "North" }],
    ...traces.map((path): [string, object] => ["read_file", { path }]),
    ["team_run", {}],
    ["test", suite],
  ];
  const packets: Packet[] = [];
  const select = (model: string) => packets.filter((p) => p.model === model);
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const packet: Packet = JSON.parse(body);
    const { model, messages } = packet;
    const round = select(model).length;
    packets.push(packet);
    const action = (name: string, args: object) => ({
      role: "assistant",
      tool_calls: [
        {
          id: model + "-" + round,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    function answer() {
      if (model === "lead") {
        // Choose work from the packet alone. A restart loses the native
        // tool history. Only the recovered digest tells us to skip the write.
        const recovered = messages.some(
          (m) => m.role === "user" && m.content?.includes(reportDigest),
        );
        const step = steps[messages.filter((m) => m.role === "tool").length];
        if (!recovered && step) return action(...step);
        // Claim completion once more after restart. Run the suite again
        // only if the kernel actually demands current evidence.
        if (
          messages.at(-1)?.content?.includes("Missing or failed verification:")
        )
          return action("test", suite);
        return { role: "assistant", content: "Report complete." };
      }
      if (round === 0)
        return action("read_file", {
          path: model === "planner" ? "route.txt" : "report.txt",
        });
      return {
        role: "assistant",
        content: model === "planner" ? "ROUTE_NORTH" : "ROUTE_APPROVED",
      };
    }
    const message = answer();
    res.writeHead(200, {
      "content-type": "application/json",
      Connection: "close",
    });
    res.end(
      JSON.stringify({
        choices: [
          {
            message,
            finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const config = new Config(home, root);
  config.trust(true);
  for (const model of ["lead", "planner", "reviewer"])
    config.save(model, {
      model,
      provider: "custom",
      protocol: "chat-completions",
      baseURL: "http://127.0.0.1:" + address.port,
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 52000,
        maxOutputTokens: 1024,
      },
    });

  // Exercise the real CLI and database across process exits. Script only
  // terminal input and collect the text shown at each decision.
  const input = join(tmp, "input.mjs");
  writeFileSync(
    input,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import assert from "node:assert/strict";
    for(const s of [process.stdin,process.stdout])
      Object.defineProperty(s,"isTTY",{value:true});
    Terminal.prototype.write=line=>console.log(String(line));
    Terminal.prototype.run=async function(dispatch){
      for(const [command,...answers] of JSON.parse(process.env.DT_INPUT)){
        this.ask=async label=>{
          assert(answers.length,"Unexpected prompt "+label);
          return answers.shift();
        };
        await dispatch(command,new AbortController().signal);
        assert.equal(answers.length,0,command);
      }
    };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  async function launch(commands: string[][], id?: string) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(input).href,
        cli,
        ...(id ? ["resume", id] : ["--profile", "lead", "--mode", "build"]),
        "--root",
        root,
        "--plain",
        "--permissions",
        "workspace",
        "--verify-objective",
      ],
      {
        cwd: root,
        timeout: 60000,
        windowsHide: true,
        env: {
          PATH: dirname(process.execPath) + delimiter + process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          DOVETAIL_HOME: home,
          DT_INPUT: JSON.stringify(commands),
        },
      },
    );
    return stdout;
  }
  function inspect() {
    const db = new Store(root, home);
    try {
      const { id } = db.resume();
      const items = new GoalQueue(db, id, () => true).list();
      assert.equal(items.length, 1);
      return {
        id,
        item: items[0],
        events: db.events(id),
        summary: db.summary(id),
        jobs: new Board(db, id).list(),
      };
    } finally {
      db.close();
    }
  }
  const first = await launch([
    ["/team team"],
    [
      "/goal " + objective,
      constraint,
      check,
      "yes",
      "workspace",
      "yes",
      "yes",
      "yes",
    ],
  ]);
  const start = inspect();
  assert.match(first, /"status": "awaiting_confirmation"/);
  assert.equal(start.item.state, "awaiting_confirmation");
  const original = start.item.receipt!;
  assert.equal(original.evaluation.revision, revision(root));
  assert.deepEqual(original.evaluation.pending, [
    "human: Constraint: " + constraint,
  ]);
  assert.equal(original.checks.length, 1);
  assert.equal(original.checks[0].exitCode, 0);
  assert.equal(original.checks[0].revision, original.evaluation.revision);
  assert.deepEqual(
    start.jobs.map((j) => [
      j.key,
      j.after,
      j.state,
      j.tries,
      j.report?.summary,
    ]),
    [
      ["route", [], "reported", 1, "ROUTE_NORTH"],
      ["audit", ["route"], "reported", 1, "ROUTE_APPROVED"],
    ],
  );
  assert.match(JSON.stringify(select("reviewer")[0].messages), /ROUTE_NORTH/);
  const lead = select("lead");
  assert.equal(lead.length, steps.length + 1);
  assert.match(JSON.stringify(lead.at(-1)), /ROUTE_APPROVED/);

  // Count actual changes on the wire, excluding over-threshold events
  // where compactTurn could find nothing to reduce.
  const toRun = start.events.find(
    (e) => e.type === "tool.started" && e.data.name === "team_run",
  )!;
  const write = start.events.find(
    (e) => e.type === "tool.result" && e.data.name === "create_file",
  )!;
  const folds = start.events.filter(
    (e) =>
      e.type === "context.pressure" && e.data.folded > 0 && e.seq < toRun.seq,
  );
  assert(folds.length >= 6);
  assert.equal(new Set(folds.map((e) => e.data.stepId)).size, folds.length);
  assert(
    folds.every(
      (e) =>
        e.turnId === write.turnId &&
        e.seq > write.seq &&
        e.data.before > e.data.target &&
        e.data.after < e.data.before,
    ),
  );
  const reads = new Map(
    start.events
      .filter((e) => e.type === "tool.result" && e.data.name === "read_file")
      .map((e) => [e.data.callId, e.data.content as string]),
  );
  assert.equal(reads.size, traces.length);
  const sources = new Set<string>();
  let transitions = 0;
  const runAt = steps.findIndex(([name]) => name === "team_run");
  for (const { messages } of lead.slice(0, runAt + 1)) {
    const previous = sources.size;
    for (const m of messages.filter((m) => m.role === "tool")) {
      const result = JSON.parse(m.content);
      if (result.folded) {
        assert.doesNotMatch(result.content, /PRIVATE_MIDDLE/);
        if (reads.has(result.source)) {
          assert.match(reads.get(result.source)!, /PRIVATE_MIDDLE/);
          sources.add(result.source);
        }
      }
    }
    if (sources.size > previous) transitions++;
  }
  assert.equal(transitions, folds.length);
  assert.equal(start.summary, undefined);

  // Only the revision changes. The artifact and the earlier exit code
  // still look correct, so a stale pass could otherwise mask a regression.
  writeFileSync(join(root, "external.txt"), "second revision");
  assert.equal(inspect().item.state, "stale");
  const approve = "/goal approve " + start.item.id;
  const next = await launch(
    [[approve], ["/continue", "workspace", "yes"], [approve, "yes"]],
    start.id,
  );
  assert.match(next, /No current verification awaits approval/);
  assert.match(next, /"state": "completed"/);
  const end = inspect();
  assert.equal(end.id, start.id);
  assert.deepEqual(end.jobs, start.jobs);
  assert.equal(end.item.id, start.item.id);
  assert.equal(end.item.state, "completed");
  const receipt = end.item.receipt!;
  assert(receipt.approvedAt);
  assert.notEqual(receipt.attemptId, original.attemptId);
  assert.deepEqual(receipt.evaluation.passed, [0, 1]);
  assert.deepEqual(receipt.evaluation.missing, []);
  assert.equal(receipt.evaluation.revision, revision(root));
  assert.deepEqual(receipt.checks[0], { ...original.checks[0], stale: true });
  assert.equal(receipt.checks.length, 2);
  const fresh = receipt.checks[1];
  assert(!fresh.stale);
  assert.equal(fresh.command, check);
  assert.equal(fresh.exitCode, 0);
  assert.equal(fresh.revision, revision(root));
  assert.match(fresh.summary, /report matches route/);
  assert.equal(readFileSync(route, "utf8"), "North");
  assert.equal(readFileSync(join(root, "report.txt"), "utf8"), "North");
  assert.deepEqual(receipt.evaluation.artifacts, [
    {
      path: "report.txt",
      sha256: reportDigest,
      bytes: 5,
    },
  ]);
  const queue = end.events
    .filter((e) => e.type === "task.queue")
    .map((e) => e.data);
  assert.deepEqual(
    queue.map((q) => q.state),
    [
      "queued",
      "active",
      "awaiting_confirmation",
      "active",
      "awaiting_confirmation",
      "completed",
    ],
  );
  for (const q of queue) {
    assert.equal(q.id, start.item.id);
    assert.equal(q.objective, objective);
    assert.deepEqual(q.constraints, [constraint]);
    assert.deepEqual(q.acceptanceChecks, [check]);
  }
  for (const type of ["tool.started", "tool.result"]) {
    const actions = end.events
      .filter((e) => e.type === type)
      .map((e) => e.data);
    assert.deepEqual(
      actions.map((a) => a.name),
      [...steps.map(([name]) => name), "test"],
    );
    if (type === "tool.result") assert(actions.every((a) => a.ok));
  }
  for (const model of ["planner", "reviewer"]) {
    const turns = select(model);
    assert.equal(turns.length, 2);
    assert.match(
      turns[1].messages.find((m) => m.role === "tool")!.content,
      /North/,
    );
  }
  const continued = select("lead").slice(lead.length);
  assert.equal(continued.length, 3);
  // A separate automatic session summary on resume must describe the
  // existing write and flag the earlier check before any new action.
  const summary = end.summary!;
  assert(summary);
  assert.equal(
    summary.paths["report.txt"],
    receipt.evaluation.artifacts[0].sha256,
  );
  assert.deepEqual(summary.checks[check], receipt.checks[0]);
  assert(summary.text.includes(start.item.id));
  assert(continued[0].messages.some((m) => m.content?.includes(summary.text)));
  assert.match(
    continued[1].messages.at(-1)!.content,
    /Missing or failed verification: command: node --test report.test.cjs/,
  );
  for (const packet of select("lead")) {
    const policy = JSON.parse(packet.messages[0].content.split("\n").at(-1)!);
    assert.deepEqual(policy.constraints, [constraint]);
    assert.deepEqual(policy.required, [check]);
    assert(JSON.stringify(packet.messages).includes(objective));
  }
  t.diagnostic(
    JSON.stringify({
      folds: transitions,
      workers: end.jobs.length,
      requests: packets.length,
    }),
  );
});
