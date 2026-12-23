import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";

test("F007 reassignment fences activity and mail in /agent log, including replay and a return to the original role", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  let account = "one";
  const restore = () => new Team(db, id, undefined, undefined, () => account);
  const team = restore();
  function run(
    marker: string,
    role = "alpha",
    policy = "first",
    profile = "demo",
  ) {
    const channel = team.start(
      "worker",
      profile,
      role,
      marker,
      new AbortController().signal,
      undefined,
      policy,
    );
    team.send("worker", "mail " + marker);
    assert.equal(channel.take(), "mail " + marker);
    channel.dispatch();
    channel.settle(true);
    channel.event("tool.result", {
      name: "read_file",
      ok: true,
      content: "output " + marker,
    });
    channel.finish("completed", "summary " + marker);
    for (const current of [team, restore()]) {
      const log = JSON.stringify(current.history("worker"));
      assert.match(log, new RegExp("mail " + marker));
      assert.match(log, new RegExp("output " + marker));
      for (const view of [log, JSON.stringify(current.board())])
        assert.ok(!view.replaceAll(marker, "").includes("PRIVATE_"));
    }
  }
  run("PRIVATE_1");
  run("PRIVATE_2", "bravo");
  run("PRIVATE_3");
  run("PRIVATE_4", "alpha", "changed");
  account = "two";
  run("PRIVATE_5", "alpha", "changed");
  run("PRIVATE_6", "alpha", "changed", "different");
  assert.match(db.export(id), /output PRIVATE_1/);
});

test("F007 another attempt for the same recipient keeps its own log and unresolved mail", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  const restore = () => new Team(db, id, undefined, undefined, () => "account");
  const start = (team: Team) =>
    team.start(
      "worker",
      "demo",
      "alpha",
      "review",
      new AbortController().signal,
      undefined,
      "policy",
    );
  const team = restore();
  const first = start(team);
  first.event("tool.result", {
    name: "read_file",
    ok: true,
    content: "OLD_RESULT",
  });
  team.send("worker", "KEEP_MAIL");
  first.finish("blocked");
  const resumed = restore();
  const next = start(resumed);
  assert.equal(next.take(), "KEEP_MAIL");
  next.dispatch();
  next.settle(true);
  next.finish("completed", "NEW_RESULT");
  for (const current of [resumed, restore()]) {
    const log = JSON.stringify(current.history("worker"));
    assert.match(log, /OLD_RESULT/);
    assert.match(log, /KEEP_MAIL/);
    assert.match(log, /NEW_RESULT/);
    assert.deepEqual(current.inbox(), []);
  }
});
