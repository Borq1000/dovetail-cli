import assert from "node:assert/strict";
import test from "node:test";
import width from "string-width";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";
import {
  Dashboard,
  type Board,
  type BoardMember,
} from "../src/tui/dashboard.js";

function fixture(t: test.TestContext) {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const session = db.create("demo").id;
  const team = new Team(db, session);
  const signal = new AbortController().signal;
  const start = (id: string, parent?: string, task = "do-" + id) =>
    team.start(id, "profile-" + id, "role", task, signal, parent);
  const ui = new Dashboard();
  const key = (name: string) => ui.key(name, team.board());
  const rows = (columns = 60, count = 20) => {
    const lines = ui.rows(team.board(), columns, count, "en");
    assert.ok(lines.length <= count);
    for (const row of lines)
      assert.ok(width(row) <= columns && !/[\r\n\x1b\u202e]/u.test(row), row);
    return lines.join("\n");
  };
  return { db, session, team, start, ui, key, rows };
}

test("F016 F017 F029 roster order and cursor survive active-first reorder, folding, paging and resize", (t) => {
  const { start, key, rows, team } = fixture(t);
  start("main");
  const workers = Array.from({ length: 63 }, (_, i) =>
    start("w" + String(62 - i).padStart(2, "0")),
  );
  const child = start("expert", "w01");
  key("down");
  key("down");
  for (const n of [60, 70, 71, 80, 119, 160]) {
    const text = rows(n, 26);
    assert.match(text, /Team 65\/65/);
    assert.match(text, /w00 ●[\s\S]+› ├ w01 ●[\s\S]+└ expert ●[\s\S]+w02 ●/);
  }
  key("left");
  assert.doesNotMatch(rows(), /expert/);
  assert.match(rows(), /› ▸ w01 [^\n]+\n  ├ w02/);
  key("down");
  assert.match(rows(), /› ├ w02/);
  key("up");
  key("right");
  key("down");
  assert.match(rows(), /Parent w01/);
  workers[62].finish("completed");
  assert.match(
    rows(),
    /Team 64\/65[\s\S]*w00 ○ completed[\s\S]*›   └ expert ●/,
  );
  assert.equal(key("enter"), child.member.id);
  key("escape");
  key("left");
  assert.match(rows(), /› ├ w01/);
  key("home");
  const visited = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const text = rows(80, 18);
    for (const [, id] of text.matchAll(/([\w]+) [●○]/g)) visited.add(id);
    key("pagedown");
    if (text.includes("› └ w62")) break;
  }
  assert.deepEqual(visited, new Set(team.list().map((m) => m.id)));
  assert.equal(key("enter"), "w62");
  key("escape");
  key("pageup");
  assert.doesNotMatch(rows(), /› └ w62/);
  key("home");
  assert.equal(key("enter"), "main");
});

test("F017 malformed parents, cycles, and deep branches are bounded and navigable", () => {
  const member = (id: string, parent?: string): BoardMember => ({
    id,
    parent,
    profile: "p",
    role: "r",
    task: "t",
    active: true,
    state: "running",
    elapsedMs: 0,
    requests: 0,
    pending: 0,
    events: [],
  });
  const board: Board = {
    target: "all",
    members: [
      member("a", "b"),
      member("b", "a"),
      member("self", "self"),
      member("lost", "missing"),
    ],
  };
  const ui = new Dashboard();
  const rendered = () => ui.rows(board, 60, 18, "en").join("\n");
  assert.equal(rendered().match(/●/gu)?.length, 4);
  ui.key("end", board);
  ui.key("up", board);
  ui.key("left", board);
  assert.equal(rendered().match(/●/gu)?.length, 3);
  board.members = Array.from({ length: 10000 }, (_, i) =>
    member("item" + i, i ? "item" + (i - 1) : undefined),
  );
  ui.key("end", board);
  assert.match(rendered(), /item9999 ●/);
  ui.key("left", board);
  assert.equal(ui.key("enter", board), "item9998");
  ui.key("escape", board);
  board.members.pop();
  board.members.pop();
  assert.equal(
    ui.key("enter", board),
    undefined,
    "removal must not address the first row",
  );
});

test("F018 F019 inspect and scroll full, sanitized task by attempt, including model changes", (t) => {
  const { start, key, rows, team } = fixture(t);
  const long = Array.from(
    { length: 100 },
    (_, j) => "line-" + j + " 漢💡",
  ).join("\n");
  const a = start("a", undefined, "first\x1b[2J\u202e\n" + long + "\nTAIL_A");
  const b = start("b", undefined, "other\n" + long + "\nTAIL_B");
  a.event("ui.model", { model: "model-a" });
  b.event("ui.model", { model: "model-b" });
  key("right");
  assert.match(rows(), /profile-a \/ model-a[\s\S]*Role role[\s\S]*Task first/);
  key("pagedown");
  const anchor = rows().split("\n")[2];
  assert.match(anchor, /line-/);
  for (const columns of [39, 80, 150, 60])
    assert.ok(rows(columns, 23).includes(anchor));
  key("end");
  assert.match(rows(), /TAIL_A/);
  key("left");
  key("down");
  key("right");
  b.event("ui.model", { model: "upgraded-b" });
  assert.match(rows(), /profile-b \/ upgraded-b/);
  key("end");
  assert.match(rows(), /TAIL_B/);
  assert.doesNotMatch(rows(), /TAIL_A|model-a/);
  assert.equal(team.focus, "main");
  b.finish("completed");
  start("b", undefined, "new task\n" + "x\n".repeat(9000));
  assert.match(rows(), /Task new task/);
  key("end");
  assert.match(rows(), /\[truncated\]/);
  key("home");
  for (const columns of [1, 2, 12, 59, 160])
    for (const count of [1, 2, 5, 21, 22]) rows(columns, count);
});

test("F029 an unseen replacement attempt cannot inherit Enter from a stale frame", (t) => {
  const { start, key, rows } = fixture(t);
  const first = start("worker");
  assert.match(rows(), /Task do-worker/);
  first.finish("completed");
  start("worker", undefined, "replacement");
  assert.equal(key("enter"), undefined);
  assert.match(rows(), /Task replacement/);
  assert.equal(key("enter"), "worker");
});

test("F020 F021 F022 tool failure and acknowledged pause stay with their owner, restart clears live tools", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const { db, session, team, start, rows, key } = fixture(t);
  const a = start("alpha"),
    b = start("beta");
  a.event("tool.started", { name: "shell" });
  b.event("tool.started", { name: "read_file" });
  a.event("state.changed", { state: "awaiting_approval" });
  assert.match(
    rows(),
    /alpha ● awaiting_approval shell[\s\S]*beta ● running read_file/,
  );
  a.event("state.changed", { state: "executing" });
  a.event("tool.rejected", { name: "shell", reason: "forbidden" });
  assert.equal(a.member.tool, undefined);
  assert.match(rows(), /! shell · forbidden/);
  a.finish("blocked");
  key("down");
  assert.match(
    rows(),
    /Team 1\/2[\s\S]*alpha ○ blocked[\s\S]*› ◆ beta ● running read_file/,
  );
  t.mock.timers.tick(1500);
  b.pause();
  const waiting = b.ready();
  t.mock.timers.tick(3200);
  b.event("ui.command", { content: "checkpoint" });
  assert.match(rows(), /paused 0:04[\s\S]*Active 0:01 · Paused 0:03/);
  const replay = new Team(db, session).board();
  const restored = replay.members.find((m) => m.id === "beta")!;
  assert.equal(restored.state, "interrupted");
  assert.equal(restored.tool, undefined);
  assert.equal(restored.active, false);
  assert.deepEqual(
    [restored.elapsedMs, restored.activeMs, restored.pausedMs],
    [4700, 1500, 3200],
  );
  assert.equal(replay.members.find((m) => m.id === "alpha")!.state, "blocked");
  b.resume();
  await waiting;
  assert.equal(team.active.get("beta"), b);
});
