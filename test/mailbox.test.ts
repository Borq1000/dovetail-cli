import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
test("G04 durable mailbox survives restart, rejects replay and preserves audience boundaries", (t) => {
  const home = mkdtempSync(join(tmpdir(), "dt-mail-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  let db = new Store(".", home);
  const id = db.create("demo").id;
  try {
    const team = new Team(db, id);
    const one = team.start(
      "left",
      "demo",
      "author",
      "a",
      new AbortController().signal,
    );
    const two = team.start(
      "right",
      "demo",
      "review",
      "b",
      new AbortController().signal,
    );
    team.send("left", "do not change b", "user", "id1");
    team.send("left", "do not change b", "user", "id1");
    assert.throws(() => team.send("left", "different", "user", "id1"));
    assert.equal(two.take(), undefined);
    assert.ok(one.pending());
    assert.match(one.take()!, /do not change b/);
    one.dispatch();
    one.settle(false);
    db.close();
    db = new Store(".", home);
    db.resume(id);
    const resumed = new Team(db, id);
    assert.equal(resumed.inbox().length, 1);
    assert.throws(() =>
      resumed.start(
        "left",
        "different",
        "author",
        "a",
        new AbortController().signal,
      ),
    );
    const again = resumed.start(
      "left",
      "demo",
      "author",
      "a",
      new AbortController().signal,
    );
    assert.match(again.take()!, /do not change b/);
    again.dispatch();
    again.settle(true);
    assert.equal(resumed.inbox().length, 0);
    assert.equal(again.take(), undefined);
    assert.equal(new Team(db, id).inbox().length, 0);
  } finally {
    db.close();
  }
});
test("G04 individual pause, cancellation and parent abort are independent", async () => {
  const db = new Store(".", ":memory:");
  try {
    const team = new Team(db, db.create("demo").id);
    const parent = new AbortController();
    const a = team.start("a", "demo", "author", "a", parent.signal),
      b = team.start("b", "demo", "review", "b", parent.signal);
    a.pause();
    let passed = false;
    const waiting = a.ready().then(() => {
      passed = true;
    });
    await b.ready();
    assert.equal(passed, false);
    a.resume();
    await waiting;
    a.stop();
    assert.ok(a.signal.aborted);
    assert.ok(!b.signal.aborted);
    b.pause();
    const blocked = b.ready();
    parent.abort();
    await assert.rejects(blocked);
  } finally {
    db.close();
  }
});

test("a paused worker times out, mail never crosses a profile transfer", async () => {
  const db = new Store(".", ":memory:");
  try {
    const id = db.create("demo").id,
      team = new Team(db, id);
    const channel = team.start(
      "qa",
      "demo",
      "review",
      "inspect",
      new AbortController().signal,
    );
    channel.pause();
    const deadline = new AbortController();
    const check = channel.ready(deadline.signal);
    deadline.abort();
    await assert.rejects(check);
    team.send("qa", "do not merge", "user", "id1");
    channel.finish("blocked");
    assert.throws(() => team.send("qa", "lost"), /recipient/);
    assert.throws(() => db.transfer(id, "beta", ""), /instructions/);
    assert.throws(() => db.forget(id), /instructions/);
    new Team(db, id).cancel("id1@qa");
    assert.equal(db.transfer(id, "beta", "").profile, "beta");
  } finally {
    db.close();
  }
});

test("G04 account rotation fences recovered mail and pending dispatch until the original identity returns", () => {
  const db = new Store(".", ":memory:");
  try {
    const id = db.create("demo").id;
    let audience = "account-A";
    const team = () => new Team(db, id, undefined, undefined, () => audience);
    const start = (t: Team) =>
      t.start("a", "demo", "review", "code", new AbortController().signal);
    const initial = team();
    const active = start(initial);
    initial.send("a", "private", "user", "question");
    assert.equal(active.take(), "private");
    audience = "account-B";
    assert.throws(() => initial.send("a", "more"), /recipient/);
    assert.throws(() => active.dispatch(), /receipt/);
    const restarted = team();
    assert.throws(() => start(restarted), /recipient/);
    assert.equal(restarted.inbox().length, 1);
    audience = "account-A";
    const resumed = start(restarted);
    assert.equal(resumed.take(), "private");
    resumed.dispatch();
    resumed.settle(true);
    assert.deepEqual(team().inbox(), []);
    const legacy = new Team(db, id);
    start(legacy);
    legacy.send("a", "no identity");
    assert.throws(() => start(team()), /recipient/);
    const next = team();
    next.cancel(next.inbox()[0]!.id);
    assert.equal(start(next).take(), undefined);
  } finally {
    db.close();
  }
});
