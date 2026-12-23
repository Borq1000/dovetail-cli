import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { hookCommand } from "../src/extensions/hooks.js";
import { Store } from "../src/store/index.js";
import { GoalQueue } from "../src/queue.js";

test("F154 exec verifies an actual file before delivering and ignores plain answers, pending work and disabled hooks", async (t) => {
  const temp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-exec-completion-")),
  );
  const root = join(temp, "root"),
    home = join(temp, "home");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  let requests = 0;
  let testNext = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    requests++;
    const create = requests === 1;
    const testing = testNext;
    testNext = false;
    const message =
      create || testing
        ? {
            role: "assistant",
            tool_calls: [
              {
                type: "function",
                id: testing ? "test" : "edit",
                function: testing
                  ? {
                      name: "test",
                      arguments: JSON.stringify({
                        executable: "node",
                        argv: ["--test", "service.test.cjs"],
                      }),
                    }
                  : {
                      name: "create_file",
                      arguments: JSON.stringify({
                        path: "report.txt",
                        content: "VERIFIED",
                      }),
                    },
              },
            ],
          }
        : { role: "assistant", content: "Done" };
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        choices: [
          { message, finish_reason: create || testing ? "tool_calls" : "stop" },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
    );
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(temp, { force: true, recursive: true, maxRetries: 4 });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = new Config(home, root);
  config.trust(true);
  config.save("local", {
    provider: "custom",
    protocol: "chat-completions",
    model: "fixture",
    baseURL: "http://127.0.0.1:" + address.port,
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 512,
    },
  });
  writeFileSync(
    join(home, "hooks.json"),
    JSON.stringify({
      version: 1,
      rules: [
        {
          event: "TaskCompleted",
          action: "enqueue",
          message: "Review the change",
        },
      ],
    }),
  );
  const policy = async (action: string) => {
    const db = new Store(root, home);
    try {
      const broker = new Broker(
        config,
        db,
        db.create("local").id,
        async () => true,
        "workspace",
      );
      await hookCommand(broker, action);
    } finally {
      db.close();
    }
  };
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const options = {
    cwd: root,
    timeout: 45000,
    windowsHide: true,
    env: {
      PATH: dirname(process.execPath) + delimiter + process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      DOVETAIL_HOME: home,
    },
  };
  const exec = async (mode: string, task: string, code = 0) => {
    const args = [
      cli,
      "exec",
      "--profile",
      "local",
      "--root",
      root,
      "--permissions",
      "workspace",
      "--mode",
      mode,
      "--send",
      "workspace",
      "--json",
      task,
    ];
    const output = await promisify(execFile)(
      process.execPath,
      args,
      options,
    ).catch((error) => {
      assert.equal(error.code, code, error.stderr + error.stdout);
      return error;
    });
    const result = JSON.parse(output.stdout.trim().split("\n").at(-1));
    assert.equal(result.type, "run.finished");
    assert.equal(result.data.code, code);
    const db = new Store(root, home);
    try {
      const id = result.sessionId;
      return {
        id,
        turn: result.turnId,
        events: db.events(id),
        hooks: db.hookEvents(id),
        followups: new GoalQueue(db, id).list(),
        charges: db.transportCharges(id),
      };
    } finally {
      db.close();
    }
  };
  await policy("enable user");
  const objective = "Create report.txt containing the exact text VERIFIED";
  const { events, hooks, turn, id, followups, charges } = await exec(
    "build",
    objective,
  );
  assert.equal(readFileSync(join(root, "report.txt"), "utf8"), "VERIFIED");
  assert.equal(hooks.length, 1);
  const event = hooks[0].data;
  assert.equal(event.event, "TaskCompleted");
  assert.equal(event.kind, "verified");
  assert.equal(event.revision, revision(root));
  assert.equal(event.taskId, turn);
  assert.ok(charges.length >= 2 && charges.every((c) => c.taskId === turn));
  assert.equal(event.evidence.sessionId, id);
  const edit = events.findIndex(
    (e) => e.type === "tool.result" && e.data.name === "create_file",
  );
  assert.ok(edit > 0);
  assert.equal(events[edit + 1].type, "goal.updated");
  assert.equal(events[edit + 1].data.attemptId, event.attemptId);
  const goal = events.find((e) => e.seq === event.evidence.goalSeq)!;
  assert.equal(goal.type, "goal.updated");
  assert.equal(goal.data.attemptId, event.attemptId);
  assert.equal(goal.data.verification.artifacts[0].path, "report.txt");
  const terminal = events.find((e) => e.seq === event.evidence.completionSeq)!;
  assert.equal(terminal.type, "state.changed");
  assert.equal(terminal.data.state, "completed");
  assert.ok(terminal.seq > goal.seq && hooks[0].seq > terminal.seq);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].state, "queued");
  assert.deepEqual((await exec("ask", "What is a file?")).hooks, []);
  const pending = await exec("build", "Assess the design", 6);
  assert.deepEqual(pending.hooks, []);
  const input = join(temp, "terminal.mjs");
  writeFileSync(
    input,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import assert from "node:assert/strict";
    for (const stream of [process.stdin,process.stdout])
      Object.defineProperty(stream,"isTTY",{value:true});
    Terminal.prototype.write=line=>console.log(String(line));
    Terminal.prototype.run=async function(dispatch){
      for (const [command,...answers] of JSON.parse(process.env.DT_INPUT)){
        this.ask=async label=>{assert(answers.length,"Unexpected prompt "+label);return answers.shift()};
        await dispatch(command,new AbortController().signal);
        assert.equal(answers.length,0,command);
      }
    };
  `,
  );
  const resume = async (commands: string[][]) =>
    (
      await promisify(execFile)(
        process.execPath,
        [
          "--import",
          pathToFileURL(input).href,
          cli,
          "resume",
          pending.id,
          "--root",
          root,
          "--plain",
          "--permissions",
          "workspace",
        ],
        {
          ...options,
          env: { ...options.env, DT_INPUT: JSON.stringify(commands) },
        },
      )
    ).stdout;
  const preview = await resume([
    ["/continue", "workspace"],
    ["/goal approve", "no"],
    ["/hooks log"],
  ]);
  assert.match(preview, /human: Assess the design/);
  assert.ok(preview.includes(revision(root)));
  assert.doesNotMatch(preview, /TaskCompleted/);
  const before = requests;
  const approved = await resume([
    ["/goal approve", "yes"],
    ["/goal approve"],
    ["/hooks log"],
  ]);
  assert.match(approved, /No current verification awaits approval/);
  assert.equal(approved.match(/"event": "TaskCompleted"/g)?.length, 1);
  assert.match(approved, /"kind": "approved"/);
  assert.equal(requests, before);
  await t.test(
    "F154 a later failed /test on identical bytes vetoes approval across restart",
    async () => {
      // Represent a service whose status can change without editing the project.
      const status = (value: string) =>
        writeFileSync(join(temp, "service"), value);
      writeFileSync(
        join(root, "service.test.cjs"),
        'require("node:test")("service", () => require("node:assert/strict").equal(require("node:fs").readFileSync("../service", "utf8"), "up"));',
      );
      const suite = "node --test service.test.cjs";
      const task = "Check service readiness";
      status("up");
      const snapshot = revision(root);
      testNext = true;
      const initial = await resume([
        ["/goal " + task, "", suite, "yes", "workspace", "yes"],
      ]);
      assert.match(initial, /awaiting_confirmation/);
      status("down");
      await resume([["/test " + suite, "yes"]]);
      assert.equal(revision(root), snapshot);
      const observe = () => {
        const db = new Store(root, home);
        try {
          const queue = new GoalQueue(db, pending.id, () => true);
          const item = queue.list().find((i) => i.objective === task)!;
          const checks = db
            .events(pending.id)
            .filter(
              (e) =>
                e.type === "tool.result" && e.data.check?.command === suite,
            )
            .map((e) => [e.data.check.revision, e.data.check.exitCode]);
          const hooks = db
            .hookEvents(pending.id)
            .filter((e) => e.data.taskId === item.id);
          return { item, checks, hooks };
        } finally {
          db.close();
        }
      };
      assert.deepEqual(observe().checks, [
        [snapshot, 0],
        [snapshot, 1],
      ]);
      const veto = await resume([["/goal approve"]]);
      assert.match(veto, /No current verification awaits approval/);
      assert.deepEqual(observe().hooks, []);
      assert.equal(observe().item.state, "stale");
      const previous = observe().item.receipt!.attemptId;
      await resume([["/continue", "workspace"]]);
      assert.equal(observe().item.state, "paused");
      assert.deepEqual(observe().hooks, []);
      status("up");
      testNext = true;
      await resume([
        ["/continue", "workspace", "yes"],
        ["/goal approve", "yes"],
      ]);
      const accepted = observe();
      assert.equal(accepted.item.state, "completed");
      assert.notEqual(accepted.item.receipt!.attemptId, previous);
      assert.deepEqual(accepted.checks, [
        [snapshot, 0],
        [snapshot, 1],
        [snapshot, 0],
      ]);
      assert.equal(accepted.hooks.length, 1);
      assert.equal(
        accepted.hooks[0].data.attemptId,
        accepted.item.receipt!.attemptId,
      );
      status("down");
      await resume([["/test " + suite, "yes"]]);
      const historical = observe();
      assert.equal(historical.item.state, "stale");
      assert.deepEqual(historical.hooks, accepted.hooks);
    },
  );
  await policy("off");
  assert.deepEqual((await exec("build", objective)).hooks, []);
});
