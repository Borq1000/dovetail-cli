import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareExperiments } from "../src/experiments.js";
import { GoalQueue } from "../src/queue.js";
import { Store } from "../src/store/index.js";

test("F237 scope historical checks and charges to their session, task, objective and turn", (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-compare-")));
  const root = join(tmp, "repo");
  mkdirSync(root);
  const db = new Store(root, join(tmp, "state"));
  t.after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const session = db.create("demo").id;
  const queue = new GoalQueue(db, session);
  const goal = queue.add("Original");
  const command = "node --test";
  function record(run: string, task: string, exitCode: number) {
    db.append(session, "runtime.strategy", { run, task }, run);
    db.append(
      session,
      "tool.result",
      { check: { command, exitCode, revision: run, summary: "PRIVATE" } },
      run,
    );
  }
  record("a", goal.id, 1);
  record("other", queue.add("Other").id, 0);
  record("b", goal.id, 0);
  db.append(
    session,
    "tool.result",
    { check: { command, exitCode: 0, revision: "b" } },
    "b",
  );
  db.append(
    session,
    "tool.result",
    { check: { command: command + " foo", exitCode: 0, revision: "b" } },
    "b",
  );
  const current = queue.edit(goal.id, "Revised", [], []);
  record("c", goal.id, 1);
  const usage = { input: 100, output: 10 };
  const tariff = { currency: "USD", input: 1, output: 2 };
  const reserve = (id: string, run: string, priced = true) =>
    db.reserve(id, "demo", usage, priced ? tariff : undefined, undefined, {
      strategyRun: run,
      goalId: goal.id,
    });
  db.settle(reserve(session, "a", false), usage);
  db.settle(reserve(db.create("demo").id, "a"), usage);
  reserve(session, "b");
  const report = compareExperiments(db, session, current);
  const [a, b, c] = report.attempts;
  assert.equal(report.attempts.length, 3);
  assert.equal(a.objective, "Original");
  assert.equal(a.hypothesis, null);
  assert.equal(a.usage?.calls, 1);
  assert.equal(a.usage?.unpriced, 1);
  assert.equal(b.usage?.pending, 1);
  assert.equal(b.usage?.byCurrency.USD.reservedMicros, 120);
  assert.equal(b.checks[0].previousEvent, a.checks[0].event);
  assert.equal(b.checks[0].change, "fail-to-pass");
  assert.equal(b.checks[1].change, "pass-to-pass");
  assert.equal(b.checks[1].revisionChanged, false);
  assert.equal(b.checks[2].change, "baseline");
  assert.equal(c.objective, "Revised");
  assert.equal(c.checks[0].change, "baseline");
  assert.equal(c.outcome, null);
  assert.equal(c.usage, null);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  db.append(session, "context.reset", {});
  assert.deepEqual(compareExperiments(db, session, current).attempts, []);
});
