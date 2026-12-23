import test from "node:test";
import assert from "node:assert/strict";
import { compareStrategies } from "../src/runtime/metrics.js";

test("strategy metrics separate repeat attempts, incomplete reservations, non-goals and stale receipts", () => {
  const a = {
    strategy: "team" as const,
    task: "one",
    durationMs: 500,
    ended: true,
    rework: false,
  };
  const fee = {
    strategyRun: "x",
    main: true,
    tokens: 90,
    cost: 500,
    currency: "USD",
  };
  const goals = new Map([
    ["one", { state: "completed", reopened: false }],
    ["two", { state: "stale", reopened: true }],
  ]);
  const runs = [
    { ...a, id: "x" },
    { ...a, id: "y" },
    { ...a, id: "z", task: "two" },
  ];
  const [summary] = compareStrategies(
    runs,
    [fee, { ...fee, main: false, tokens: 60 }],
    goals,
  );
  assert.equal(summary.coordinatorTokens, 90);
  assert.equal(summary.tokens, 150);
  assert.equal(summary.estimatedMicrosPerCompletedGoal, 1000);
  assert.equal(summary.verifiedPerAttempt, 1 / 3);
  assert.equal(summary.firstAttemptSuccess, 0);
  assert.equal(summary.reworkRate, 1 / 3);
  assert.equal(summary.invalidatedReceiptRate, 0.5);
  const [gap] = compareStrategies(
    runs,
    [fee, { ...fee, cost: null, tokens: null }],
    goals,
  );
  assert.equal(gap.tokens, null);
  assert.equal(gap.estimatedMicrosPerCompletedGoal, null);
  assert.equal(
    compareStrategies([{ ...a, id: "p", task: undefined }], [], goals)[0]
      .verifiedPerAttempt,
    null,
  );
});
