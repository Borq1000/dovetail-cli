import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { GoalQueue } from "../src/queue.js";
import { revision } from "../src/evidence.js";
import { evaluate } from "../src/obligations.js";
import { goalParts, parseProposal } from "../src/runtime/proposed-goal.js";

function draft(t: TestContext, readable = () => true) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-revproposal-")),
  );
  const db = new Store(root, ":memory:", (s) =>
    s.replaceAll("private-value", "[redacted]"),
  );
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const id = db.create("local").id;
  const queue = new GoalQueue(db, id, readable);
  const { goal, mapping } = parseProposal(
    "make report | check formatting",
    JSON.stringify([
      { part: 1, checks: ["file:out.txt=OK"] },
      { part: 2, checks: ["review:line breaks"] },
    ]),
  );
  const proposal = { revision: revision(root), mapping };
  const save = () =>
    queue.addProposal(goal.objective, goal.acceptanceChecks, proposal);
  return { root, db, id, queue, goal, proposal, save };
}

test("F234 the queue refuses a proposal after its reviewed workspace changes", (t) => {
  const { root, save, queue } = draft(t);
  writeFileSync(join(root, "later.txt"), "new requirement");
  assert.throws(save, /expired/);
  assert.deepEqual(queue.list(), []);
});

test("F234 a pending operation fences proposal persistence, even on unchanged bytes", (t) => {
  const { db, id, save, queue } = draft(t);
  db.begin(id, "other-effect", {});
  assert.throws(save, /unknown/);
  assert.deepEqual(queue.list(), []);
});

test("F234 proposal persistence requires live read access", (t) => {
  const { save, queue } = draft(t, () => false);
  assert.throws(save, /Read access/);
  assert.deepEqual(queue.list(), []);
});

test("F234 a removed manual gate or inconsistent mapping cannot be saved", (t) => {
  const { save, queue, goal, proposal } = draft(t);
  const approval = goal.acceptanceChecks.pop()!;
  assert.throws(save);
  goal.acceptanceChecks.push(approval);
  proposal.mapping[0].requirement = "another goal";
  assert.throws(save);
  assert.deepEqual(queue.list(), []);
});

test("F234 if storage redaction changes a reviewed requirement the transaction rolls back", (t) => {
  const { save, queue, goal, proposal } = draft(t);
  goal.acceptanceChecks[0] = proposal.mapping[0].evidence[0] =
    "file:out.txt=private-value";
  assert.throws(save, /Sensitive/);
  assert.deepEqual(queue.list(), []);
});

test("F234 revalidate manual approval under the writer lock without TaskCompleted hooks", (t) => {
  const { root, db, id, queue, save } = draft(t);
  const item = save();
  const path = join(root, "out.txt");
  queue.start(item.id, "attempt");
  writeFileSync(path, "OK");
  const goal = {
    ...item,
    queueId: item.id,
    attemptId: "attempt",
    mode: "build" as const,
    artifacts: ["out.txt"],
    plan: [],
    doneEvidence: [],
    runLimits: {},
    verification: evaluate(
      { ...item, doneEvidence: [] },
      revision(root),
      () => root,
    ),
  };
  db.append(id, "goal.updated", goal, "attempt");
  db.append(id, "state.changed", { state: "awaiting_confirmation" }, "attempt");
  const pending = queue.finish(
    item.id,
    { status: "awaiting_confirmation", goal },
    "attempt",
  );
  const { attemptId, evaluation } = pending.receipt!;
  // Model a disk change after queue.approve's last read but before its
  // transaction. The ConPTY test exercises the same gap with two SQLite writers.
  const append = db.appendCompletion.bind(db);
  const race = t.mock.method(
    db,
    "appendCompletion",
    (...args: Parameters<typeof append>) => {
      writeFileSync(path, "WRONG");
      return append(...args);
    },
  );
  const approve = () => queue.approve(item.id, attemptId, evaluation.revision);
  assert.throws(approve, /completion evidence/);
  race.mock.restore();
  assert.equal(queue.list()[0].state, "stale");
  assert.equal(
    db
      .events(id)
      .filter((e) => e.type === "task.queue")
      .at(-1)?.data.state,
    "awaiting_confirmation",
  );
  writeFileSync(path, "OK");
  assert.equal(approve().state, "completed");
  assert.equal(db.hookEvents(id).length, 0);
});

test("F234 reject inaccessible evidence, ambiguous Unicode and conflicting exact assertions", () => {
  const parse = (...checks: string[]) =>
    parseProposal("report", JSON.stringify([{ part: 1, checks }]));
  for (const checks of [
    ["file:node_modules/pkg.txt=OK"],
    ["contains:secrets.txt=OK"],
    ["test:node --test NUL.txt"],
    ["test:file:report.txt=OK"],
    ["node --test smoke.js"],
    ["file:report.txt=OK", "file:report.txt=FAIL"],
    ["contains:report.txt=OK", "file:report.txt=FAIL"],
    ["file:report.txt=\ud800"],
    ['contains:report.txt="\\ud800"'],
    ["review:check\u2028this"],
  ])
    assert.throws(
      () => parse(...checks),
      /Invalid goal proposal/,
      JSON.stringify(checks),
    );
  assert.doesNotThrow(() =>
    parse("contains:report.txt=✅", "file:report.txt=OK ✅"),
  );
  for (const name of ["first | | third", "first\n | third", "first | \nthird"])
    assert.throws(() => goalParts(name));
  assert.throws(() =>
    parseProposal("create ../out.txt", '[{"part":1,"checks":["review:look"]}]'),
  );
});

test("F234 automatic acceptance also checks the tree inside the writer transaction", (t) => {
  const { root, db, id, queue } = draft(t);
  const item = queue.add("Create out.txt containing the exact text OK");
  const path = join(root, "out.txt");
  queue.start(item.id, "attempt");
  writeFileSync(path, "OK");
  const goal = {
    ...item,
    queueId: item.id,
    attemptId: "attempt",
    mode: "build" as const,
    artifacts: ["out.txt"],
    plan: [],
    doneEvidence: [],
    runLimits: {},
    verification: evaluate(
      { ...item, doneEvidence: [] },
      revision(root),
      () => root,
    ),
  };
  db.append(id, "goal.updated", goal, "attempt");
  db.append(id, "state.changed", { state: "completed" }, "attempt");
  const commit = () =>
    queue.finish(item.id, { status: "completed", goal }, "attempt");
  const append = db.appendCompletion.bind(db);
  const race = t.mock.method(
    db,
    "appendCompletion",
    (...args: Parameters<typeof append>) => {
      writeFileSync(path, "WRONG");
      return append(...args);
    },
  );
  assert.throws(commit, /evidence/);
  race.mock.restore();
  assert.equal(queue.list()[0].state, "active");
  writeFileSync(path, "OK");
  assert.equal(commit().state, "completed");
  assert.equal(db.hookEvents(id).length, 0);
});
