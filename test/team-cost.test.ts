import test from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import { Dashboard, usageLabel } from "../src/tui/dashboard.js";

test("F024 format integer micros without a floating-point unit conversion", () => {
  assert.equal(
    usageLabel({ costMicros: Number.MAX_SAFE_INTEGER, currency: "USD" }),
    "? · ≈9007199254.740991 USD",
  );
});

test("F023 F024 recover a lost usage checkpoint and keep open holds separate until reconciliation", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("left");
  const team = new Team(db, id);
  const parent = new AbortController().signal;
  const worker = team.start("qa", "left", "qa", "Inspect", parent);
  const owner = { agentId: worker.member.id, attemptId: worker.member.attempt };
  const tariff = { currency: "EUR", input: 2, output: 8, cached: 0.5 };
  const reserve = () => {
    const key = db.reserve(
      id,
      "left",
      { input: 10000, output: 1000 },
      tariff,
      undefined,
      owner,
    );
    worker.event("request.reserved", { size: 10000 });
    return key;
  };
  const panel = (source: Team) =>
    new Dashboard().rows(source.board(), 160, 30, "en").join("\n");
  const first = reserve();
  assert.match(panel(team), /Held ≈0.028000 EUR/);
  const reads = t.mock.method(db, "teamCharges");
  for (let i = 0; i < 100; ++i) team.board();
  panel(team);
  assert.equal(
    reads.mock.callCount(),
    0,
    "redrawing cards must not re-read SQLite",
  );
  reads.mock.restore();
  db.markChargeUnknown(id, first);
  worker.event("usage.unknown", {});
  const second = reserve();
  assert.match(panel(team), /Held ≈0.056000 EUR/);
  // SQLite committed settlement. The process did not emit the ui.usage event.
  db.settle(second, {
    input: 10000,
    output: 1000,
    cached: 4000,
    cacheWrite: 0,
    reasoning: 300,
  });
  const resumed = new Team(db, id);
  assert.match(panel(resumed), /10000↑ 1000↓ \+ \? · ≈0.022000 EUR \+ \?/);
  assert.match(panel(resumed), /Held ≈0.028000 EUR/);
  assert.match(panel(resumed), /Cache \? · write \? · reasoning \?/);
  db.reconcileCharge(
    id,
    first,
    { input: 101, output: 10, cached: 1, cacheWrite: 0, reasoning: 1 },
    "fixture",
  );
  resumed.refreshCharges();
  for (const restored of [resumed, new Team(db, id)]) {
    const rows = panel(restored);
    assert.match(rows, /10101↑ 1010↓ · ≈0.022281 EUR/);
    assert.match(rows, /Cache 4001 · write 0 · reasoning 301/);
    assert.doesNotMatch(rows, /Held |\+ \?/);
  }
});

test("F024 a previous attempt's hold cannot migrate to a new worker or another profile", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("left");
  const team = new Team(db, id);
  const signal = new AbortController().signal;
  const worker = team.start("qa", "left", "qa", "Inspect", signal);
  const key = db.reserve(
    id,
    "left",
    { input: 1, output: 1 },
    undefined,
    undefined,
    { agentId: "qa", attemptId: worker.member.attempt },
  );
  worker.event("request.reserved", { size: 1 });
  db.markChargeUnknown(id, key);
  worker.event("usage.unknown", {});
  worker.finish("blocked");
  const rows = (source: Team) =>
    new Dashboard().rows(source.board(), 160, 30, "en").join("\n");
  assert.match(rows(new Team(db, id)), /Held \?/);
  team.start("qa", "right", "qa", "Retry", signal);
  assert.doesNotMatch(rows(team), /Held /);
  assert.doesNotMatch(rows(new Team(db, id)), /Held /);
  assert.equal(db.usage(id).pending, 1);
});

test("F024 partial or mixed pricing cannot turn into a single-currency total on replay", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("left");
  const team = new Team(db, id);
  const signal = new AbortController().signal;
  for (const other of ["USD", undefined]) {
    const worker = team.start(
      other ?? "unpriced",
      "left",
      "qa",
      "Inspect",
      signal,
    );
    for (const currency of ["EUR", other, "EUR"]) {
      const usage = { input: 1, output: 1 };
      const tariff = currency ? { input: 2, output: 3, currency } : undefined;
      const key = db.reserve(id, "left", usage, tariff, undefined, {
        agentId: worker.member.id,
        attemptId: worker.member.attempt,
      });
      worker.event("request.reserved", { size: 1 });
      worker.event("ui.usage", {
        ...usage,
        cost: db.settle(key, usage),
        currency,
      });
    }
    worker.finish("completed");
  }
  for (const source of [team, new Team(db, id)])
    for (const m of source.list()) assert.equal(usageLabel(m), "3↑ 3↓ · ?");
});

test("F024 holds never cross agent boundaries even with a shared attempt ID", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("left");
  const team = new Team(db, id);
  const signal = new AbortController().signal;
  const attempt = randomUUID();
  const start = (agent: string) =>
    team.start(
      agent,
      "left",
      "qa",
      "Inspect",
      signal,
      undefined,
      undefined,
      "user",
      attempt,
    );
  const a = start("a");
  start("b");
  db.reserve(
    id,
    "left",
    { input: 1, output: 1 },
    { input: 1, output: 2, currency: "USD" },
    undefined,
    { agentId: "a", attemptId: attempt },
  );
  a.event("request.reserved", { size: 1 });
  for (const source of [team, new Team(db, id)]) {
    const [left, right] = source.board().members;
    assert.deepEqual(left.holds, [{ amount: 3, currency: "USD" }]);
    assert.equal(right.holds, undefined);
  }
});
