import { test } from "node:test";
import assert from "node:assert/strict";
import { workerFlight } from "../src/store/flight.js";
import { BudgetError } from "../src/store/ledger.js";
test("budget contention wakes workers only when a live sibling settles", async () => {
  const store = {},
    a = workerFlight(store, "team"),
    b = workerFlight(store, "team");
  const error = new BudgetError("Budget exhausted");
  const signal = new AbortController().signal;
  await assert.rejects(b.wait(error, signal), /Budget exhausted/);
  a.start();
  await assert.rejects(
    workerFlight(store, "another").wait(error, signal),
    /Budget exhausted/,
  );
  await assert.rejects(
    b.wait(new BudgetError("Agent token allowance exhausted"), signal),
    /token allowance/,
  );
  let woke = false;
  const waiting = b.wait(error, signal).then(() => {
    woke = true;
  });
  await Promise.resolve();
  assert.equal(woke, false);
  a.end();
  await waiting;
  assert.equal(woke, true);
  await assert.rejects(b.wait(error, signal), /Budget exhausted/);
});
test("waiting on a shared reservation is cancellable", async () => {
  const account = {},
    a = workerFlight(account, "team"),
    b = workerFlight(account, "team");
  const abort = new AbortController();
  a.start();
  const waiting = b.wait(new BudgetError("Budget exhausted"), abort.signal);
  abort.abort();
  await assert.rejects(waiting, /abort/i);
  a.end();
});
