import test from "node:test";
import assert from "node:assert/strict";
import { Store, settlement, price } from "../src/store/index.js";

const target = {
  model: "abc",
  protocol: "chat-completions",
  baseURL: "http://127.0.0.1:1",
};
const tariff = {
  currency: "USD",
  input: 1,
  output: 1,
  cacheWrite: 2,
  version: "local",
  source: "unit",
  ceiling: {
    ...target,
    maxRequestMicros: 200,
    expiresAt: "2099-01-01T00:00:00Z",
  },
};
const usage = { input: 100, output: 0 };

test("G08 partial provider totals must not release a strict reservation at a cheaper rate", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const id = db.create("mock").id;
    db.append(id, "budget", {
      currency: "USD",
      maxCost: 0.00035,
      strict: true,
    });
    const request = () =>
      db.reserve(id, "mock", usage, tariff, undefined, target);
    const first = request();
    assert.equal(db.settle(first, usage), 200);
    assert.equal(db.budgetStatus(id)?.remainingMicros, 150);
    assert.equal(db.usage(id).cacheWrite, null);
    assert.deepEqual(db.charges(id)[0].actual, usage);
    assert.equal(db.charges(id)[0].meta.unclassifiedInput, 100);
    assert.throws(request, /exhausted/);
  } finally {
    db.close();
  }
});

test("G08 distinguish explicit zero from missing cache categories on replay and manual reconciliation", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const id = db.create("mock").id;
    const request = () =>
      db.reserve(id, "mock", usage, { ...tariff, cached: 3 });
    for (const [detail, cost] of [
      [{}, 300],
      [{ cached: 0 }, 200],
      [{ cacheWrite: 0 }, 300],
      [{ cacheWrite: 0, cached: 0 }, 100],
      [{ cached: 25 }, 225],
      [{ cacheWrite: 25 }, 275],
      [{ cached: 25, cacheWrite: 25 }, 175],
    ] as const) {
      const data = { ...usage, ...detail };
      const first = request();
      assert.equal(db.settle(first, data), cost);
      const retry = request();
      db.markChargeUnknown(id, retry);
      assert.equal(db.reconcileCharge(id, retry, data, "billing record"), cost);
      assert.deepEqual(db.charges(id).at(-1)?.actual, data);
    }
    const rejected = request();
    db.markChargeUnknown(id, rejected);
    assert.throws(
      () =>
        db.reconcileCharge(
          id,
          rejected,
          { ...usage, cacheWrite: 99, cached: 2 },
          "invoice",
        ),
      /Inconsistent/,
    );
    assert.equal(db.usage(id).pending, 1);
  } finally {
    db.close();
  }
});

test("G08 partial input accounting bounds every compatible allocation and rounds once", () => {
  for (const cached of [0, 0.2, 0.7, 1.3, 2.4])
    for (const cacheWrite of [0, 0.1, 0.9, 1.55, 3.8]) {
      const t = { ...tariff, input: 0.6, cached, cacheWrite, output: 0.7 };
      for (let input = 0; input <= 11; input++)
        for (let knownRead = 0; knownRead <= input; knownRead++)
          for (
            let knownWrite = 0;
            knownWrite <= input - knownRead;
            knownWrite++
          )
            for (const mask of [0, 1, 2, 3]) {
              const u = {
                input,
                output: 3,
                ...(mask & 1 ? { cached: knownRead } : {}),
                ...(mask & 2 ? { cacheWrite: knownWrite } : {}),
              };
              const got = settlement(u, t).cost!;
              const full = price(
                { ...u, cached: knownRead, cacheWrite: knownWrite },
                t,
              )!;
              assert.ok(got >= full);
              if (mask === 3) assert.equal(got, full);
            }
    }
});
