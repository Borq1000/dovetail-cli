import test from "node:test";
import assert from "node:assert/strict";
import { Board } from "../src/runtime/board.js";
import { consultants, depthOptions } from "../src/runtime/hierarchy.js";
import { Store } from "../src/store/index.js";
import type { Specialist } from "../src/runtime/registry.js";

function fixture(t: test.TestContext, count = 1) {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const id = db.create("local", "plan").id;
  const board = new Board(db, id);
  board.plan(
    Array.from({ length: count }, (_, n) => ({
      key: "job" + n,
      objective: "Inspect " + n,
      agent: "architect",
      after: [],
      paths: [],
    })),
  );
  return { db, id, board, root: board.claim(1)[0] };
}
const done = { ok: true, summary: "review", paths: [], checks: [] };
test("F012 depth is opt-in and limited to explicit specialist teams", () => {
  assert.deepEqual(depthOptions("team", ""), { roster: "", depth: 1 });
  assert.deepEqual(depthOptions("team", "research --depth 3"), {
    roster: "research",
    depth: 3,
  });
  assert.equal(depthOptions("team", "--depth 2").depth, 2);
  for (const arg of [
    "--depth -1",
    "--depth 4",
    "--depth 2.5",
    "--depth 2 --depth 3",
    "--depth",
  ]) {
    assert.throws(() => depthOptions("team", arg));
  }
  for (const strategy of ["auto", "review", "single"])
    assert.throws(() => depthOptions(strategy, "--depth 2"));
});
test("F012 only narrower read-only recipients in the same profile can be offered", () => {
  const lead: Specialist = {
    name: "lead",
    role: "lead",
    mode: "review",
    description: "x",
    instructions: "x",
    tools: ["team_consult", "read_file"],
  };
  const child = { ...lead, name: "child", tools: ["read_file", "search_text"] };
  for (const readPaths of [[], ["docs"]]) {
    assert.deepEqual(
      consultants([child], [{ ...lead, readPaths }], "demo"),
      [],
    );
    assert.deepEqual(
      consultants([{ ...child, readPaths }], [lead], "demo"),
      [],
    );
  }
  const roster: Specialist[] = [
    lead,
    child,
    { ...child, name: "author", mode: "build" },
    { ...child, name: "mixed", mode: "plan" },
    { ...child, name: "server", mcp: ["server"] },
    { ...child, name: "skill", skills: ["skill"] },
    { ...child, name: "other", profile: "different" },
    { ...child, name: "open", tools: undefined },
  ];
  assert.deepEqual(
    consultants(roster, [lead], "local").map((s) => [s.name, s.tools]),
    [
      ["child", ["read_file"]],
      ["open", ["team_consult", "read_file"]],
    ],
  );
  assert.equal(
    consultants(roster, [{ ...lead, tools: [] }], "local").length,
    0,
  );
  assert.equal(
    consultants(roster, [{ ...lead, mode: "build" }], "local").length,
    0,
  );
  assert.equal(consultants(roster, [lead, child], "local").length, 0);
});
test("F012 board checks live lineage, shared slots, duplicates, stale attempts and interruption", (t) => {
  const { board, root, db, id } = fixture(t);
  const child = () => board.consult(root, "qa", "Trace reads", "local", 2);
  assert.throws(
    () => board.consult(root, "qa", "Trace reads", "local", 1),
    /depth/i,
  );
  assert.throws(
    () => board.consult(root, "qa", "  INSPECT    0", "local", 3),
    /duplicat/i,
  );
  assert.throws(
    () =>
      board.consult(
        { ...root, attempt: "forged" },
        "qa",
        "Trace reads",
        "local",
        3,
      ),
    /attempt/i,
  );
  const one = child();
  assert.throws(child);
  assert.throws(
    () => board.consult(one, "critic", "Probe limits", "local", 2),
    /depth/i,
  );
  assert.throws(
    () => board.consult(one, "architect", "Probe limits", "local", 3),
    /ancestor/i,
  );
  const two = board.consult(one, "critic", "Probe limits", "local", 3);
  assert.throws(
    () => board.consult(two, "security", "Observe scope", "local", 4),
    /depth/i,
  );
  assert.throws(() => board.report(root, done), /active/i);
  assert.throws(() => board.finishConsultation(one, done), /active/i);
  const recovered = new Board(db, id);
  assert.equal(recovered.list()[0].consultations?.[1].state, "interrupted");
  assert.throws(
    () => recovered.consult(one, "reviewer", "Blocked", "local", 3),
    /attempt/i,
  );
  recovered.retry(root.key, "architect", "Try again");
  assert.deepEqual(
    recovered.claim(3).map((x) => x.key),
    [root.key],
  );
  assert.throws(() => recovered.finishConsultation(two, done));
  assert.throws(() => board.finishConsultation(two, done), /stale/i);
});
test("F012 expansion cannot restart the shared assignment count on retry", (t) => {
  const { board, root } = fixture(t, 11);
  const consult = board.consult(root, "qa", "Review dependencies", "local", 2);
  board.finishConsultation(consult, { ...done, ok: false });
  board.report(root, done);
  assert.equal(board.list()[0].state, "blocked");
  board.retry(root.key, "architect", "Try again");
  const [next] = board.claim(1);
  assert.throws(
    () => board.consult(next, "qa", "Review output", "local", 2),
    /12/,
  );
  board.report(next, done);
  assert.equal(board.list()[0].state, "reported");
});
test("F012 all descendants draw from each ancestor's ledger including unresolved reservations and retries", (t) => {
  const { db, id } = fixture(t);
  const usage = { input: 70, output: 30 };
  const tariff = { currency: "USD", input: 1, output: 1 };
  const teamId = "board";
  const quota = { maxTokens: 299, maxCost: 0.000299 };
  const parent = { agentId: "lead", ...quota };
  const branch = () =>
    db.reserve(
      id,
      "local",
      usage,
      tariff,
      undefined,
      { teamId, agentId: "child" },
      { ancestors: [parent] },
    );
  const one = db.reserve(
    id,
    "local",
    usage,
    tariff,
    undefined,
    { teamId, agentId: "lead" },
    { quota },
  );
  db.settle(one, usage);
  const two = db.reserve(
    id,
    "local",
    usage,
    tariff,
    undefined,
    { teamId, agentId: "grandchild" },
    { ancestors: [parent, { agentId: "child" }] },
  );
  assert.throws(branch, /allowance/);
  db.markChargeUnknown(id, two);
  assert.throws(branch, /pending worker/);
  db.reconcileCharge(id, two, { input: 98, output: 1 }, "receipt");
  db.settle(branch(), usage);
  for (const cap of [{ maxCost: 0.000299 }, { maxTokens: 299 }])
    assert.throws(
      () =>
        db.reserve(
          id,
          "local",
          usage,
          tariff,
          undefined,
          { teamId, agentId: "lead" },
          { quota: cap },
        ),
      /allowance/,
    );
  assert.equal(db.charges(id).length, 3);
});
