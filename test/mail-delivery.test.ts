import assert from "node:assert/strict";
import test from "node:test";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";

function fixture(t: test.TestContext) {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  const reopen = () => new Team(db, id);
  const start = (team: Team, name: string) =>
    team.start(name, "demo", "reviewer", "Check " + name, t.signal);
  const journal = () =>
    db
      .runtimeEvents(id)
      .filter((e) => ["runtime.mail", "runtime.receipt"].includes(e.type));
  return { reopen, start, journal };
}

test("F011 a peer cannot replay a question to a different address, even after acceptance and restart", (t) => {
  const { reopen, start, journal } = fixture(t);
  const team = reopen();
  start(team, "alice");
  const bob = start(team, "bob");
  start(team, "cara");
  const send = (current: Team, to: string) =>
    current.send(to, "question: Check the migration?", "alice", "alice-call-1");
  send(team, "bob");
  send(team, "bob");
  assert.deepEqual(JSON.parse(bob.takeStructured()!.peers!), [
    { from: "alice", text: "question: Check the migration?" },
  ]);
  bob.dispatch();
  bob.settle(true);
  const before = journal();
  const resumed = reopen();
  start(resumed, "alice");
  start(resumed, "bob");
  start(resumed, "cara");
  send(resumed, "bob");
  assert.throws(() => send(resumed, "cara"), /collision/);
  assert.deepEqual(resumed.inbox(), []);
  assert.deepEqual(journal(), before);
});

test("F011 a broadcast replay preserves its entire audience across roster changes", (t) => {
  const { reopen, start, journal } = fixture(t);
  const team = reopen();
  start(team, "bob");
  start(team, "alice");
  const send = (current: Team) =>
    current.send("all", "Wait for QA", "user", "hold");
  send(team);
  const before = journal();
  const resumed = reopen();
  const alice = start(resumed, "alice");
  assert.throws(() => send(resumed), /collision/);
  start(resumed, "bob");
  send(resumed);
  start(resumed, "cara");
  assert.throws(() => send(resumed), /collision/);
  alice.finish("blocked");
  assert.throws(() => send(resumed), /collision/);
  assert.deepEqual(journal(), before);
  assert.deepEqual(
    reopen()
      .inbox()
      .map((m) => m.id),
    ["hold@bob", "hold@alice"],
  );
});

test("F011 recovery fences a previous dispatch before the replacement can accept it", (t) => {
  const { reopen, start, journal } = fixture(t);
  const team = reopen();
  const old = start(team, "bob");
  team.send("bob", "Inspect once", "user", "job");
  assert.equal(old.take(), "Inspect once");
  old.dispatch();
  const resumed = reopen();
  const replacement = start(resumed, "bob");
  assert.throws(() => old.settle(true), /Stale/);
  assert.equal(replacement.take(), "Inspect once");
  replacement.dispatch();
  replacement.settle(true);
  assert.throws(() => old.settle(true), /Stale/);
  assert.deepEqual(reopen().inbox(), []);
  assert.deepEqual(
    journal()
      .slice(1)
      .map((e) => e.data.state),
    ["delivered", "dispatched", "delivered", "dispatched", "accepted"],
  );
});

test("F011 a stale team cannot redeliver cancelled instructions or append more mail", (t) => {
  const { reopen, start, journal } = fixture(t);
  const team = reopen();
  const old = start(team, "bob");
  team.send("bob", "Withdraw me", "user", "job");
  reopen().cancel("job@bob");
  const before = journal();
  assert.throws(() => old.take(), /Stale/);
  assert.throws(() => team.send("bob", "Another instruction"), /Stale/);
  assert.deepEqual(reopen().inbox(), []);
  assert.deepEqual(journal(), before);
});
