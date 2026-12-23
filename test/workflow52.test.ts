import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import { Broker } from "../src/broker.js";
import { GoalQueue, type QueueItem } from "../src/queue.js";
import { Store } from "../src/store/index.js";
import { revision } from "../src/evidence.js";
import { evaluate } from "../src/obligations.js";
import {
  workflowCommand,
  plan,
  takeWorkflowTrigger,
} from "../src/extensions/workflow.js";
import { fireHook, hookCommand } from "../src/extensions/hooks.js";

const step = (id: string, after: string[] = [], attempts = 1) => ({
  id,
  after,
  attempts,
  objective: "Create " + id + ".txt",
  checks: ["contains:" + id + ".txt=ok"],
});
function fixture(t: TestContext, steps: ReturnType<typeof step>[]) {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-workflow-")));
  const root = join(tmp, "root"),
    home = join(tmp, "home");
  mkdirSync(join(root, ".agents", "workflows"), { recursive: true });
  writeFileSync(
    join(root, ".agents", "workflows", "flow.json"),
    JSON.stringify({ version: 1, steps }),
  );
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const { id } = db.create("demo", "build");
  t.after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  const broker = new Broker(config, db, id, async () => true, "workspace");
  const q = new GoalQueue(db, id, () => true);
  const write = (file: string, data: string) =>
    writeFileSync(join(root, file), data);
  const starts: string[] = [];
  async function complete(item: QueueItem) {
    const turn = randomUUID();
    q.start(item.id, turn);
    starts.push(item.objective);
    write(item.objective.split(" ")[1], "ok");
    const goal = {
      ...item,
      queueId: item.id,
      attemptId: turn,
      mode: "build" as const,
      runLimits: {},
      artifacts: [],
      plan: [],
      doneEvidence: [],
      verification: evaluate(
        { ...item, doneEvidence: [] },
        revision(root),
        () => root,
      ),
    };
    db.append(id, "goal.updated", goal, turn);
    db.append(id, "state.changed", { state: "completed" }, turn);
    q.finish(
      item.id,
      {
        status: "completed",
        goal,
      },
      turn,
    );
  }
  const run = (arg: string, execute = complete) =>
    workflowCommand(broker, arg, q, execute);
  async function begin(arg = "start project:flow") {
    return ((await run(arg)) as { workflowId: string }).workflowId;
  }
  return { db, id, broker, root, q, starts, run, begin, write, complete };
}

test("F143 dependency keeps the witnessed bytes even for contains checks and across an approval", async (t) => {
  const { broker, begin, run, write, starts } = fixture(t, [
    step("a"),
    step("b", ["a"]),
  ]);
  const key = await begin();
  await run("next " + key);
  broker.approve = async () => {
    write("a.txt", "ok but replaced");
    return true;
  };
  await assert.rejects(run("next " + key), /Dependency changed/);
  assert.deepEqual(starts, ["Create a.txt"]);
  await assert.rejects(run("next " + key), /Blocked/);
});

test("F143 queue replacement cannot satisfy an approved stage or release its consumer", async (t) => {
  const { begin, run, q, starts, complete } = fixture(t, [
    step("a", [], 2),
    step("b", ["a"]),
  ]);
  const key = await begin();
  await run("next " + key, async (item) => {
    q.start(item.id);
    q.finish(item.id, false);
  });
  const edited = q.edit(
    q.list()[0].id,
    "Create other.txt",
    [],
    ["file:other.txt=ok"],
  );
  await complete(edited);
  await assert.rejects(run("next " + key), /Contract changed/);
  assert.deepEqual(starts, ["Create other.txt"]);
});

test("F143 a crash before queue activation spends no attempt; duplicates and cycles fail validation", async (t) => {
  const { begin, run, q, starts } = fixture(t, [step("a")]);
  const key = await begin();
  await assert.rejects(
    run("next " + key, async () => {
      throw Error("crash");
    }),
    /crash/,
  );
  assert.equal(q.list()[0].state, "queued");
  await run("next " + key);
  assert.deepEqual(starts, ["Create a.txt"]);
  for (const steps of [
    [step("x", ["y"]), step("y", ["x"])],
    [step("x"), step("y", ["x", "x"])],
    [step("x", [], 4)],
  ])
    assert.throws(() => plan(JSON.stringify({ version: 1, steps }), ""));
});

test("F305 first hook delivery releases independent branches exactly once, explicit retry unlocks the join", async (t) => {
  const { begin, run, q, starts, complete, write, broker, db, id } = fixture(
    t,
    [step("a", [], 2), step("b"), step("join", ["a", "b"])],
  );
  write(
    ".agents/hooks.json",
    JSON.stringify({
      version: 1,
      rules: [{ event: "PostCompact", action: "log" }],
    }),
  );
  await hookCommand(broker, "enable project");
  const emit = (eventId: string) =>
    fireHook(db, id, "PostCompact", { eventId });
  emit("prior");
  const key = await begin("on project:flow PostCompact");
  await assert.rejects(run("run " + key), /Waiting/);
  emit("change");
  assert.equal(takeWorkflowTrigger(broker), key);
  await run("run " + key, async (item) => {
    if (item.objective === "Create a.txt") {
      q.start(item.id);
      q.finish(item.id, false);
      return;
    }
    await complete(item);
  });
  assert.deepEqual(starts, ["Create b.txt"]);
  emit("change");
  assert.equal(takeWorkflowTrigger(broker), undefined);
  const result = await run("run " + key);
  assert.equal((result as { status: string }).status, "completed");
  await run("run " + key);
  assert.deepEqual(starts, ["Create b.txt", "Create a.txt", "Create join.txt"]);
  assert.equal(
    db.events(id).filter((e) => e.type === "workflow.trigger").length,
    1,
  );
});

test("F143 concurrent dispatch cannot consume a second attempt of a live stage", async (t) => {
  const { begin, run, q, starts } = fixture(t, [step("a", [], 2)]);
  const key = await begin();
  await run("run " + key, async (item) => {
    q.start(item.id);
    await assert.rejects(run("run " + key), /already running/);
    q.finish(item.id, false);
  });
  assert.deepEqual(starts, []);
  await run("run " + key);
  assert.deepEqual(starts, ["Create a.txt"]);
});

test("F143 approval cannot transfer a pending private workflow to another profile", async (t) => {
  const { begin, broker, db, id } = fixture(t, [step("a")]);
  broker.approve = async () => {
    db.transfer(id, "other", "");
    return true;
  };
  await assert.rejects(begin(), /scope changed/);
  assert(!db.events(id).some((e) => e.type === "workflow.plan"));
});

test("F305 rejected tool calls and expanded hook rules cannot trigger an old listener", async (t) => {
  const { begin, write, broker, db, id } = fixture(t, [step("a")]);
  const enable = async (tool?: string) => {
    write(
      ".agents/hooks.json",
      JSON.stringify({
        version: 1,
        rules: [{ event: "PostToolUse", action: "log", tool }],
      }),
    );
    await hookCommand(broker, "enable project");
  };
  await enable("test");
  assert.ok(await begin("on project:flow PostToolUse"));
  fireHook(db, id, "PostToolUse", { tool: "test", status: "denied" });
  assert.equal(takeWorkflowTrigger(broker), undefined);
  await enable();
  fireHook(db, id, "PostToolUse", { tool: "read_file", status: "ok" });
  assert.equal(takeWorkflowTrigger(broker), undefined);
});

test("F305 switching off a listener before delivery persists across later matching events", async (t) => {
  const { begin, run, starts, write, broker, db, id } = fixture(t, [step("a")]);
  write(
    ".agents/hooks.json",
    JSON.stringify({
      version: 1,
      rules: [{ event: "PostCompact", action: "log" }],
    }),
  );
  await hookCommand(broker, "enable project");
  const key = await begin("on project:flow PostCompact");
  await run("off " + key);
  fireHook(db, id, "PostCompact", { eventId: "ignored" });
  assert.equal(takeWorkflowTrigger(broker), undefined);
  await assert.rejects(run("run " + key), /cancelled/);
  assert.deepEqual(starts, []);
});

test("F143 an upstream retry invalidates a prior join, even with its own output unchanged", async (t) => {
  const { begin, run, write, starts, q } = fixture(t, [
    step("a", [], 2),
    step("join", ["a"], 2),
  ]);
  const key = await begin();
  await run("run " + key);
  write("a.txt", "wrong");
  write("unrelated.txt", "different revision");
  await run("run " + key);
  assert.deepEqual(starts, [
    "Create a.txt",
    "Create join.txt",
    "Create a.txt",
    "Create join.txt",
  ]);
  assert.equal(q.list().length, 2);
});
