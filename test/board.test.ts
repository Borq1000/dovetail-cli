import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { GoalQueue } from "../src/queue.js";
import {
  Board,
  coordinator,
  strategy,
  type Assignment,
} from "../src/runtime/board.js";
function fixture(t: test.TestContext) {
  const store = new Store(".", ":memory:");
  t.after(() => store.close());
  const id = store.create("demo").id;
  const board = new Board(store, id);
  return { board, id, store };
}
const task = (
  key: string,
  after: string[] = [],
  paths: string[] = [],
): Assignment => ({
  key,
  agent: "reviewer",
  objective: "Analyse " + key,
  after,
  paths,
});
test("scheduler prevents cycles, duplicate work and unowned dependencies before dispatch", (t) => {
  const { board } = fixture(t);
  for (const entries of [
    [task("a", ["b"]), task("b", ["a"])],
    [task("a", ["unknown"])],
    [task("a"), task("a")],
    [task("a"), { ...task("b"), objective: "Analyse a" }],
    [task("a", [], ["../outside"])],
  ])
    assert.throws(() => board.plan(entries));
  assert.equal(board.list().length, 0);
});
test("parallel claims respect path ownership, completion fence, rework and interrupted recovery", (t) => {
  const { board, id, store } = fixture(t);
  board.plan([
    task("one", [], ["src"]),
    task("two", [], ["src/a"]),
    task("three", [], ["test"]),
    task("qa", ["one", "two", "three"]),
  ]);
  const first = board.claim(3);
  assert.deepEqual(
    first.map((x) => x.key),
    ["one", "three"],
  );
  assert.throws(() => board.claim(3));
  board.report(first[0], {
    ok: true,
    summary: "finding",
    paths: [],
    checks: [],
  });
  assert.throws(() =>
    board.report(first[0], {
      ok: true,
      summary: "again",
      paths: [],
      checks: [],
    }),
  );
  const restarted = new Board(store, id);
  assert.equal(restarted.list()[2].state, "interrupted");
  restarted.retry("three", "critic", "check again");
  const next = restarted.claim(3);
  assert.deepEqual(
    next.map((x) => x.key),
    ["two", "three"],
  );
  for (const job of next)
    restarted.report(job, {
      ok: true,
      summary: "review",
      paths: [],
      checks: [],
    });
  const [last] = restarted.claim(1);
  assert.equal(last.key, "qa");
  restarted.report(last, {
    ok: false,
    summary: "issue",
    paths: [],
    checks: [],
  });
  restarted.retry("one", "backend", "fix");
  assert.equal(restarted.list().find((x) => x.key === "qa")?.state, "waiting");
  assert.equal(restarted.claim(1)[0].agent, "backend");
});
test("strategy stays single under insufficient resources and scales with independent work", () => {
  assert.equal(strategy("fix typo", 10000, 5000), "single");
  assert.equal(strategy("independent security review", 10000, 5000), "review");
  assert.equal(strategy("parallel frontend and backend", 10000, 5000), "team");
  assert.equal(strategy("parallel frontend and backend", 100, 5000), "single");
  assert.equal(strategy("parallel frontend and backend", 10000, 0), "single");
});
test("F247 cancellation fences a late report, manual retry and queued siblings across restart", (t) => {
  const { board, store, id } = fixture(t);
  const queue = new GoalQueue(store, id);
  const goal = queue.add("Verify both branches");
  queue.start(goal.id, "attempt");
  board.plan([task("one"), task("two")], goal.id);
  const [first] = board.claim(1);
  queue.interrupt(goal.id, "attempt", "stop");
  assert.throws(
    () =>
      board.report(first, {
        ok: true,
        summary: "late",
        paths: [],
        checks: [],
      }),
    /cancelled/i,
  );
  const restored = new Board(store, id);
  const before = restored.list();
  assert.throws(() => restored.retry("one", "qa", "again"), /cancelled/i);
  assert.throws(() => restored.claim(1), /cancelled/i);
  assert.deepEqual(new Board(store, id).list(), before);
  restored.discard();
  restored.plan([task("next")], queue.add("New task").id);
  assert.equal(restored.claim(1)[0].key, "next");
});
test("F241 legacy board keeps its original owner and reported jobs across later turns", async (t) => {
  const { board, store, id } = fixture(t);
  store.append(id, "runtime.strategy", { task: "original" });
  board.plan([task("one"), task("two", ["one"])]);
  board.report(board.claim(1)[0], {
    ok: true,
    paths: [],
    checks: [],
    summary: "Private report",
  });
  board.claim(1);
  store.append(id, "runtime.strategy", { task: "other" });
  const restored = new Board(store, id);
  const prior = restored.list();
  assert(restored.pendingFor("original"));
  assert(!restored.pendingFor("other"));
  const call = (
    goalId: string,
    name: string,
    args: Record<string, string> = {},
  ) =>
    coordinator(
      restored,
      ["reviewer"],
      "team",
      async () => assert.fail("unauthorized dispatch"),
      [],
      goalId,
    ).call(
      { id: "request", name, arguments: args },
      new AbortController().signal,
    );
  for (const name of ["team_board", "team_run", "team_retry"])
    await assert.rejects(call("other", name), /another goal/);
  await assert.rejects(
    call("original", "team_retry", {
      key: "one",
      agent: "reviewer",
      feedback: "Repeat",
    }),
    /Already reported/,
  );
  await assert.rejects(call("original", "team_plan"), /existing assignments/);
  assert.deepEqual(restored.list(), prior);
  assert.match(await call("original", "team_board"), /Private report/);
  restored.discard();
  store.append(id, "runtime.strategyEnd", {});
  restored.plan([task("independent")]);
  assert.equal(new Board(store, id).list()[0].goalId, undefined);
});

import { memoryRecipient } from "../src/store/memory.js";
test("unfinished assignments survive rejected transfer, explicit discard permits a new recipient", (t) => {
  const { board, store, id } = fixture(t);
  board.plan([task("a")]);
  assert.throws(() => store.transfer(id, "new", "handoff"), /board/);
  assert.equal(new Board(store, id).list().length, 1);
  board.discard();
  assert.equal(store.transfer(id, "new", "handoff").profile, "new");
});
test("recipient grant changes when a provider key rotates in place", () => {
  const profile = {
    model: "m",
    protocol: "chat",
    baseURL: "https://example.invalid",
    apiKeyEnv: "DT_KEY_ROTATION_TEST",
  };
  try {
    process.env.DT_KEY_ROTATION_TEST = "first";
    const recipient = memoryRecipient("p", profile);
    process.env.DT_KEY_ROTATION_TEST = "second";
    assert.notEqual(recipient, memoryRecipient("p", profile));
  } finally {
    delete process.env.DT_KEY_ROTATION_TEST;
  }
});

test("F047 custom assignment refusal leaves the active board unchanged before plan or retry", async (t) => {
  const { board } = fixture(t);
  const control = coordinator(
    board,
    ["reviewer", "critic"],
    "team",
    async () => assert.fail("no dispatch"),
    [],
    undefined,
    (job) => {
      if (job.agent !== "reviewer" || job.paths.length)
        throw Error("outside approved assignment");
    },
  );
  const call = (name: string, args: Record<string, unknown>) =>
    control.call(
      { name, id: name, arguments: args },
      new AbortController().signal,
    );
  await assert.rejects(
    call("team_plan", { assignments: [task("aa"), task("bb", [], ["src"])] }),
    /outside approved/,
  );
  assert.deepEqual(board.list(), []);
  await call("team_plan", { assignments: [task("aa")] });
  const [job] = board.claim(1);
  board.report(job, {
    ok: false,
    summary: "needs review",
    paths: [],
    checks: [],
  });
  const before = board.list();
  await assert.rejects(
    call("team_retry", { key: "aa", agent: "critic", feedback: "review" }),
    /outside approved/,
  );
  assert.deepEqual(board.list(), before);
});

test("strict worker budget sizes a wave after completion holds without burning retries", (t) => {
  const { board } = fixture(t);
  board.plan([task("one"), task("two"), task("three")]);
  const cost = () => 6300000;
  assert.throws(
    () =>
      board.claim(3, undefined, {
        remainingMicros: 3400000,
        requestMicros: cost,
      }),
    /Insufficient worker budget/,
  );
  assert.ok(board.list().every((j) => j.state === "waiting" && j.tries === 0));
  const wave = board.claim(3, undefined, {
    remainingMicros: 12600000,
    requestMicros: cost,
  });
  assert.deepEqual(
    wave.map((j) => j.key),
    ["one", "two"],
  );
  assert.equal(board.list()[2].tries, 0);
});

test("a costly or conflicting job does not block affordable independent work", (t) => {
  const { board } = fixture(t);
  board.plan([
    task("costly"),
    task("left", [], ["src"]),
    task("conflict", [], ["src/foo"]),
    task("right", [], ["tests"]),
  ]);
  const wave = board.claim(3, undefined, {
    remainingMicros: 20,
    requestMicros: (j) => (j.key === "costly" ? 21 : 10),
  });
  assert.deepEqual(
    wave.map((j) => j.key),
    ["left", "right"],
  );
});

test("worker allocations are absent by default and cannot be smuggled into a plan", async (t) => {
  const { board } = fixture(t);
  const control = coordinator(board, ["reviewer"], "team", async () => {});
  assert.doesNotMatch(JSON.stringify(control.tools), /"allocation"/);
  await assert.rejects(
    control.call(
      {
        id: "plan",
        name: "team_plan",
        arguments: {
          assignments: [{ ...task("qa"), allocation: { maxTokens: 1 } }],
        },
      },
      new AbortController().signal,
    ),
    /Omit allocation/,
  );
  assert.deepEqual(board.list(), []);
});
