// Real TTY + Team + SQLite. Only the producer of worker events is synthetic.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Store } from "../dist/src/store/index.js";
import { Team } from "../dist/src/runtime/team.js";
import { Terminal } from "../dist/src/tui/index.js";

const keys = "ЙЦУКЕНГШЩЗХЪФЫВАПРОЛ";
const draft = "Привет\nстрока";
assert(process.stdout.isTTY && process.stdin.isTTY);
const raw = !!process.stdin.isRaw;
assert.equal(process.env.DOVETAIL_LOAD_TEST, "1");
const storage = process.env.DOVETAIL_LOAD_MEMORY ? ":memory:" : "state";
const db = new Store("project", storage);
const id = db.create("local").id;
const team = new Team(db, id);
const output = process.stdout;
const write = output.write;
const writes = [];
const widths = new Set();
const anchoredWidths = new Set();
output.write = function (chunk, ...rest) {
  const result = Reflect.apply(write, this, [chunk, ...rest]);
  const text = String(chunk);
  writes.push(text);
  widths.add(output.columns);
  if (
    text.includes("PIN_6!") &&
    !text.includes("PIN_5!") &&
    !anchoredWidths.has(output.columns)
  ) {
    anchoredWidths.add(output.columns);
    writeFileSync("anchor-" + output.columns, "");
  }
  return result;
};
const terminal = new Terminal({
  status: () => ({ model: "local", mode: "test", step: "N11" }),
  dashboard: () => team.board(),
  target: () => team.focus,
  choose: (target) => {
    team.focus = target;
  },
  steer: (text) => team.send(team.focus, text),
  lang: "en",
});

let failure;
let report;
async function exercise(signal) {
  terminal.refresh();
  const before = writes.length;
  for (let i = 0; i < 100; i++) terminal.refresh();
  const identicalWrites = writes.length - before;
  assert.equal(identicalWrites, 0);
  const main = team.start("main", "local", "lead", "coordinate", signal);
  const a = team.start("alpha", "local", "author", "implement", signal);
  const b = team.start("beta", "local", "review", "verify", signal);
  a.event("ui.diff", {
    content: Array.from({ length: 60 }, (_, i) => "+ PIN_" + i + "!").join(
      "\n",
    ),
  });
  terminal.write("READY_N11");
  while (!existsSync("begin")) await sleep(20, undefined, { signal });
  const started = performance.now();
  const pause = Date.now();
  a.pause();
  const waiting = a.ready();
  const decision = team.decision("main", "edit", () =>
    terminal.ask("Allow edit? [y/N]"),
  );
  const total = 6000;
  const commits = [];
  for (let i = 0; i < total; i++) {
    const delay = started + i * 10 - performance.now();
    if (delay > 0) await sleep(delay, undefined, { signal });
    else if (i % 8 === 0) await sleep(0, undefined, { signal });
    if (i === 230) {
      assert.equal(await decision, "n");
      a.resume();
      await waiting;
      const pausedMs = team.list().find((m) => m.id === "alpha").pausedMs;
      assert(Math.abs(Date.now() - pause - pausedMs) < 100);
      assert.equal(team.list().find((m) => m.id === "beta").pausedMs, 0);
    }
    const worker = i < 230 || i % 2 ? b : a;
    const commit = performance.now();
    worker.event("tool.result", {
      name: "test",
      ok: true,
      content: "event" + i,
    });
    commits.push(performance.now() - commit);
    terminal.write("E_" + i + "!");
    if (i >= 600 && i % 100 === 0)
      a.event("ui.diff", { content: "+ LATEST_DIFF" });
  }
  const durationMs = Math.round(performance.now() - started);
  commits.sort((x, y) => x - y);
  while (!existsSync("done")) await sleep(20, undefined, { signal });
  assert.equal(team.focus, "alpha");
  assert.equal(b.take(), undefined);
  assert.equal(main.take(), undefined);
  assert.equal(a.take(), draft + keys);
  a.dispatch();
  a.settle(true);
  a.stop();
  a.finish("cancelled");
  await b.ready();
  b.finish("completed");
  main.finish("completed");
  const journal = db.runtimeEvents(id);
  const events = journal
    .filter((e) => e.data.type === "tool.result")
    .map((e) => e.data.detail);
  assert.deepEqual(
    events,
    Array.from({ length: total }, (_, i) => "event" + i),
  );
  if (storage !== ":memory:") db.close();
  const reopened = storage === ":memory:" ? db : new Store("project", storage);
  const restored = new Team(reopened, id);
  reopened.close();
  assert.deepEqual(restored.inbox(), []);
  // SQLite JSON serialization omits absent optional fields.
  assert.deepEqual(restored.list(), JSON.parse(JSON.stringify(team.list())));
  const timer = restored.list().find((m) => m.id === "alpha");
  assert.equal(timer.activeMs + timer.pausedMs, timer.ended - timer.started);
  report = {
    storage,
    commitP95ms: +commits[5699].toFixed(2),
    commitMaxMs: +commits.at(-1).toFixed(2),
    identicalWrites,
    events: events.length,
    durationMs,
    pausedMs: timer.pausedMs,
    elapsedMs: timer.elapsedMs,
    activeMs: timer.activeMs,
  };
}
try {
  await terminal.run(async (_, signal) => {
    try {
      await exercise(signal);
    } catch (e) {
      failure = e;
    }
    return false;
  });
  if (failure) throw failure;
  assert.equal(!!process.stdin.isRaw, raw);
  const all = writes.join("");
  assert.match(all, /\x1b\[\?2004l/);
  assert(!all.includes("\x1b[2J"));
  const emitted = [...all.matchAll(/E_(\d+)!/g)].map((m) => Number(m[1]));
  assert.deepEqual(
    emitted,
    Array.from({ length: 6000 }, (_, i) => i),
  );
  writeFileSync(
    "result.json",
    JSON.stringify({
      ...report,
      writes: writes.length,
      frames: writes.filter((s) => s.endsWith("G")).length,
      orderedOutput: emitted.length,
      widths: [...widths],
      anchoredWidths: [...anchoredWidths],
      rawRestored: true,
    }),
  );
} catch (error) {
  writeFileSync("error.txt", String(error.stack).slice(0, 2000));
  throw error;
} finally {
  output.write = write;
}
