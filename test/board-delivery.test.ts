import assert from "node:assert/strict";
import test from "node:test";
import type { Call } from "../src/providers/index.js";
import { Board, coordinator, type Report } from "../src/runtime/board.js";
import { Store } from "../src/store/index.js";

test("F010 replayed coordinator calls cannot replace a finished graph or repeat a completed rework", async (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  const roles = ["backend", "frontend", "reviewer"];
  const assignments = [
    {
      key: "api",
      agent: roles[0],
      objective: "Implement API",
      paths: ["server"],
      after: [],
    },
    {
      key: "ui",
      agent: roles[1],
      objective: "Implement form",
      paths: ["web"],
      after: [],
    },
    {
      key: "qa",
      agent: roles[2],
      objective: "Verify integration",
      paths: [],
      after: ["api", "ui"],
    },
  ];
  const plan = {
    name: "team_plan",
    id: "original-plan",
    arguments: { assignments },
  };
  const retry = {
    name: "team_retry",
    id: "rework",
    arguments: {
      key: "api",
      agent: roles[0],
      feedback: "Revise validation",
    },
  };
  const run = { name: "team_run", id: "run", arguments: {} };
  const done: Report = {
    ok: true,
    paths: [],
    checks: [],
    summary: "Inspected",
  };
  const executions: string[] = [];
  function recover(goal: string) {
    const board = new Board(db, id);
    const manager = coordinator(
      board,
      roles,
      "team",
      async () => {
        for (let wave = 0; wave < 3; wave++) {
          const batch = board.claim(3);
          if (!batch.length) return;
          for (const job of batch) {
            executions.push(job.key);
            assert.throws(
              () => board.report(job, { ...done, paths: ["unowned.txt"] }),
              /ownership/,
            );
            const paths = job.paths.map((root) => root + "/file.ts");
            board.report(job, { ...done, paths });
            assert.throws(() => board.report(job, { ...done, paths }), /Stale/);
          }
        }
      },
      [],
      goal,
    );
    return {
      board,
      call: (event: Call) => manager.call(event, t.signal),
    };
  }
  const first = recover("goal-1");
  const cycle = assignments.map((job) =>
    job.key === "api" ? { ...job, after: ["qa"] } : job,
  );
  await assert.rejects(
    first.call({ ...plan, arguments: { assignments: cycle } }),
    /cycle/,
  );
  assert.deepEqual(first.board.list(), []);
  await first.call(plan);
  await first.call(run);
  await first.call(run);
  assert.deepEqual(executions, ["api", "ui", "qa"]);
  const before = first.board.list();
  const resumed = recover("goal-1");
  await assert.rejects(resumed.call(plan), /Duplicate/);
  assert.deepEqual(resumed.board.list(), before);
  await resumed.call(retry);
  await resumed.call({ ...run, id: "rerun" });
  assert.deepEqual(executions, ["api", "ui", "qa", "api", "qa"]);
  const final = recover("goal-1");
  const after = final.board.list();
  assert.deepEqual(after[1], before[1]);
  assert.equal(after[0].tries, 2);
  assert.equal(after[2].tries, 2);
  await assert.rejects(final.call(retry), /Duplicate/);
  await assert.rejects(
    final.call({ ...retry, arguments: { ...retry.arguments, key: "ui" } }),
    /Duplicate/,
  );
  assert.deepEqual(recover("goal-1").board.list(), after);
  await assert.rejects(first.call({ ...retry, id: "obsolete" }), /Stale/);
  const next = recover("goal-2");
  await next.call(plan);
  assert.notEqual(next.board.list()[0].board, after[0].board);
});
