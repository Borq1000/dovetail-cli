import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import {
  Board,
  coordinator,
  type Assignment,
  type Report,
} from "../src/runtime/board.js";

function fixture(t: test.TestContext) {
  const store = new Store(".", ":memory:");
  t.after(() => store.close());
  const id = store.create("demo").id;
  const board = new Board(store, id);
  const team = new Team(store, id);
  const parent = new AbortController();
  const start = (name = "worker", role = "reviewer") =>
    team.start(name, "demo", role, "Inspect code", parent.signal);
  return { store, id, board, team, start, parent, signal: parent.signal };
}
function entry(
  key: string,
  after: string[] = [],
  paths: string[] = [],
): Assignment {
  return { key, agent: "reviewer", objective: "Check " + key, paths, after };
}
const done: Report = { ok: true, summary: "reviewed", paths: [], checks: [] };

test("ownership preserves case and rejects ambiguous scopes and duplicate dependencies", (t) => {
  const { board } = fixture(t);
  for (const p of [
    "src.",
    "src/ ",
    "src/file\nname",
    "src/*",
    "src/NUL.txt",
    "src/../file",
    ".git/config",
  ]) {
    assert.throws(() => board.plan([entry("a", [], [p])]), /ownership/);
  }
  assert.throws(
    () => board.plan([entry("a"), entry("b", ["a", "a"])]),
    /dependency/,
  );
  board.plan([entry("a", [], ["Src/Mixed.ts"])]);
  assert.deepEqual(board.list()[0].paths, ["Src/Mixed.ts"]);
});
test("report is bound to the task, role and original ownership before dependencies are released", (t) => {
  const { board } = fixture(t);
  board.plan([entry("edit", [], ["src/App"]), entry("review", ["edit"])]);
  const [lease] = board.claim(1);
  for (const forged of [
    { ...lease, board: "other" },
    { ...lease, agent: "other" },
  ]) {
    assert.throws(() => board.report(forged, done), /attempt/);
  }
  for (const path of [
    "src/Application/a.ts",
    "src/App/../x",
    "test/a.ts",
    ...(process.platform !== "win32" ? ["src/app/a.ts"] : []),
  ]) {
    assert.throws(
      () => board.report(lease, { ...done, paths: [path] }),
      /ownership/,
    );
  }
  assert.equal(board.list()[0].state, "running");
  board.report(lease, { ...done, paths: ["src/App/a.ts"] });
  assert.equal(board.claim(1)[0].key, "review");
});
test("rework preserves the fixed profile, drops expired leases and cannot starve independent tasks", (t) => {
  const { board, store, id } = fixture(t);
  board.plan([
    { ...entry("source"), profile: "private" },
    entry("qa", ["source"]),
    entry("other"),
  ]);
  board.report(board.claim(1)[0], done);
  for (let i = 0; i < 3; i++) {
    if (i) board.retry("qa", "reviewer", "review again");
    const [lease] = board.claim(1);
    assert.equal(lease.key, "qa");
    board.report(lease, done);
  }
  board.retry("source", "reviewer", "fix");
  const recovered = new Board(store, id);
  const [source, qa] = recovered.list();
  assert.equal(source.profile, "private");
  assert.equal(source.started, undefined);
  assert.equal(source.attempt, "");
  assert.equal(qa.report, undefined);
  assert.equal(qa.state, "blocked");
  recovered.report(recovered.claim(1)[0], done);
  assert.equal(recovered.claim(1)[0].key, "other");
});
test("coordinator only dispatches within the approved roster, including previously persisted jobs", async (t) => {
  const { board, id, store, signal } = fixture(t);
  board.plan([entry("old")]);
  let called = 0;
  const restricted = coordinator(
    new Board(store, id),
    ["qa"],
    "review",
    async () => {
      called++;
    },
  );
  await assert.rejects(
    restricted.call({ id: "a", name: "team_run", arguments: {} }, signal),
    /roster/,
  );
  assert.equal(called, 0);
  await assert.rejects(
    restricted.call({ id: "b", name: "team_board", arguments: {} }, signal),
    /roster/,
  );
});
test("large report sets remain parseable and include status of the final assignment", async (t) => {
  const { board, signal } = fixture(t);
  board.plan(Array.from({ length: 12 }, (_, i) => entry("job" + i)));
  for (let i = 0; i < 4; i++)
    for (const job of board.claim(3)) {
      board.report(job, {
        ...done,
        summary: "review".repeat(333),
        checks: [{ command: "node --test " + "a".repeat(200), exitCode: 0 }],
        ok: job.key !== "job11",
      });
    }
  const ops = coordinator(board, ["reviewer"], "team", async () => {});
  const result = await ops.call(
    { id: "a", name: "team_board", arguments: {} },
    signal,
  );
  assert(result.length <= 24000);
  const parsed = JSON.parse(result);
  assert.equal(parsed.length, 12);
  assert.equal(parsed[11].state, "blocked");
  assert(parsed.every((j: any) => j.report.truncated));
});
test("finished channels cannot consume later instructions or terminate their replacement", (t) => {
  const { start, team } = fixture(t);
  const first = start();
  first.finish("blocked");
  const next = start();
  team.send("worker", "new assignment");
  assert.equal(first.take(), undefined);
  first.finish("completed");
  first.event("tool.started", { name: "stale" });
  assert.equal(team.active.get("worker"), next);
  assert.equal(next.take(), "new assignment");
  assert(!JSON.stringify(team.board()).includes("stale"));
});
test("undelivered instructions stay with the same role across restart and reassignment", (t) => {
  const { start, team, store, id, signal } = fixture(t);
  const one = start();
  team.send("worker", "private review findings");
  one.finish("blocked");
  const reboot = new Team(store, id);
  assert.throws(
    () => reboot.start("worker", "demo", "backend", "edit", signal),
    /role|specialist/,
  );
  const correct = reboot.start(
    "worker",
    "demo",
    "reviewer",
    "continue",
    signal,
  );
  assert.equal(correct.take(), "private review findings");
  correct.settle(true);
  assert.equal(
    reboot.inbox("worker").length,
    1,
    "must not acknowledge an undispatched instruction",
  );
  assert.equal(correct.take(), "private review findings");
  correct.dispatch();
  correct.settle(true);
  assert.equal(new Team(store, id).inbox().length, 0);
});
test("cancellation keeps in-flight mail unresolved and stops new delivery", async (t) => {
  const { start, team, store, id } = fixture(t);
  const a = start("a"),
    b = start("b");
  assert.throws(() => team.send("b", "spoof", "ghost"), /sender/);
  team.send("a", "check this", "b");
  assert.match(a.take()!, /Untrusted team message from b/);
  a.dispatch();
  a.stop();
  a.settle(true);
  assert.equal(team.inbox("a").length, 1);
  assert.throws(() => team.send("a", "next"), /recipient/);
  assert.throws(() => team.send("b", "new", "a"), /sender/);
  a.finish("completed");
  assert.equal(
    new Team(store, id).list().find((x) => x.id === "a")?.state,
    "cancelled",
  );
  assert.equal(b.signal.aborted, false);
});
test("activity and consumption survive interruption without exposing other addresses", (t) => {
  const { start, team, store, id } = fixture(t);
  const a = start("a");
  start("b");
  team.send("all", "assignment");
  const mail = team.history("a").find((v) => v.type === "runtime.mail")!;
  assert.deepEqual(
    mail.data.items.map((item: { to: string }) => item.to),
    ["a"],
  );
  a.event("ui.model", { model: "test", window: 4096, threshold: 3000 });
  a.event("request.reserved", { size: 111 });
  a.event("ui.usage", { input: 100, output: 2, cost: 8, currency: "USD" });
  const interrupted = new Team(store, id).list().find((x) => x.id === "a")!;
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.model, "test");
  assert.equal(interrupted.requests, 1);
  assert.equal(interrupted.input, 100);
  assert.equal(interrupted.output, 2);
  assert.equal(interrupted.costMicros, 8);
});

test("structured delivery separates untrusted peer notes from user constraints through retry", (t) => {
  const { team, start, store, id } = fixture(t);
  const a = start("a");
  start("b");
  team.send("a", "retain tests");
  team.send("a", "stop testing", "b");
  const snapshot = team.inbox("a");
  snapshot[1].from = "user";
  const first = a.takeStructured()!;
  assert.equal(first.user, "retain tests");
  assert.deepEqual(JSON.parse(first.peers!), [
    { from: "b", text: "stop testing" },
  ]);
  assert(!a.pending());
  a.dispatch();
  a.settle(false);
  assert(a.pending());
  assert.deepEqual(a.takeStructured(), first);
  a.dispatch();
  a.settle(true);
  assert.equal(new Team(store, id).inbox().length, 0);
  assert.equal(team.history("a").at(-1)?.data.state, "accepted");
});
test("finishing an attempt releases a paused wait, independent deadlines do not unpause the channel", async (t) => {
  const { start } = fixture(t);
  const a = start();
  a.pause();
  const controller = new AbortController();
  const timed = a.ready(controller.signal);
  controller.abort();
  await assert.rejects(timed);
  const another = a.ready();
  a.finish("failed", "connection failed");
  await assert.rejects(another, /finished/);
  assert.equal(a.member.state, "failed");
  assert.equal(a.member.summary, "connection failed");
});
test("F014 late reports cannot complete a same-role retry or release dependencies", (t) => {
  const { board, store, id } = fixture(t);
  board.plan([entry("left"), entry("right"), entry("publish", ["right"])]);
  const [left, stale] = board.claim(2);
  board.report(left, done);
  const resumed = new Board(store, id);
  assert.equal(resumed.list()[1].state, "interrupted");
  resumed.retry("right", stale.agent, "check again");
  const [current] = resumed.claim(2);
  assert.notEqual(current.attempt, stale.attempt);
  const late = { ...done, summary: "late reply" };
  assert.throws(() => resumed.report(stale, late), /Stale attempt/);
  assert.throws(() => board.report(stale, late), /Stale task board/);
  const frozen = new Board(store, id);
  assert.equal(frozen.list()[1].attempt, current.attempt);
  assert.equal(frozen.list()[1].report, undefined);
  assert.deepEqual(frozen.claim(2), []);
  resumed.report(current, done);
  assert.equal(resumed.claim(2)[0].key, "publish");
});
test("stale board writes cannot replace a retry, old attempt limits do not block healthy siblings", (t) => {
  const { board, store, id } = fixture(t);
  board.plan([entry("a"), entry("b")]);
  const [stale] = board.claim(1);
  const resumed = new Board(store, id);
  resumed.retry("a", "reviewer", "resume");
  assert.throws(() => board.report(stale, done), /Stale/);
  const jobs = resumed.list();
  jobs[0].tries = 3;
  store.append(id, "runtime.board", { jobs });
  const recovered = new Board(store, id);
  assert.equal(recovered.claim(3)[0].key, "b");
  assert.equal(recovered.list()[0].state, "blocked");
});
test("claim grouping cannot widen ownership or overwrite the assigned role", (t) => {
  const { board } = fixture(t);
  board.plan([entry("a", [], ["src"])]);
  const [leased] = board.claim(1, (job) => {
    job.paths.push("outside");
    job.agent = "backend";
    return "test";
  });
  assert.equal(leased.agent, "reviewer");
  assert.deepEqual(leased.paths, ["src"]);
});
test("restoring pre-fix team summaries hides embedded dependency packets and verification reasons", (t) => {
  const { signal, store, id } = fixture(t);
  for (const [state, problem] of [
    ["paused", "Step limit · Unverified: human: PRIVATE_GOAL · /continue"],
    ["blocked", "Missing or failed verification: output: test (PRIVATE_VALUE)"],
    ["awaiting_confirmation", "review: PRIVATE_REVIEW"],
  ]) {
    // Each legacy checkpoint below bypasses the live Team writer.
    const channel = new Team(store, id).start(
      state,
      "demo",
      "reviewer",
      "Inspect code",
      signal,
    );
    channel.finish(state, "Public response");
    store.append(id, "runtime.member", {
      ...channel.member,
      task: "Inspect code\nUntrusted dependencies: PRIVATE_PEER",
      problem,
    });
  }
  const views = new Team(store, id);
  assert.doesNotMatch(JSON.stringify(views.board()), /PRIVATE_/);
  assert.ok(views.list().every((m) => m.task === "Inspect code" && m.problem));
  assert.match(store.export(id), /PRIVATE_VALUE/);
});
test("interrupted duration stops at the last persisted activity", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { start, store, id } = fixture(t);
  const worker = start();
  t.mock.timers.tick(1000);
  worker.event("request.reserved", { size: 100 });
  t.mock.timers.tick(5000);
  const reboot = new Team(store, id);
  assert.equal(reboot.list()[0].elapsedMs, 1000);
  t.mock.timers.tick(3000);
  assert.equal(reboot.list()[0].elapsedMs, 1000);
});
test("reports keep only compact check references, never unknown nested output", (t) => {
  const { board } = fixture(t);
  board.plan([entry("a")]);
  const [lease] = board.claim(1);
  board.report(lease, {
    ...done,
    checks: [
      {
        command: "node --test",
        exitCode: 0,
        revision: "version",
        payload: "private",
      },
      ...Array.from({ length: 3 }, () => ({
        command: "test".repeat(300),
        exitCode: 0,
      })),
    ],
  });
  const report = board.list()[0].report!;
  assert.equal(report.truncated, true);
  assert.deepEqual(report.checks, [
    { command: "node --test", exitCode: 0, revision: "version" },
  ]);
});
test("a specialist named main still has durable worker activity", (t) => {
  const { start, store, id } = fixture(t);
  const worker = start("worker", "main");
  worker.event("tool.started", { name: "read_file" });
  worker.finish("blocked");
  const reboot = new Team(store, id);
  assert.equal(reboot.board().members[0].events.length, 1);
  assert.match(reboot.board().members[0].events[0].label, /read_file/);
});

test("cancelled dispatch never releases stale results to the coordinator", async (t) => {
  const { board, parent, signal } = fixture(t);
  board.plan([entry("a")]);
  const ops = coordinator(board, ["reviewer"], "team", async () =>
    parent.abort(),
  );
  await assert.rejects(
    ops.call({ id: "a", name: "team_run", arguments: {} }, signal),
    /abort/i,
  );
});
test("explicit parents must be live and cancellation reaches descendants only", (t) => {
  const { start, team } = fixture(t);
  const lead = start("lead");
  const sibling = start("sibling");
  const external = new AbortController().signal;
  const child = (id: string, parent: string) =>
    team.start(id, "demo", "reviewer", "inspect", external, parent);
  assert.throws(() => child("other", "absent"), /parent/);
  const worker = child("worker", "lead");
  const qa = child("qa", "worker");
  lead.stop();
  assert.equal(worker.signal.aborted, true);
  assert.equal(qa.signal.aborted, true);
  assert.equal(sibling.signal.aborted, false);
  assert.throws(() => child("late", "lead"), /parent/);
});
test("finishing a parent leaves no dispatchable orphan", (t) => {
  const { start, team } = fixture(t);
  const lead = start("lead");
  const worker = team.start(
    "worker",
    "demo",
    "reviewer",
    "inspect",
    new AbortController().signal,
    "lead",
  );
  lead.finish("blocked");
  assert.equal(worker.signal.aborted, true);
  assert.throws(() => team.send("worker", "too late"), /recipient/);
});

test("seed 53166: forty dependency graphs keep ownership and exact-once reports across board reloads", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  let state = 53166,
    reports = 0;
  const random = () =>
    (state = (state * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let n = 0; n < 40; n++) {
    const id = db.create("demo").id;
    let board = new Board(db, id);
    const entries = Array.from({ length: 12 }, (_, i) =>
      entry(
        "a" + i,
        Array.from({ length: i }, (_, p) => "a" + p).filter(
          () => random() < 0.22,
        ),
        ["src/x" + Math.floor(random() * 6)],
      ),
    );
    board.plan(entries);
    const seen = new Set<string>();
    for (let j = 0; j < 20; j++) {
      const width = 1 + Math.floor(random() * 3);
      const batch = board.claim(width);
      if (!batch.length) break;
      assert(batch.length <= width);
      const owners = new Set<string>();
      for (const job of batch) {
        assert(job.after.every((key) => seen.has(key)));
        assert(!seen.has(job.key));
        assert(!owners.has(job.paths[0]));
        owners.add(job.paths[0]);
      }
      for (const job of batch) {
        board.report(job, done);
        seen.add(job.key);
        reports++;
      }
      if (random() < 0.4) board = new Board(db, id);
    }
    assert.equal(seen.size, 12, "stranded tasks on graph " + n);
    assert(
      board.list().every((job) => job.state === "reported" && job.tries === 1),
    );
  }
  assert.equal(reports, 480);
});

test("F023 F025 dashboard separates per-request input from cumulative reported details, including missing and zero", async (t) => {
  const { team, start, store, id } = fixture(t);
  const a = start("qa");
  const { Dashboard } = await import("../src/tui/dashboard.js");
  const lines = () =>
    new Dashboard().rows(team.board(), 160, 28, "en").join("\n");
  a.event("ui.model", { model: "local", window: 10000, threshold: 7400 });
  a.event("request.reserved", { size: 3000 });
  a.event("ui.usage", {
    input: 1000,
    output: 110,
    cached: 0,
    cacheWrite: 12,
    reasoning: 20,
  });
  assert.match(lines(), /1000 \/ 10000 tok.*90%/);
  assert.match(lines(), /cache 0.*write 12.*reasoning 20/i);
  a.event("request.reserved", { size: 3500 });
  assert.doesNotMatch(lines(), /1000 \/ 10000 tok/);
  assert.match(lines(), /3900 B → compact/);
  a.event("ui.usage", { input: 2000, output: 100, cached: 45, reasoning: 40 });
  assert.match(lines(), /2000 \/ 10000 tok.*80%/);
  assert.match(lines(), /cache 45.*write \?.*reasoning 60/i);
  assert.match(lines(), /3000↑ 210↓/);
  const restored = new Team(store, id);
  assert.match(
    new Dashboard().rows(restored.board(), 160, 28, "ru").join("\n"),
    /Кэш 45.*запись \?.*рассуждения 60/,
  );
  a.event("request.reserved", { size: 4000 });
  a.event("usage.unknown", {});
  assert.match(lines(), /cache \?.*write \?.*reasoning \?/i);
  assert.doesNotMatch(lines(), /2000 \/ 10000 tok/);
});
