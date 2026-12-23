import test from "node:test";
import assert from "node:assert/strict";
import { assessRun } from "./check-v2.mjs";
import { ordered } from "./candidate.mjs";
import { tasks, dogfood } from "./tasks.mjs";
import { extended } from "./cases-v2.mjs";

test("all public fixtures declare their actual test counts", () => {
  for (const task of [...tasks, dogfood, ...extended]) {
    const observed = task.visible.match(
      /^(?:test\(|    def test_|func TestCase)/gm,
    ).length;
    assert.equal(task.counts.visible, observed, task.id);
  }
});

test("the unchanged failure and final pass refer to the designated command and revisions", () => {
  const task = extended.find((t) => t.id === "ts-dovetail-completion");
  const command = task.command.join(" ");
  const failed = {
    ok: false,
    check: { command, exitCode: 1, revision: "base" },
  };
  const passed = {
    ok: true,
    check: { command, exitCode: 0, revision: "edited" },
  };
  const test = { ok: true, paths: [task.testFile] };
  const source = { ok: true, paths: ["verification.ts"] };
  const check = (updates, changed = source.paths) =>
    ordered(task, updates, changed, "base", "edited");
  assert.ok(check([failed, test, source, passed]));
  assert.ok(check([failed, source, test, passed]));
  assert.ok(!check([failed, test, source, passed], []));
  for (const updates of [
    [test, failed, source, passed],
    [failed, source, passed, test],
    [failed, test, passed],
    [failed, source, passed, failed],
    [failed, source, { ...passed, ok: false }],
    [
      failed,
      source,
      { ...passed, check: { ...passed.check, command: "node --test smoke" } },
    ],
    [
      { ...failed, check: { ...failed.check, command: "node --test smoke" } },
      source,
      passed,
    ],
    [
      { ...failed, check: { ...failed.check, revision: "other" } },
      source,
      passed,
    ],
    [
      failed,
      source,
      { ...passed, check: { ...passed.check, revision: "stale" } },
    ],
  ])
    assert.equal(check(updates), false);
});

const run = (stdout, code = 0) => ({ stdout, stderr: "", code });
test("an assertion in a test name is neither a failure nor evidence of one", () => {
  const title = "✔ handles AssertionError (0.03ms)\nℹ tests 1\nℹ pass 1";
  assert.ok(assessRun("ts", run(title), 1).valid);
  assert.ok(!assessRun("ts", run("ℹ tests 1\nℹ pass 0"), 1).valid);
  assert.ok(assessRun("py", run("Ran 1 test in 0.001s\n\nOK\n"), 1).valid);
  assert.ok(!assessRun("ts", run(title, 1), 1, true).valid);
  assert.ok(
    assessRun(
      "ts",
      run("ℹ tests 1\n  AssertionError [ERR_ASSERTION]: mismatch", 1),
      1,
      true,
    ).valid,
  );
  assert.ok(
    !assessRun(
      "py",
      run("ImportError: AssertionError\nRan 1 test in 0.003s", 1),
      1,
      true,
    ).valid,
  );
  assert.ok(
    assessRun(
      "py",
      run("FAIL: test_one\nAssertionError: x\nRan 1 test in 0.003s", 1),
      1,
      true,
    ).valid,
  );
});

test("Go behavioral failures allow custom diagnostics, excluding compiler errors and panics", () => {
  const mismatch =
    "    public_test.go:12: got [4], want []\n--- FAIL: TestBoundary (0.00s)\n";
  assert.ok(assessRun("go", run(mismatch, 1), 1, true).valid);
  assert.ok(!assessRun("go", run(mismatch + "panic: crash", 1), 1, true).valid);
  assert.ok(
    !assessRun("go", run("public_test.go:12: unexpected result", 1), 1, true)
      .valid,
  );
});

test("zero, skipped, truncated and incomplete reports never grant credit", () => {
  for (const [lang, text] of [
    ["py", "Ran 1 test in 0.001s\nOK (expected failures=1)"],
    ["ts", "ℹ tests 1\nℹ skipped 1"],
    ["go", "--- PASS: TestOld (0.00s)\n    --- SKIP: TestOld/empty (0.00s)"],
  ])
    assert.ok(!assessRun(lang, run(text), 1).valid);
  assert.ok(!assessRun("ts", run("ℹ tests 0")).valid);
  assert.ok(!assessRun("ts", run("ℹ tests 1"), 2).valid);
  for (const prop of ["truncated", "timedOut", "cancelled"])
    assert.ok(!assessRun("ts", { ...run("ℹ tests 1"), [prop]: true }, 1).valid);
});
