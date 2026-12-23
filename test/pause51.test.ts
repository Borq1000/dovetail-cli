import test from "node:test";
import assert from "node:assert/strict";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";

function fixture(t: test.TestContext) {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const id = db.create("demo").id;
  const team = new Team(db, id);
  const worker = team.start(
    "a",
    "demo",
    "review",
    "Inspect",
    new AbortController().signal,
  );
  const states = () =>
    team
      .history("a")
      .filter((e) => e.type === "runtime.member")
      .map((e) => e.data.state);
  return { db, team, worker, states };
}

test("F037 tool preparation cannot erase an outstanding pause, two readers acknowledge only once", async (t) => {
  const { team, worker, states } = fixture(t);
  const notices: string[][] = [];
  team.onPaused = (id: string, attempt: string) => {
    notices.push([id, attempt, states().at(-1)]);
  };
  worker.pause();
  worker.event("state.changed", { state: "executing", reason: "read_file" });
  worker.event("tool.started", { name: "read_file" });
  assert.equal(team.board().members[0].state, "pausing");
  assert.equal(worker.member.pausedAt, undefined);
  assert.deepEqual(notices, []);
  const first = worker.ready();
  const second = worker.ready();
  worker.pause();
  assert.deepEqual(notices, [["a", worker.member.attempt, "paused"]]);
  assert.equal(team.board().members[0].state, "paused");
  assert.equal(worker.resume(), "resumed");
  await Promise.all([first, second]);
  assert.equal(worker.resume(), undefined);
  assert.deepEqual(states(), ["running", "pausing", "paused", "running"]);
});

test("F037 a withdrawn request never reports a pause or charges paused time", async (t) => {
  const { team, worker, states } = fixture(t);
  const notify = t.mock.fn();
  team.onPaused = notify;
  worker.pause();
  assert.equal(worker.resume(), "withdrawn");
  await worker.ready();
  assert.equal(notify.mock.callCount(), 0);
  assert.equal(team.list()[0].pausedMs, 0);
  assert.deepEqual(states(), ["running", "pausing", "running"]);
});

test("F037 failed persistence at the pause boundary cannot emit an acknowledgement", { timeout: 5000 }, async (t) => {
  const { db, team, worker, states } = fixture(t);
  const notify = t.mock.fn();
  team.onPaused = notify;
  worker.pause();
  t.mock.method(db, "saveTeam", () => {
    throw Error("cannot commit");
  });
  await assert.rejects(worker.ready(), /cannot commit/);
  assert.equal(notify.mock.callCount(), 0);
  assert.deepEqual(states(), ["running", "pausing"]);
  assert.equal(worker.member.state, "interrupted");
  assert.equal(worker.resume(), undefined);
});

test("F038 a lost resume commit fences the held step and the old attempt", { timeout: 5000 }, async (t) => {
  const { team, db, worker } = fixture(t);
  worker.pause();
  const wait = worker.ready();
  t.mock.method(db, "saveTeam", () => {
    throw Error("cannot commit");
  });
  assert.throws(() => worker.resume(), /cannot commit/);
  await assert.rejects(wait);
  assert.equal(worker.member.state, "interrupted");
  assert.equal(worker.signal.aborted, true);
  assert.equal(team.active.size, 0);
});
