import test from "node:test";
import assert from "node:assert/strict";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";
import { Dashboard } from "../src/tui/dashboard.js";

function fixture(t: test.TestContext) {
  const store = new Store(".", ":memory:");
  t.after(() => store.close());
  const id = store.create("demo").id;
  const team = new Team(store, id);
  const parent = new AbortController().signal;
  const a = team.start("a", "demo", "author", "one", parent);
  const b = team.start("b", "demo", "review", "two", parent);
  const ui = new Dashboard();
  const key = (name: string) => ui.key(name, team.board());
  const rows = (columns = 60) => ui.rows(team.board(), columns, 15, "en");
  return { store, id, team, a, b, key, rows };
}

test("F022 measure only acknowledged pauses and replay each worker's elapsed time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { store, id, team, a, b, rows } = fixture(t);
  const durations = (runtime = team) =>
    runtime.list().map((m) => {
      const { elapsedMs, activeMs, pausedMs } = m;
      return [elapsedMs, activeMs, pausedMs];
    });
  a.pause();
  t.mock.timers.tick(1000);
  const ready = a.ready();
  t.mock.timers.tick(2100);
  a.event("ui.command", { content: "checkpoint" });
  assert.deepEqual(durations(), [
    [3100, 1000, 2100],
    [3100, 3100, 0],
  ]);
  assert.deepEqual(durations(new Team(store, id))[0], [3100, 1000, 2100]);
  assert.match(rows().join("\n"), /Active 0:01 · Paused 0:02/);
  a.resume();
  await ready;
  t.mock.timers.tick(1250);
  a.pause();
  const blocked = a.ready();
  t.mock.timers.tick(650);
  a.stop();
  await assert.rejects(blocked);
  a.finish("cancelled");
  t.mock.timers.tick(500);
  b.finish("completed");
  t.mock.timers.tick(5000);
  const expected = [
    [5000, 2250, 2750],
    [5500, 5500, 0],
  ];
  assert.deepEqual(durations(), expected);
  assert.deepEqual(durations(new Team(store, id)), expected);
});

test("N11 pinned diff survives eviction and End returns to newest", (t) => {
  const { a, rows, key } = fixture(t);
  a.event("ui.diff", { content: "pinned patch" });
  key("tab");
  key("tab");
  key("enter");
  assert.match(rows().join("\n"), /pinned patch/);
  for (let i = 0; i < 250; i++)
    a.event("tool.result", { name: "result" + i, ok: true });
  assert.match(rows().join("\n"), /pinned patch/);
  a.event("ui.diff", { content: "recent patch" });
  assert.match(rows().join("\n"), /pinned patch/);
  key("end");
  key("enter");
  assert.match(rows().join("\n"), /recent patch/);
});

test("N11 resizing a long wrapped event preserves the text position", (t) => {
  const { a, rows, key } = fixture(t);
  const body = Array.from(
    { length: 1000 },
    (_, i) => String(i).padStart(4, "0") + " ",
  ).join("");
  a.event("ui.diff", { content: body });
  key("tab");
  key("enter");
  rows();
  key("pagedown");
  const anchor = rows()[3].slice(0, 10);
  assert.equal(anchor, "0072 0073 ");
  for (const columns of [71, 160, 80, 60])
    assert.ok(rows(columns).join("").includes(anchor));
  assert.equal(rows()[3].slice(0, 10), anchor);
});
