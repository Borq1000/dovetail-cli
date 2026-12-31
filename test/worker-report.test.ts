import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Board, coordinator, type Report } from "../src/runtime/board.js";
import {
  WorkerReport,
  dependencies,
  workerStop,
} from "../src/runtime/worker-report.js";

test("resource notices cannot echo arbitrary worker messages", () => {
  assert.match(
    workerStop("paused", "Error: Budget exhausted"),
    /shared budget/,
  );
  assert.equal(
    workerStop("paused", "Error: Budget exhausted PRIVATE"),
    "Worker paused",
  );
  assert.equal(workerStop("failed", "PRIVATE"), "Worker failed");
});

const claims = {
  summary: "Check parser",
  decisions: ["Prefer UTF-8"],
  limitations: ["No production sample"],
  risks: ["Invalid bytes"],
  questions: ["Allow BOM?"],
  nextActions: ["Test malformed input"],
};

function report(answer: string) {
  const recorder = new WorkerReport();
  recorder.observe({ name: "read_file", ok: true, content: "PRIVATE_BODY" });
  recorder.observe({
    name: "test",
    ok: false,
    arguments: { token: "PRIVATE_ARG" },
  });
  return recorder.finish(
    {
      answer,
      next: "No answer",
      code: 6,
      paths: ["parser.ts"],
      checks: [
        {
          command: "node --test",
          exitCode: 1,
          revision: "prev",
          stale: true,
          summary: "PRIVATE_OUTPUT",
        },
      ],
      goal: {
        verification: {
          revision: "head",
          missing: ["PRIVATE_MISSING"],
          pending: ["PRIVATE_PENDING"],
          criteria: [],
          artifacts: [],
          passed: [1],
        },
      },
    },
    (text) => text.replaceAll("MASK_ME", "[redacted]"),
  );
}
test("F008 claims cannot supply observed actions, evidence, status or hidden fields", () => {
  const observed = report(
    JSON.stringify({
      ...claims,
      ok: true,
      checks: ["PRIVATE_FAKE"],
      paths: ["PRIVATE_PATH"],
      actions: ["PRIVATE_ACTION"],
      reasoning: "PRIVATE_REASONING",
      evidence: { revision: "PRIVATE_FAKE" },
      history: ["PRIVATE_HISTORY"],
    }),
  );
  assert.equal(observed.ok, false);
  assert.equal(observed.summary, claims.summary);
  assert.deepEqual(observed.paths, ["parser.ts"]);
  assert.deepEqual(observed.checks, [
    { command: "node --test", exitCode: 1, revision: "prev", stale: true },
  ]);
  assert.deepEqual(observed.actions, [
    { name: "read_file", ok: 1, failed: 0 },
    { name: "test", ok: 0, failed: 1 },
  ]);
  assert.deepEqual(observed.evidence, {
    revision: "head",
    passed: 1,
    pending: 1,
    missing: 1,
  });
  const { summary, ...fields } = claims;
  assert.deepEqual(observed.selfReport, { untrusted: true, ...fields });
  assert.equal(observed.truncated, true);
  assert.doesNotMatch(JSON.stringify(observed), /PRIVATE/);
});
test("F008 plain, fenced, oversized and malformed answers fail safely", () => {
  assert.equal(report("Plain MASK_ME").summary, "Plain [redacted]");
  assert.equal(report("Plain").selfReport, undefined);
  assert.equal(report("Plain").truncated, undefined);
  const fenced = report(
    "```json\n" + JSON.stringify({ ...claims, summary: "MASK_ME" }) + "\n```",
  );
  assert.equal(fenced.summary, "[redacted]");
  assert.deepEqual(fenced.selfReport?.questions, claims.questions);
  assert.equal(fenced.truncated, undefined);
  for (const unsafe of [
    'Report: {"summary":"ok","history":"PRIVATE_HISTORY"}',
    'Report follows\n```json\n{"summary":"ok","history":"PRIVATE_HISTORY"}\n```',
    '``` json\n{"summary":"ok","history":"PRIVATE_HISTORY"}\n``` and more',
    '{"summary":"PRIVATE_TORN"',
    JSON.stringify({ notes: "PRIVATE_ONLY" }),
    JSON.stringify({
      summary: "ok",
      decisions: [{ nested: "PRIVATE_NESTED" }],
    }),
    '{"summary":"' + "X".repeat(90000) + 'PRIVATE_TAIL"}',
  ]) {
    const value = report(unsafe);
    assert.equal(value.truncated, true);
    assert.doesNotMatch(JSON.stringify(value), /PRIVATE/);
  }
  const huge = report(
    JSON.stringify({
      ...claims,
      limitations: Array(12).fill("🙌".repeat(250)),
    }),
  );
  assert.equal(huge.truncated, true);
  assert.ok(huge.selfReport!.limitations.length < 12);
  assert(!JSON.stringify(huge).includes("\\ud83d"));
  assert.equal(report("x".repeat(3000)).truncated, true);
});
test("F008 model projections never forward test argv to a coordinator or dependent specialist", async (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const id = db.create("lead").id;
  const board = new Board(db, id);
  board.plan([
    {
      key: "a",
      agent: "author",
      objective: "Check parser",
      after: [],
      paths: [],
    },
  ]);
  const [job] = board.claim(1);
  const command = JSON.stringify({
    executable: "node",
    argv: ["-e", "console.log('PRIVATE_FIXTURE')"],
  });
  board.report(job, {
    ok: true,
    summary: "Done",
    paths: [],
    checks: [{ command, exitCode: 0, revision: "head" }],
  });
  const restored = new Board(db, id);
  assert.match(JSON.stringify(restored.list()), /PRIVATE_FIXTURE/);
  const control = coordinator(restored, ["author"], "team", async () => {});
  const packet = await control.call(
    { id: "1", name: "team_board", arguments: {} },
    new AbortController().signal,
  );
  for (const wire of [packet, dependencies(restored.list(), ["a"])]) {
    assert.doesNotMatch(wire, /PRIVATE_FIXTURE|argv/);
    const report = JSON.parse(wire)[0].report;
    assert.deepEqual(report.checks, [{ exitCode: 0, revision: "head" }]);
    assert.equal(report.truncated, true);
  }
});
test("F008 read-only consultations expose public findings without command lines or private context", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const board = new Board(db, db.create("demo").id);
  board.plan([
    {
      key: "parent",
      agent: "reviewer",
      objective: "Review the change",
      after: [],
      paths: [],
    },
  ]);
  const [parent] = board.claim(1);
  const child = board.consult(
    parent,
    "critic",
    "Check parser behavior",
    "demo",
    2,
  );
  const returned = board.finishConsultation(child, {
    ...report(JSON.stringify(claims)),
    paths: [],
    checks: [{ command: "PRIVATE_COMMAND", exitCode: 0 }],
  });
  assert.deepEqual(returned.selfReport?.decisions, claims.decisions);
  assert.equal(returned.truncated, true);
  assert.equal(returned.ok, false);
  assert.doesNotMatch(JSON.stringify(returned), /PRIVATE/);
});

test("F008 bounded board and dependency projections survive restart without unrelated assignments", async (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const id = db.create("demo").id;
  const board = new Board(db, id);
  const after = Array.from({ length: 11 }, (_, i) => "a" + i);
  board.plan(
    [...after, "last"].map((key) => ({
      key,
      agent: "reviewer",
      objective: "PRIVATE_" + key,
      paths: ["parser.ts"],
      after: key === "last" ? after : [],
    })),
  );
  for (const key of [...after, "last"]) {
    const [lease] = board.claim(1);
    const value: Report = report(
      JSON.stringify({
        ...claims,
        summary: "Я".repeat(1700),
        risks: ["⚠".repeat(300)],
      }),
    );
    board.report(lease, { ...value, ok: key !== "last" });
  }
  const reopened = new Board(db, id);
  const control = coordinator(reopened, ["reviewer"], "team", async () => {});
  const all = await control.call(
    { id: "a", name: "team_board", arguments: {} },
    new AbortController().signal,
  );
  const peers = dependencies(reopened.list(), after);
  for (const [text, count, limit] of [
    [all, 12, 24000],
    [peers, 11, 12000],
  ] as const) {
    assert(Buffer.byteLength(text) <= limit);
    const parsed = JSON.parse(text);
    assert.equal(parsed.length, count);
    assert(parsed.every((j: any) => j.report.truncated));
    assert.doesNotMatch(text, /PRIVATE/);
  }
  assert.equal(JSON.parse(all).at(-1).state, "blocked");
  assert.doesNotMatch(peers, /last/);
  assert.equal(
    JSON.parse(dependencies(reopened.list(), ["a1"]))[0].report.selfReport
      .decisions[0],
    claims.decisions[0],
  );
});
