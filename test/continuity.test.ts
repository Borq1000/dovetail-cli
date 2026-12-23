import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dt-memory-"));
  const home = join(dir, "state"),
    root = join(dir, "workspace"),
    peer = join(dir, "other");
  mkdirSync(root);
  mkdirSync(peer);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { root, home, peer };
}
test("G06 N05 six compactions and restarts preserve decisions, refusals, changes of plan and test outcomes", (t) => {
  const { root, home } = fixture(t);
  let db = new Store(root, home);
  try {
    const { id } = db.create("a");
    db.append(id, "goal.updated", {
      objective: "Repair csv",
      constraints: ["No schema changes"],
      acceptanceChecks: ["npm test"],
    });
    db.append(id, "message.user", { content: "Do not remove the fallback" });
    for (let i = 1; i <= 6; i++) {
      for (const text of [
        "Архитектура согласована ADR",
        "Вариант отменён ALT",
        "Pure JS only DEC",
        "No parallelism FOCUS",
        "Next step STEP",
      ]) {
        db.append(id, "message.assistant", { content: text + "_" + i });
      }
      for (const exitCode of [1, 0]) {
        db.append(id, "tool.result", {
          name: "test",
          ok: exitCode === 0,
          check: {
            command: "npm test",
            summary: (exitCode ? "failed_attempt_" : "passed_attempt_") + i,
            exitCode,
            revision: "v" + i,
          },
          content: "logs ".repeat(1200),
        });
      }
      const before = db.context(id);
      const compact = db.compact(id, "FOCUS");
      assert.ok(Buffer.byteLength(compact.text) < Buffer.byteLength(before));
      db.close();
      db = new Store(root, home);
      assert.equal(db.resume().id, id);
      const ctx = db.context(id);
      assert.equal(ctx, compact.text);
      assert.match(ctx, /No schema changes/);
      assert.match(ctx, /Do not remove the fallback/);
      for (let j = 1; j <= i; j++)
        for (const marker of [
          "ADR",
          "ALT",
          "DEC",
          "FOCUS",
          "STEP",
          "failed_attempt",
          "passed_attempt",
        ])
          assert.ok(
            ctx.includes(marker + "_" + j),
            marker + "_" + j + " missing after " + i,
          );
      assert.throws(() => db.compact(id), /No new events/);
      assert.equal(db.context(id), ctx);
    }
    assert.equal(db.fit(id, 100).overflow, true);
    db.transfer(id, "b", "Public");
    assert.equal(db.context(id), "context.reset Public");
  } finally {
    db.close();
  }
});
test("G06 a too-large auto compact never replaces the last good summary", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const { id } = db.create("a");
    db.append(id, "message.user", { content: "Keep all pinned instructions" });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "x".repeat(9000),
    });
    const first = db.compact(id);
    db.append(id, "message.user", { content: "pin".repeat(1000) });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "x".repeat(9000),
    });
    const next = db.fit(id, 1024);
    assert.equal(next.overflow, true);
    assert.deepEqual(db.summary(id), first);
    assert.ok(db.context(id).includes("pin".repeat(1000)));
  } finally {
    db.close();
  }
});
