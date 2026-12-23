import test from "node:test";
import assert from "node:assert/strict";
import fs, {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, demoTool } from "../src/core/index.js";
import { blockingChecks, criteria, evaluate } from "../src/obligations.js";
import { Store } from "../src/store/index.js";
import { revision } from "../src/evidence.js";
import { GoalQueue } from "../src/queue.js";
import { Journal, current, sha } from "../src/tools/files.js";

function fixture(t: test.TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "proof-")));
  const root = join(dir, "root");
  mkdirSync(root);
  const db = new Store(root, join(dir, "home"));
  const id = db.create("demo").id;
  const queue = new GoalQueue(db, id, () => true);
  const artifact = join(root, "report.txt");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = async (
    objective: string,
    acceptanceChecks: string[] = [],
    failure = false,
  ) => {
    const task = queue.add(objective, [], acceptanceChecks);
    queue.command("start " + task.id);
    let step = 0;
    const out = await runAgent({
      mode: "build",
      task: objective,
      goal: { objective, acceptanceChecks, queueId: task.id },
      currentRevision: () => revision(root),
      verificationRoot: () => root,
      signal: new AbortController().signal,
      tools: [{ ...demoTool, name: "test" }],
      verifyObjective: true,
      emit: (type, data) => db.append(id, type, data),
      adapter: {
        async *generate() {
          if (!step++)
            yield {
              type: "tool.complete",
              call: { id: "t", name: "test", arguments: {} },
            };
          else yield { type: "text.delta", text: "Done" };
          yield { type: "completed" };
        },
      },
      execute: async () => ({
        ok: !failure,
        content: "smoke",
        check: {
          command: "node --test smoke",
          exitCode: failure ? 1 : 0,
          revision: revision(root),
          summary: "smoke",
        },
      }),
    });
    return { task, out };
  };
  return { root, home: join(dir, "home"), queue, artifact, run, db, id };
}
const objective = "Create report.txt containing the exact text Hello";

test("G03 unrelated smoke never creates a completion receipt without the promised output", async (t) => {
  const { run } = fixture(t);
  const { out } = await run(objective);
  assert.notEqual(out.status, "completed");
  assert.match(out.next, /report.txt/);
});
test("G03 wrong output blocks even an explicitly named command", async (t) => {
  const { run, artifact } = fixture(t);
  writeFileSync(artifact, "Hello plus something");
  const { out } = await run(objective, ["node --test smoke"]);
  assert.notEqual(out.status, "completed");
});
test("G03 subjective objectives require confirmation despite green tests", async (t) => {
  const { run } = fixture(t);
  const { out } = await run("Determine whether design is attractive");
  assert.equal(out.status, "awaiting_confirmation");
});

test("F154 tracked failures invalidate only matching receipts, even with no hooks installed", async (t) => {
  const { db, id, run, queue, root } = fixture(t);
  db.knowledge.toggle(id, true);
  const task = "Inspect the layout";
  const first = await run(task, ["node --test smoke"]);
  const item = queue.finish(first.task.id, first.out);
  const receipt = item.receipt!;
  const pass = receipt.checks[0];
  const fail = { ...pass, exitCode: 1 };
  const record = (check: typeof pass) =>
    db.append(id, "tool.result", { check });
  const project = () => db.knowledge.status(() => revision(root));
  const states = () => [queue.list()[0].state, project().tasks[0].state];
  const approve = () =>
    queue.approve(item.id, receipt.attemptId, pass.revision);
  record({ ...fail, revision: "other" });
  record({ ...fail, command: pass.command + " other" });
  assert.deepEqual(states(), [
    "awaiting_confirmation",
    "awaiting_confirmation",
  ]);
  queue.command("priority " + item.id + " 1");
  record(fail);
  assert.deepEqual(states(), ["stale", "stale"]);
  assert.throws(approve, /stale/);
  record(pass);
  assert.deepEqual(states(), ["stale", "stale"]);
  assert.equal(
    project().checks.filter((c) => c.command === pass.command).length,
    1,
  );
  assert.throws(approve, /stale/);
  const restored = queue.previous(item.id)!;
  assert.equal(restored.verification, undefined);
  assert.deepEqual(restored.doneEvidence.at(-1), {
    ...fail,
    summary: "",
    stale: true,
    blockingOnly: true,
  });
  assert.deepEqual(
    db.events(id).findLast((e) => e.type === "goal.updated")!.data.doneEvidence,
    [pass],
  );
  const second = await run(task, ["node --test smoke"]);
  const pending = queue.finish(second.task.id, second.out);
  assert.equal(pending.state, "awaiting_confirmation");
  db.knowledge.toggle(id, false);
  record({ ...fail, summary: "PRIVATE_RECHECK" });
  db.knowledge.toggle(id, true);
  assert.equal(queue.list().find((i) => i.id === pending.id)?.state, "stale");
  const tracked = project();
  assert.equal(
    tracked.tasks.find((i) => i.id === pending.id)?.state,
    "awaiting_confirmation",
  );
  assert.doesNotMatch(JSON.stringify(tracked), /PRIVATE_RECHECK/);
});

test("F154 a failed operation vetoes approval even when tool.result rolls back", async (t) => {
  const { db, id, run, queue, root } = fixture(t);
  db.knowledge.toggle(id, true);
  const first = await run("Inspect design");
  const item = queue.finish(first.task.id, first.out);
  const {
    attemptId,
    checks: [pass],
  } = item.receipt!;
  db.begin(id, "recheck", {
    name: "test",
    spec: { executable: "node", argv: ["--test", "smoke"] },
    before: pass.revision,
  });
  const result = { ok: false, check: { ...pass, exitCode: 1 } };
  db.finish(id, "recheck", result);
  // Force a real transaction rollback after the tool.result insert.
  assert.throws(
    () =>
      db.appendStep(id, "retry", result, {
        ...first.out.goal,
        invalid: 1n,
      } as typeof first.out.goal),
    /BigInt/,
  );
  assert.equal(db.events(id).filter((e) => e.type === "tool.result").length, 1);
  assert.throws(
    () => queue.approve(item.id, attemptId, pass.revision),
    /stale/,
  );
  assert.equal(
    queue.previous(item.id)!.doneEvidence.at(-1)?.blockingOnly,
    true,
  );
  assert.equal(
    db.knowledge.status(() => revision(root)).tasks[0].state,
    "stale",
  );
});

test("G03 accepting an exact artifact requires current bytes, stale completion cannot be reused", async (t) => {
  const { run, queue, artifact } = fixture(t);
  writeFileSync(artifact, "Hello");
  const { task, out } = await run(objective);
  assert.equal(out.status, "completed", out.next);
  assert.equal(queue.finish(task.id, out).state, "completed");
  assert.equal(
    JSON.parse(queue.command("done " + task.id)).receipt.evaluation.artifacts[0]
      .bytes,
    5,
  );
  writeFileSync(artifact, "changed");
  assert.equal(queue.list()[0].state, "stale");
  assert.throws(() => queue.command("done " + task.id), /evidence/);
  queue.command("start " + task.id);
  assert.throws(() => queue.finish(task.id, out), /evidence/);
});
test("G03 manual approval is revision and attempt scoped", async (t) => {
  const { run, queue, artifact } = fixture(t);
  const { task, out } = await run("Determine whether design is attractive", [
    "human:approve font",
  ]);
  const item = queue.finish(task.id, out);
  assert.equal(item.state, "awaiting_confirmation");
  const { attemptId, evaluation } = item.receipt!;
  assert.throws(() => queue.approve(task.id, "wrong", evaluation.revision));
  writeFileSync(artifact, "drift");
  assert.throws(() => queue.approve(task.id, attemptId, evaluation.revision));
});
test("G03 a reconciled operation cannot hide an interrupted patch from goal approval", async (t) => {
  const { root, home, run, queue, db, id, artifact } = fixture(t);
  writeFileSync(artifact, "Hello");
  const { task, out } = await run(objective, ["human:review"]);
  const { attemptId, evaluation } = queue.finish(task.id, out).receipt!;
  const peer = db.fork(id).id;
  const other = new GoalQueue(db, peer, () => true);
  const journal = new Journal(root, home, id);
  const before = current(root, "report.txt").version!;
  const after = { ...before, hash: sha("new") };
  const rename = fs.renameSync;
  const failure = t.mock.method(
    fs,
    "renameSync",
    (...args: Parameters<typeof rename>) => {
      if (args[1] === artifact) throw Error("ENOSPC");
      rename(...args);
    },
  );
  db.begin(id, "edit", {});
  assert.throws(
    () =>
      journal.commit(
        "edit",
        [{ path: "report.txt", before, after }],
        new Map([
          [before.hash, "Hello"],
          [after.hash, "new"],
        ]),
      ),
    /ENOSPC/,
  );
  failure.mock.restore();
  // A legacy /continue with read permission off could reconcile the operation
  // while leaving the actual journal pending on disk.
  db.finish(id, "edit", { reconciled: "manual" });
  assert.equal(revision(root), evaluation.revision);
  assert.equal(journal.inspectRecovery()?.paths[0].state, "unchanged");
  assert.equal(
    db.refreshEvidence(id, () => revision(root)),
    true,
  );
  assert.equal(queue.list()[0].state, "stale");
  assert.throws(() => queue.approve(task.id, attemptId, evaluation.revision));
  assert.throws(() => queue.start(task.id), /recover/);
  assert.equal(other.list()[0].state, "stale");
  assert.throws(() => other.approve(task.id, attemptId, evaluation.revision));
  assert.throws(() => other.start(task.id), /recover/);
  assert.throws(() => db.transfer(peer, "new", "handoff"), /recover/);
  journal.recover(journal.inspectRecovery()!);
  assert.equal(other.list()[0].state, "awaiting_confirmation");
  assert.equal(db.transfer(peer, "new", "handoff").profile, "new");
  assert.equal(
    db.refreshEvidence(id, () => revision(root)),
    false,
  );
  assert.equal(
    queue.approve(task.id, attemptId, evaluation.revision).state,
    "completed",
  );
});

test("G03 failed check overrides all successful artifact conditions", async (t) => {
  const { run, queue, artifact } = fixture(t);
  writeFileSync(artifact, "Hello");
  const { task, out } = await run(
    "Describe output",
    ["file:report.txt=Hello", "maxBytes:report.txt=5"],
    true,
  );
  assert.notEqual(out.status, "completed");
  assert.equal(queue.finish(task.id, out).state, "paused");
});

test("F237 regression needs an earlier failure on different bytes of the same suite", () => {
  const command = "node --test";
  const pass = { command, revision: "fixed", exitCode: 0, summary: "" };
  const failure = { ...pass, revision: "broken", exitCode: 1 };
  const matched = (...doneEvidence: (typeof pass)[]) =>
    evaluate(
      {
        objective: "Fix rounding",
        constraints: [],
        acceptanceChecks: ["regression:" + command],
        doneEvidence,
      },
      "fixed",
      () => ".",
    ).passed.includes(0);
  assert.equal(matched(pass, failure), false);
  assert.equal(matched({ ...failure, exitCode: NaN }, pass), false);
  assert.equal(
    matched({ ...failure, command: "node --test other.js" }, pass),
    false,
  );
  assert.equal(matched({ ...failure, revision: "fixed" }, pass), false);
  assert.equal(
    matched(failure, pass, { ...failure, revision: "fixed" }),
    false,
  );
  assert.equal(matched(failure, pass), true);
});

test("F237 an out-of-order legacy regression receipt cannot be approved", async (t) => {
  const { queue, run, db, id } = fixture(t);
  const { task, out } = await run("Round half cents upwards", [
    "node --test smoke",
  ]);
  const item = queue.finish(task.id, out);
  const receipt = item.receipt!;
  item.acceptanceChecks = ["regression:node --test smoke"];
  receipt.evaluation.criteria = criteria(item);
  receipt.checks.push({ ...receipt.checks[0], exitCode: 1, revision: "other" });
  db.append(id, "task.queue", item);
  assert.equal(queue.list()[0].state, "stale");
  assert.throws(
    () =>
      queue.approve(task.id, receipt.attemptId, receipt.evaluation.revision),
    /stale/,
  );
});
test("G03 stale or missing proof of a named suite cannot authorize approval", async (t) => {
  const { queue, run, db, id } = fixture(t);
  const { task, out } = await run("Review rounding", ["node --test smoke"]);
  const item = queue.finish(task.id, out);
  const receipt = item.receipt!;
  const pass = receipt.checks[0];
  for (const checks of [
    [],
    [{ ...pass, stale: true }],
    [{ ...pass, blockingOnly: true }],
  ]) {
    db.append(id, "task.queue", { ...item, receipt: { ...receipt, checks } });
    assert.equal(queue.list()[0].state, "stale");
    assert.throws(
      () => queue.approve(task.id, receipt.attemptId, pass.revision),
      /stale/,
    );
  }
});

test("G03 conditions are conjunctive, measurable and scoped to project data", (t) => {
  const { root, artifact } = fixture(t);
  writeFileSync(artifact, "Hello");
  const check = {
    command: "node --test",
    summary: "PASS smoke",
    revision: "new",
    exitCode: 0,
  };
  const goal = {
    objective: "Проверить отчёт",
    constraints: [],
    acceptanceChecks: [
      "file:report.txt=Hello",
      "maxBytes:report.txt=5",
      "contains:report.txt=ell",
      "output:node --test=PASS",
      "regression:node --test",
    ],
    doneEvidence: [check],
  };
  assert.deepEqual(evaluate(goal, "new", () => root).missing, [
    "regression: node --test (fail then pass)",
  ]);
  goal.doneEvidence.unshift({ ...check, exitCode: 1, revision: "old" });
  assert.equal(evaluate(goal, "new", () => root).passed.length, 5);
  const retained = blockingChecks(goal.doneEvidence);
  assert.deepEqual(
    evaluate({ ...goal, doneEvidence: [...retained, check] }, "new", () => root)
      .missing,
    ["regression: node --test (fail then pass)"],
  );
  assert.ok(
    evaluate(
      { ...goal, doneEvidence: retained },
      "old",
      () => root,
    ).missing.includes("Failed check: node --test"),
  );
  assert.deepEqual(
    blockingChecks([...retained, { ...check, revision: "old" }]),
    [],
  );
  assert.ok(evaluate(goal, "other", () => root).missing.length);
  assert.throws(() =>
    criteria({ ...goal, acceptanceChecks: ["maxBytes:report.txt=-1"] }),
  );
  for (const path of ["../report.txt", ".env", "node_modules/demo/foo"]) {
    const checked = evaluate(
      { ...goal, acceptanceChecks: ["exists:" + path] },
      "new",
      () => root,
    );
    assert.ok(checked.missing.length);
  }
  assert.equal(
    criteria({
      ...goal,
      objective: "Создай report.txt с точным текстом Hello",
      acceptanceChecks: [],
    })[0].kind,
    "file",
  );
});
test("G03 stale when access revoked or effects unknown, fail closed for legacy completions", async (t) => {
  const { db, id, queue, artifact, run } = fixture(t);
  writeFileSync(artifact, "Hello");
  const { task, out } = await run(objective);
  queue.finish(task.id, out);
  const revoked = new GoalQueue(db, id, () => false);
  assert.equal(revoked.list()[0].state, "stale");
  db.begin(id, "op", {});
  assert.equal(queue.list()[0].state, "stale");
  db.finish(id, "op", {});
  assert.equal(queue.list()[0].state, "completed");
  const legacy = queue.list()[0];
  const masked = structuredClone(legacy);
  masked.receipt!.checks[0].exitCode = 1;
  masked.receipt!.checks[0].stale = true;
  db.append(id, "task.queue", masked);
  assert.equal(queue.list()[0].state, "stale");
  delete legacy.receipt!.evaluation.policy;
  db.append(id, "task.queue", legacy);
  assert.equal(queue.list()[0].state, "stale");
  db.append(id, "task.queue", { ...task, state: "completed" });
  assert.equal(queue.list()[0].state, "stale");
});

for (const task of [
  "Добавь в проект файл report.txt со строкой Hello",
  "Create README containing the exact text Hello",
  "Implement CSV parser in parser.ts and document it in README.md",
]) {
  test("G03 green smoke alone cannot prove " + task, async (t) => {
    const { run, queue } = fixture(t);
    const x = await run(task, ["node --test smoke"]);
    assert.notEqual(x.out.status, "completed");
    assert.notEqual(queue.finish(x.task.id, x.out).state, "completed");
  });
}

test("G03 unconnected smoke output and an unchanged unrelated file cannot authorize a product", async (t) => {
  const { run, queue, artifact } = fixture(t);
  writeFileSync(artifact, "Hello");
  for (const checks of [
    ["output:node --test smoke=smoke"],
    ["file:report.txt=Hello", "node --test smoke"],
    ["contains:report.txt=ell", "node --test smoke"],
  ]) {
    const { task, out } = await run(
      "Реализуй веб-приложение с авторизацией",
      checks,
    );
    assert.equal(out.status, "awaiting_confirmation", checks.join());
    assert.equal(queue.finish(task.id, out).state, "awaiting_confirmation");
  }
});
test("G05 a pending effect in any project session suspends manual approval", async (t) => {
  const { db, queue, run } = fixture(t);
  const { task, out } = await run("Check the theme");
  const { attemptId, evaluation } = queue.finish(task.id, out).receipt!;
  const peer = db.create("demo").id;
  db.begin(peer, "interrupted", {});
  assert.equal(queue.list()[0].state, "stale");
  assert.throws(() => queue.approve(task.id, attemptId, evaluation.revision));
  db.finish(peer, "interrupted", {});
  assert.equal(
    queue.approve(task.id, attemptId, evaluation.revision).state,
    "completed",
  );
});

import { createHash } from "node:crypto";
test("regression with append requires a preserved prefix, real addition, code change and independent prior failure", (t) => {
  const { root, artifact } = fixture(t);
  const prefix = "Контроль";
  const digest = createHash("sha256").update(prefix).digest("hex");
  const check = {
    command: "node --test",
    summary: "ok",
    exitCode: 0,
    revision: "new",
  };
  const goal = {
    objective: "repair",
    constraints: [],
    acceptanceChecks: [
      "append:report.txt=" + Buffer.byteLength(prefix) + ":" + digest,
      "regression:node --test",
    ],
    artifacts: ["report.txt", "app.js"],
    doneEvidence: [{ ...check, exitCode: 1, revision: "old" }, check],
  };
  for (const value of [prefix, prefix + "\n// good", "tampered\ntest()"]) {
    writeFileSync(artifact, value);
    assert.ok(evaluate(goal, "new", () => root).missing.length);
  }
  writeFileSync(artifact, prefix + "\ntest()");
  assert.ok(evaluate(goal, "new", () => root).pending.length);
  const evidence = evaluate(goal, "new", () => root, true);
  assert.equal(evidence.passed.length, 2);
  assert.equal(evidence.pending.length, 0);
  assert.ok(
    evaluate({ ...goal, artifacts: ["report.txt"] }, "new", () => root, true)
      .pending.length,
  );
  assert.ok(
    evaluate({ ...goal, doneEvidence: [check] }, "new", () => root).missing
      .length,
  );
});

test("G03 compound product goal stays pending after producing a single correctly named file", (t) => {
  const { root, artifact } = fixture(t);
  writeFileSync(artifact, "created");
  const verdict = evaluate(
    {
      objective:
        "Implement authentication for a new application and create a report",
      acceptanceChecks: ["file:report.txt=created"],
      constraints: [],
      artifacts: ["report.txt"],
      doneEvidence: [],
    },
    "head",
    () => root,
  );
  assert.equal(verdict.artifacts.length, 1);
  assert.equal(verdict.pending.length, 1);
});

test("G03 witnesses and artifacts reject the same excluded directory aliases", (t) => {
  const { root } = fixture(t);
  const old = revision(root);
  for (const name of [
    "NODE_MODULES",
    "__PyCache__",
    ".VENV",
    ".Pytest_Cache",
  ]) {
    const dir = process.platform === "win32" ? name : name.toLowerCase();
    mkdirSync(join(root, dir));
    const path = dir + "/sample.txt";
    writeFileSync(join(root, path), "ok");
    const result = evaluate(
      {
        objective: "Create " + path,
        acceptanceChecks: ["file:" + path + "=ok"],
        constraints: [],
        doneEvidence: [],
      },
      old,
      () => root,
    );
    assert.ok(result.missing.length, path);
    assert.equal(result.artifacts.length, 0);
    assert.equal(revision(root), old);
  }
});
