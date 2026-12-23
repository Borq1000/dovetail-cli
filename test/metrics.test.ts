import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "../src/core/index.js";
import { revision } from "../src/evidence.js";
import { GoalQueue } from "../src/queue.js";
import { compareStrategies, strategies } from "../src/runtime/metrics.js";
import { Store } from "../src/store/index.js";

test("strategy metrics separate repeat attempts, incomplete reservations, non-goals and stale receipts", () => {
  const a = {
    strategy: "team" as const,
    task: "one",
    durationMs: 500,
    ended: true,
    rework: false,
  };
  const fee = {
    strategyRun: "x",
    main: true,
    tokens: 90,
    cost: 500,
    currency: "USD",
  };
  const goals = new Map([
    ["one", { state: "completed", reopened: false }],
    ["two", { state: "stale", reopened: true }],
  ]);
  const runs = [
    { ...a, id: "x" },
    { ...a, id: "y" },
    { ...a, id: "z", task: "two" },
  ];
  const [summary] = compareStrategies(
    runs,
    [fee, { ...fee, main: false, tokens: 60 }],
    goals,
  );
  assert.equal(summary.coordinatorTokens, 90);
  assert.equal(summary.tokens, 150);
  assert.equal(summary.estimatedMicrosPerCompletedGoal, 1000);
  assert.equal(summary.verifiedPerAttempt, 1 / 3);
  assert.equal(summary.firstAttemptSuccess, 0);
  assert.equal(summary.reworkRate, 1 / 3);
  assert.equal(summary.invalidatedReceiptRate, 0.5);
  const [gap] = compareStrategies(
    runs,
    [fee, { ...fee, cost: null, tokens: null }],
    goals,
  );
  assert.equal(gap.tokens, null);
  assert.equal(gap.estimatedMicrosPerCompletedGoal, null);
  assert.equal(
    compareStrategies([{ ...a, id: "p", task: undefined }], [], goals)[0]
      .verifiedPerAttempt,
    null,
  );
});

test("strategy success follows live queue receipts after drift, lost access and unresolved effects", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-stats-")));
  const root = join(dir, "root");
  mkdirSync(root);
  const db = new Store(root, join(dir, "home"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = db.create("demo").id;
  let readable = true;
  const canRead = () => readable;
  const queue = new GoalQueue(db, id, canRead);
  const file = join(root, "report.txt");
  const task = queue.add("Create report.txt containing the exact text Hello");
  queue.command("start " + task.id);
  db.append(id, "runtime.strategy", {
    run: "initial",
    task: task.id,
    chosen: "team",
  });
  writeFileSync(file, "Hello");
  const result = await runAgent({
    mode: "build",
    task: task.objective,
    goal: { queueId: task.id },
    signal: new AbortController().signal,
    currentRevision: () => revision(root),
    verificationRoot: () => root,
    emit: (type, data) => db.append(id, type, data),
    tools: [],
    adapter: {
      async *generate() {
        yield { type: "text.delta", text: "Done" };
        yield { type: "completed" };
      },
    },
    execute: async () => assert.fail("No tool expected"),
  });
  queue.finish(task.id, result);
  db.append(id, "runtime.strategyEnd", { run: "initial", durationMs: 42 });
  function check(state: "completed" | "stale") {
    const success = Number(state === "completed");
    assert.equal(queue.list()[0].state, state);
    const before = db.events(id).length;
    const [stats] = strategies(db, id, canRead);
    assert.equal(stats.completedGoals, success);
    assert.equal(stats.verifiedPerAttempt, success);
    assert.equal(stats.firstAttemptSuccess, success);
    assert.equal(stats.invalidatedReceiptRate, 1 - success);
    assert.equal(db.events(id).length, before);
  }
  check("completed");
  writeFileSync(file, "Changed");
  check("stale");
  writeFileSync(file, "Hello");
  check("completed");
  readable = false;
  check("stale");
  readable = true;
  const peer = db.create("demo").id;
  db.begin(peer, "pending", {});
  check("stale");
  db.finish(peer, "pending", {});
  check("completed");
  assert.equal(strategies(db, id)[0].completedGoals, 0);
  writeFileSync(file, "Changed again");
  queue.command("start " + task.id);
  const [reopened] = strategies(db, id, canRead);
  assert.equal(reopened.completedGoals, 0);
  assert.equal(reopened.invalidatedReceiptRate, 1);
});
