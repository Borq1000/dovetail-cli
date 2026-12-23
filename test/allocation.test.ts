import test from "node:test";
import assert from "node:assert/strict";
import { allocated, checkAllocation } from "../src/runtime/allocation.js";
import type { Specialist } from "../src/runtime/registry.js";

test("N02 local quotas can only narrow the specialist grant", () => {
  const specialist: Specialist = {
    name: "ops",
    role: "qa",
    mode: "review",
    instructions: "Observe",
    description: "Ops",
    maxSteps: 3,
    timeoutMs: 1000,
    maxCost: 0.25,
    maxTokens: 4000,
  };
  assert.deepEqual(
    allocated(specialist, {
      maxSteps: 100,
      timeoutMs: 500,
      maxCost: 1,
      maxTokens: 100,
    }),
    { ...specialist, timeoutMs: 500, maxTokens: 100 },
  );
  assert.equal(specialist.maxTokens, 4000);
  for (const bad of [
    {},
    { maxTokens: 0 },
    { maxSteps: 1.2 },
    { maxCost: -1 },
    { maxCost: Infinity },
    { timeoutMs: 2147483648 },
    { maxTokens: 2, tools: ["test"] },
  ])
    assert.throws(() => checkAllocation(bad), /Invalid/);
});
