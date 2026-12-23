import assert from "node:assert/strict";
import test from "node:test";
import { GoalQueue } from "../src/queue.js";
import { Board, type Report } from "../src/runtime/board.js";
import { Store } from "../src/store/index.js";

test("F040 board priority follows its goal within the current session and transfer scope", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  const queue = new GoalQueue(db, id);
  const goal = queue.add("Verify");
  assert.equal(db.goalPriority(id, goal.id), 0);
  queue.command("priority " + goal.id + " -12");
  queue.command("priority " + queue.add("Other").id + " 99");
  assert.equal(db.goalPriority(id, goal.id), -12);
  assert.equal(db.goalPriority(db.create("demo").id, goal.id), undefined);
  db.transfer(id, "other", "Approved summary");
  assert.equal(db.goalPriority(id, goal.id), undefined);
  db.append(id, "task.queue", { ...goal, priority: 3 });
  assert.equal(db.goalPriority(id, goal.id), 3);
});

test("F040 reassignment revokes reports transitively and fences old writers before and after replacement", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  const original = new Board(db, id);
  const done: Report = { ok: true, summary: "first", paths: [], checks: [] };
  original.plan([
    ...["follow", "verify"].map((key, index) => ({
      key,
      agent: "qa",
      objective: "Check " + key,
      after: [index ? "source" : "verify"],
      paths: [],
    })),
    {
      key: "source",
      agent: "reviewer",
      objective: "Review source",
      profile: "private",
      allocation: { maxSteps: 3 },
      paths: ["file.ts"],
      after: [],
    },
  ]);
  const [first] = original.claim(1);
  assert.throws(() => original.retry("source", "qa", "again"), /Active tasks/);
  original.report(first, done);
  for (let i = 0; i < 2; i++) original.report(original.claim(1)[0], done);
  original.retry("source", "critic", "Check assumption");
  const reset = original.list();
  assert.ok(
    reset.every(
      (job) => job.state === "waiting" && !job.report && !job.attempt,
    ),
  );
  const [old] = original.claim(3);
  assert.equal(old.profile, undefined);
  assert.deepEqual(old.paths, first.paths);
  assert.deepEqual(old.allocation, first.allocation);
  // A second board recovers the interrupted lease. The old writer still
  // holds a locally valid snapshot with the cancelled attempt running.
  const resumed = new Board(db, id);
  resumed.retry("source", "security", "Inspect exposure");
  const [current] = resumed.claim(3);
  assert.notEqual(current.attempt, old.attempt);
  const late = { ...done, summary: "delayed old answer" };
  function rejectLate() {
    const before = db.runtimeEvents(id);
    assert.throws(() => resumed.report(old, late), /Stale attempt/);
    assert.throws(() => original.report(old, late), /Stale task board/);
    assert.deepEqual(db.runtimeEvents(id), before);
  }
  rejectLate();
  resumed.report(current, { ...done, summary: "new answer" });
  rejectLate();
  const restored = new Board(db, id);
  assert.equal(restored.list()[2].report?.summary, "new answer");
  assert.deepEqual(
    restored.claim(3).map((job) => job.key),
    ["verify"],
  );
});
