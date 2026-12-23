import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { Store } from "../src/store/index.js";
import { GoalQueue } from "../src/queue.js";

test("task queue priority, FIFO ties, verification and state recovery after a real restart", (t) => {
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
  let q = new GoalQueue(db, id);
  const a = q.add("a", ["no changes"], ["lint"]);
  const b = JSON.parse(q.command("add исправить тест"));
  assert.equal(q.next()?.id, a.id);
  q.command("priority " + b.id + " 3");
  assert.equal(q.next()?.id, b.id);
  q.command("constraint " + b.id + " сохранить API");
  q.command("check " + b.id + " node --test");
  q.command("start " + b.id);
  assert.throws(() => q.command("start " + a.id), /active/);
  assert.throws(() => q.command("done " + b.id), /evidence/);
  db.close();
  db = new Store(root, home);
  q = new GoalQueue(db, db.resume().id);
  assert.deepEqual(q.active(), {
    ...b,
    priority: 3,
    state: "active",
    constraints: ["сохранить API"],
    acceptanceChecks: ["node --test"],
  });
  assert.throws(() => q.finish(a.id, true), /active/);
  q.finish(b.id, false);
  assert.equal(q.next()?.id, b.id);
  q.command("start " + b.id);
  q.finish(b.id, true);
  assert.equal(JSON.parse(q.command("done " + b.id)).state, "completed");
  assert.throws(() => q.command("check " + b.id + " extra"), /closed/);
  q.command("cancel " + a.id);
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
