import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Store } from "../src/store/index.js";
import { runAgent, demoTool } from "../src/core/index.js";
import { revision } from "../src/evidence.js";
import { GoalQueue } from "../src/queue.js";
import { Board } from "../src/runtime/board.js";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { knowledgeCommand } from "../src/store/commands.js";

test("task queue priority, FIFO ties, verification and state recovery after a real restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "queue "));
  const root = join(dir, "root"),
    home = join(dir, "home");
  mkdirSync(root);
  let db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = db.create("demo");
  db.knowledge.toggle(id, true);
  let q = new GoalQueue(db, id);
  const a = q.add("a", ["no changes"], ["lint"]);
  const b = JSON.parse(q.command("add исправить тест"));
  const c = JSON.parse(q.command("add проверить документацию"));
  assert.equal(q.next()?.id, a.id);
  q.command("priority " + c.id + " 3");
  assert.equal(q.next()?.id, c.id);
  q.command("priority " + b.id + " 3");
  assert.equal(q.next()?.id, b.id);
  assert.deepEqual(
    q.list().map((t) => t.id),
    [b.id, c.id, a.id],
  );
  q.command("constraint " + b.id + " сохранить API");
  q.command("check " + b.id + " node --test");
  q.command("start " + b.id);
  assert.throws(() => q.command("start " + a.id), /active/);
  assert.throws(() => q.command("done " + b.id), /evidence/);
  db.close();
  db = new Store(root, home);
  q = new GoalQueue(db, db.resume().id, () => true);
  assert.deepEqual(q.active(), {
    ...b,
    priority: 3,
    state: "active",
    constraints: ["сохранить API"],
    acceptanceChecks: ["node --test"],
  });
  assert.deepEqual(
    q.list().map((t) => t.id),
    [b.id, c.id, a.id],
  );
  assert.throws(() => q.finish(a.id, true), /active/);
  q.finish(b.id, false);
  assert.equal(q.next()?.id, b.id);
  q.command("start " + b.id);
  assert.throws(() => q.finish(b.id, true), /evidence/);
  let ran = false;
  const item = q.active()!;
  const out = await runAgent({
    task: item.objective,
    mode: "build",
    signal: new AbortController().signal,
    tools: [{ ...demoTool, name: "test" }],
    goal: {
      queueId: item.id,
      constraints: item.constraints,
      acceptanceChecks: item.acceptanceChecks,
    },
    currentRevision: () => revision(root),
    verificationRoot: () => root,
    emit: (type, data) => db.append(id, type, data),
    adapter: {
      async *generate() {
        if (!ran)
          yield {
            type: "tool.complete",
            call: { id: "t", name: "test", arguments: {} },
          };
        else yield { type: "text.delta", text: "Done" };
        yield { type: "completed" };
      },
    },
    execute: async () => {
      ran = true;
      return {
        ok: true,
        content: "pass",
        check: {
          command: "node --test",
          exitCode: 0,
          revision: revision(root),
          summary: "pass",
        },
      };
    },
  });
  const result = q.finish(item.id, out);
  assert.equal(result.state, "awaiting_confirmation");
  const board = new Board(db, id);
  board.plan(
    [
      {
        key: "qa",
        agent: "reviewer",
        objective: "Check",
        paths: [],
        after: [],
      },
    ],
    item.id,
  );
  assert.throws(
    () => q.approve(item.id, result.receipt!.attemptId, revision(root)),
    /Unfinished assignments/,
  );
  assert.equal(
    q.list().find((i) => i.id === item.id)?.state,
    "awaiting_confirmation",
  );
  board.discard();
  q.approve(item.id, result.receipt!.attemptId, revision(root));
  assert.equal(JSON.parse(q.command("done " + b.id)).state, "completed");
  assert.throws(() => q.command("check " + b.id + " extra"), /closed/);
  assert.equal(q.next()?.id, c.id);
  q.command("start " + c.id);
  assert.throws(() => q.finish(c.id, out), /evidence/);
  assert.throws(
    () => q.approve(c.id, result.receipt!.attemptId, revision(root)),
    /stale/,
  );
  assert.throws(() => q.command("done " + c.id), /evidence/);
  q.command("cancel " + c.id);
  assert.equal(q.next()?.id, a.id);
  q.command("cancel " + a.id);
  const config = new Config(home, db.root);
  config.trust(true);
  const broker = new Broker(config, db, id, async () => false, "read-only");
  const project = async () => {
    const view = (await knowledgeCommand(
      "project",
      "status",
      db.resume(id),
      broker,
      new AbortController().signal,
    )) as ReturnType<typeof db.knowledge.status>;
    const task = view.tasks.find((item) => item.id === b.id)!;
    return { task, check: view.checks.at(-1)! };
  };
  assert.equal((await project()).task.state, "completed");
  writeFileSync(join(root, "other.txt"), "new revision");
  const { task, check } = await project();
  assert.equal(task.state, "stale");
  assert.equal(task.recordedState, "completed");
  assert.equal(check.stale, true);
  assert.match(db.knowledge.document("ROADMAP.md"), /"historical": true/);
  assert.throws(() => q.command("done " + b.id), /evidence/);
  assert.equal(q.next(), undefined);
  assert.throws(() => q.command("start " + a.id), /closed/);
});
test("task queue respects visibility, redaction, invalid commands and unknown operations", () => {
  const db = new Store(process.cwd(), ":memory:", (s) =>
    s.replaceAll("PRIVATE", "[removed]"),
  );
  try {
    const { id } = db.create("demo");
    const q = new GoalQueue(db, id);
    const a = q.add("PRIVATE task");
    assert.equal(a.objective, "[removed] task");
    assert.equal(db.context(id).includes("task"), false);
    for (const op of [
      "unknown",
      "check",
      "priority",
      "priority " + a.id + " 2.5",
      "cancel " + a.id + " extra",
      "add ",
      "start invalid",
    ]) {
      assert.throws(() => q.command(op));
    }
    db.begin(id, "remote", {});
    assert.throws(() => q.command("start " + a.id), /unknown/);
    db.finish(id, "remote", {});
    const fork = new GoalQueue(db, db.fork(id).id);
    fork.command("cancel " + a.id);
    assert.equal(q.next()?.id, a.id);
    db.transfer(id, "another", "");
    assert.deepEqual(q.list(), []);
    assert.throws(() => q.command("start " + a.id), /Unknown/);
  } finally {
    db.close();
  }
});
