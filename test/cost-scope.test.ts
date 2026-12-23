import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const tariff = { currency: "USD", input: 1, output: 3 };
const amount = { input: 100, output: 10 };
function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dt-cost-scope-"));
  const home = join(dir, "state");
  for (const folder of ["a", "b"]) mkdirSync(join(dir, folder));
  const opened: Store[] = [];
  const open = (project = "a") => {
    const db = new Store(join(dir, project), home);
    opened.push(db);
    return db;
  };
  t.after(() => {
    for (const db of opened) db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const restart = (db: Store) => {
    db.close();
    opened.splice(opened.indexOf(db), 1);
    return open();
  };
  return { open, restart };
}

test("F255 F256 F257 F258 F259 shared provider holds and team run attribution across branches and restart", (t) => {
  const { open, restart } = setup(t);
  let db = open();
  const s = db.create("same");
  const a = db.fork(s.id),
    b = db.fork(s.id);
  const reserve = (
    session: string,
    task: string,
    agent: string,
    run: string,
    attempt: string,
    currency = "USD",
  ) =>
    db.reserve(session, "same", amount, { ...tariff, currency }, undefined, {
      model: "same",
      taskId: task,
      goalId: task,
      agentId: agent,
      strategyRun: run,
      attemptId: attempt,
    });
  const first = reserve(s.id, "one", "main", "group1", "coordinator1");
  const second = reserve(a.id, "one", "alpha", "group1", "alpha1");
  const lost = reserve(b.id, "one", "bravo", "group1", "bravo1");
  assert.deepEqual(
    db.charges(a.id).map((r) => [r.meta.agentId, r.meta.attemptId]),
    [
      ["main", "coordinator1"],
      ["alpha", "alpha1"],
      ["bravo", "bravo1"],
    ],
  );
  assert.equal(db.settle(first, amount, { completed: true }), 130);
  db.settle(second, { input: 50, output: 10 }, { completed: true, retries: 1 });
  db.markChargeUnknown(b.id, lost, { completed: false });
  db.settle(
    reserve(s.id, "other", "main", "solo", "solo1"),
    { input: 6, output: 0 },
    { completed: true },
  );
  db = restart(db);
  for (const id of [s.id, a.id, b.id]) db.resume(id);
  db.settle(
    reserve(s.id, "one", "main", "group2", "coordinator2"),
    { input: 20, output: 2 },
    { completed: true },
  );
  db.settle(reserve(b.id, "one", "alpha", "group2", "alpha2", "EUR"), amount, {
    completed: true,
  });
  const group = (key: Parameters<Store["stats"]>[1], label: string) =>
    db.stats(s.id, key).rows.find((r) => r.label === label)!;
  assert.equal(group("session", s.id).byCurrency.USD.spentMicros, 162);
  assert.equal(group("session", a.id).byCurrency.USD.spentMicros, 80);
  assert.equal(group("session", b.id).byCurrency.USD.reservedMicros, 130);
  assert.equal(group("taskId", "one").retries, 1);
  assert.equal(group("taskId", "one").calls, 5);
  assert.equal(group("taskId", "one").byCurrency.USD.spentMicros, 236);
  assert.equal(group("agentId", "alpha").calls, 2);
  assert.equal(group("attemptId", "bravo1").pending, 1);
  assert.deepEqual(group("strategyRun", "group1").byCurrency.USD, {
    spentMicros: 210,
    reservedMicros: 130,
  });
  assert.equal(group("strategyRun", "group2").byCurrency.EUR.spentMicros, 130);
  assert.equal(group("strategyRun", "group2").byCurrency.USD.spentMicros, 26);
  assert.deepEqual(db.usage(a.id).byCurrency.USD, {
    spentMicros: 242,
    reservedMicros: 130,
  });
  const receipt = db.charges(b.id).find((r) => r.id === first)!;
  assert.deepEqual(receipt.tariff, tariff);
  assert.equal(receipt.meta.model, "same");
});

test("F260 two roots retain separate project totals across archive, deletion, restart and explicit project erasure", (t) => {
  const { open, restart } = setup(t);
  let db = open();
  const peer = open("b");
  function charge(db: Store, label: string, input: number) {
    const { id } = db.create(label);
    db.settle(
      db.reserve(id, label, amount, tariff),
      { input, output: 0 },
      { completed: true },
    );
    return id;
  }
  const a = charge(db, "hidden-alpha", 33),
    b = charge(db, "beta", 28);
  const x = charge(peer, "other-X", 99),
    y = charge(peer, "other-Y", 72);
  peer.archive(y, true);
  db.archive(a, true);
  db = restart(db);
  db.resume(b);
  assert.equal(db.projectSpend(b).rows[0].spentMicros, 61);
  assert.throws(() => db.projectSpend(x));
  db.resume(a);
  db.forget(a);
  db = restart(db);
  db.resume(b);
  assert.deepEqual(db.projectSpend(b).rows, [
    {
      currency: "USD",
      calls: 2,
      spentMicros: 61,
      reservedMicros: 0,
      pending: 0,
      anonymizedCalls: 1,
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(db.projectSpend(b)),
    /hidden-alpha|other-X|other-Y/,
  );
  assert.equal(peer.projectSpend(x).rows[0].spentMicros, 171);
  const fork = db.fork(b);
  db.forget(b);
  assert.equal(db.projectSpend(fork.id).rows[0].spentMicros, 61);
  db.forget(fork.id);
  const next = db.create("empty");
  assert.equal(db.projectSpend(next.id).rows[0].spentMicros, 61);
  db.forgetProject();
  assert.deepEqual(db.projectSpend(db.create("fresh").id).rows, []);
  assert.equal(peer.projectSpend(x).rows[0].spentMicros, 171);
});

test("F260 live and retained totals keep pending, unpriced and mixed currency receipts separate", (t) => {
  const { open, restart } = setup(t);
  let db = open();
  const a = db.create("alpha");
  const b = db.create("beta");
  db.settle(db.reserve(a.id, "alpha", amount), amount);
  db.settle(db.reserve(a.id, "alpha", amount, tariff), amount);
  db.settle(db.reserve(a.id, "alpha", amount, { ...tariff, currency: "EUR" }), {
    input: 5,
    output: 1,
  });
  const key = db.reserve(b.id, "beta", amount, tariff);
  db.markChargeUnknown(b.id, key);
  assert.throws(() => db.forget(b.id), /pending charges/);
  assert.throws(() => db.forgetProject(), /pending charges/);
  db.forget(a.id);
  db = restart(db);
  db.resume(b.id);
  const rows = (id: string) =>
    db
      .projectSpend(id)
      .rows.map((r) => [
        r.currency,
        r.calls,
        r.spentMicros,
        r.reservedMicros,
        r.pending,
        r.anonymizedCalls,
      ]);
  assert.deepEqual(rows(b.id), [
    [null, 1, null, null, 0, 1],
    ["EUR", 1, 8, 0, 0, 1],
    ["USD", 2, 130, 130, 1, 1],
  ]);
  db.reconcileCharge(b.id, key, { input: 15, output: 0 }, "synthetic receipt");
  db.forget(b.id);
  assert.deepEqual(rows(db.create("fresh").id), [
    [null, 1, null, null, 0, 1],
    ["EUR", 1, 8, 0, 0, 1],
    ["USD", 2, 145, 0, 0, 2],
  ]);
});

test("F256 F264 forgetting a linked session preserves actual dispatch counts without owner metadata", (t) => {
  const { open, restart } = setup(t);
  let db = open();
  const a = db.create("private-profile");
  const b = db.clearSession(a.id, "remaining");
  const c = db.clearSession(b.id, "next");
  for (const httpAttempts of [0, 2, 2]) {
    const key = db.reserve(a.id, "private-profile", amount, tariff, undefined, {
      agentId: "private-owner",
      goalId: "private-goal",
      model: "private-model",
    });
    db.settle(key, httpAttempts ? amount : { input: 0, output: 0 }, {
      httpAttempts,
      completed: !!httpAttempts,
      recipient: "private-endpoint",
    });
  }
  db.forget(a.id);
  db.forget(b.id);
  db = restart(db);
  const report = db.usage(c.id);
  assert.equal(report.httpAttempts, 4);
  assert.equal(report.retries, 2);
  assert.equal(report.errors, 1);
  assert.equal(db.stats(c.id, "session").rows[0].label, "[forgotten]");
  assert.doesNotMatch(JSON.stringify(db.charges(c.id)), /private-/);
  assert.equal(db.projectSpend(c.id).rows[0].anonymizedCalls, 3);
});

test("F256 linked deletion preserves the overrun gate and clears review evidence", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const a = db.create("origin");
  const b = db.clearSession(a.id, "linked");
  db.append(a.id, "budget", { currency: "USD", maxCost: 1 });
  const charge = db.reserve(a.id, "origin", amount, tariff);
  db.settle(charge, { input: 500, output: 0 });
  db.acknowledgeOverrun(a.id, charge, "sensitive evidence");
  db.forget(a.id);
  assert.equal(db.budgetStatus(b.id)?.remainingMicros, 999500);
  assert.doesNotMatch(JSON.stringify(db.charges(b.id)), /sensitive evidence/);
  const next = db.clearSession(b.id, "last");
  const open = db.reserve(b.id, "linked", amount, tariff);
  db.settle(open, { input: 500, output: 0 });
  db.forget(b.id);
  assert.equal(db.budgetStatus(next.id)?.frozen, true);
  db.acknowledgeOverrun(next.id, open, "second review");
  assert.equal(db.budgetStatus(next.id)?.remainingMicros, 999000);
});

test("F261 pending spans both UTC boundaries, constraints apply to a parallel fork and settlement counts once at start", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const s = db.create("demo"),
    branch = db.fork(s.id);
  let now = Date.parse("2026-03-31T23:59:00Z");
  t.mock.method(Date, "now", () => now);
  db.append(s.id, "budget", {
    currency: "USD",
    day: 0.0002,
    month: 0.0003,
    maxCost: 1,
  });
  const k = db.reserve(s.id, "a", amount, tariff);
  now += 120000;
  assert.equal(db.budgetStatus(branch.id)!.remainingMicros, 70);
  assert.throws(() => db.reserve(branch.id, "a", amount, tariff), /UTC day/);
  db.append(s.id, "budget", {
    currency: "USD",
    day: 0.0005,
    month: 0.0002,
    maxCost: 1,
  });
  assert.throws(() => db.reserve(branch.id, "a", amount, tariff), /UTC month/);
  db.settle(k, amount, { completed: true });
  assert.equal(db.budgetStatus(branch.id)!.remainingMicros, 200);
  for (const key of ["day", "month"] as const) {
    const { rows } = db.stats(s.id, key);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].label, key === "day" ? "2026-03-31" : "2026-03");
    assert.equal(rows[0].byCurrency.USD.spentMicros, 130);
  }
});

test("F258 settlement and failure metadata cannot rewrite reservation ownership or remove a quota", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("same");
  const owner = {
    teamId: "board",
    taskId: "assignment",
    agentId: "worker",
    role: "qa",
    attemptId: "first",
    stepId: "step",
    model: "same",
  };
  const reserve = () =>
    db.reserve(id, "same", amount, tariff, undefined, owner, {
      quota: { maxCost: 0.00026 },
    });
  const receipt = reserve(),
    lost = reserve();
  const wrong = {
    teamId: "another",
    taskId: null,
    agentId: "different",
    attemptId: null,
    stepId: "next",
    role: "critic",
    model: "changed",
    ancestorIds: ["parent"],
  };
  db.settle(receipt, amount, { ...wrong, completed: true, durationMs: 3 });
  db.markChargeUnknown(id, lost, { ...wrong, completed: false, durationMs: 7 });
  for (const { meta } of db.charges(id)) {
    for (const [key, value] of Object.entries(owner))
      assert.equal(meta[key], value);
    assert.equal(meta.ancestorIds, undefined);
  }
  assert.throws(reserve, /Reconcile pending worker usage/);
  const [row] = db.stats(id, "agentId").rows;
  assert.equal(row.errors, 1);
  assert.equal(row.meanDurationMs, 5);
  assert.deepEqual(row.byCurrency.USD, {
    spentMicros: 130,
    reservedMicros: 130,
  });
  db.reconcileCharge(id, lost, amount, "synthetic receipt");
  assert.throws(reserve, /Agent spending allowance exhausted/);
});
