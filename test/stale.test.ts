import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { revision } from "../src/evidence.js";
import { FileTools } from "../src/tools/index.js";
import { sha } from "../src/tools/files.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dovetail-stale-"));
  const root = join(dir, "root"),
    home = join(dir, "home");
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { root, home };
}

for (const compactFirst of [true, false]) {
  test(
    "A15/A16 edit after verification, compact before restart = " + compactFirst,
    (t) => {
      const { root, home } = fixture(t);
      let db = new Store(root, home);
      try {
        const { id } = db.create("demo", "build");
        const tools = new FileTools(db.root, home, id);
        const path = "source.ts";
        const patch = tools.prepare("create_file", {
          path,
          content: "original",
        });
        db.append(id, "tool.result", {
          name: "create_file",
          ok: true,
          paths: patch.paths,
          content: patch.apply(),
        });
        const check = {
          command: "npm test",
          revision: revision(db.root),
          exitCode: 0,
          summary: "2 passed",
        };
        db.append(id, "tool.result", {
          name: "test",
          ok: true,
          content: "log ".repeat(1000),
          check,
        });
        const goal = {
          objective: "Fix import",
          constraints: ["Keep API"],
          doneEvidence: [check],
        };
        db.append(id, "goal.updated", goal);
        db.append(id, "state.changed", { state: "completed", reason: "/diff" });
        assert.equal(
          db.refreshEvidence(id, () => revision(db.root)),
          false,
        );
        assert.equal(db.currentGoal(id)?.doneEvidence[0].stale, undefined);
        if (compactFirst) db.compact(id);
        db.close();
        writeFileSync(join(root, path), "manual");
        db = new Store(root, home);
        db.resume();
        assert.equal(
          db.refreshEvidence(id, () => revision(db.root)),
          true,
        );
        assert.equal(db.currentGoal(id)?.doneEvidence[0].stale, true);
        assert.match(db.context(id), /"stale":true/);
        const current = compactFirst ? db.summary(id)! : db.compact(id);
        assert.equal(current.paths[path], sha("original"));
        assert.match(current.next, /Recheck/);
        assert.match(JSON.stringify(current.checks), /"stale":true/);
        assert.match(JSON.stringify(current.goal), /"stale":true/);
        assert.match(current.text, /Keep API/);
        assert.equal(db.events(id)[1].data.check.stale, undefined);
        assert.throws(() => db.compact(id));
        assert.deepEqual(db.summary(id), current);
        const fresh = { ...check, revision: revision(db.root) };
        db.append(id, "tool.result", { name: "test", ok: true, check: fresh });
        db.append(id, "goal.updated", { ...goal, doneEvidence: [fresh] });
        assert.equal(db.currentGoal(id)?.doneEvidence[0].stale, undefined);
        assert.equal(
          db.refreshEvidence(id, () => revision(db.root)),
          false,
        );
        assert.equal(db.refreshEvidence(id, undefined), true);
        assert.equal(db.currentGoal(id)?.doneEvidence[0].stale, true);
        assert.equal(
          db.refreshEvidence(id, () => {
            throw Error("unavailable");
          }),
          true,
        );
        db.transfer(id, "new", "approved");
        assert.equal(
          db.refreshEvidence(id, () => assert.fail("no evidence to inspect")),
          false,
        );
        assert.equal(db.currentGoal(id), undefined);
        assert.equal(db.context(id), "context.reset approved");
      } finally {
        db.close();
      }
    },
  );
}

test("A14 a crash after durable finish restores one bounded receipt, kept by compaction", (t) => {
  const { root, home } = fixture(t);
  const counter = join(root, "counter");
  const processResult = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { Store } from "${new URL("../src/store/index.js", import.meta.url).href}";
    import { appendFileSync } from "node:fs";
    const db = new Store(${JSON.stringify(root)},${JSON.stringify(home)});
    const {id} = db.create("demo","build");
    db.append(id,"message.user",{content:"perform once"});
    db.append(id,"tool.result",{name:"read_file",ok:true,content:"log ".repeat(1000)});
    db.append(id,"tool.started",{name:"run_process"});
    db.begin(id,"receipt-1",{name:"run_process",spec:{executable:"demo",argv:["private-arg"]},paths:["counter"]});
    appendFileSync(${JSON.stringify(counter)},"1");
    db.finish(id,"receipt-1",{ok:true,content:JSON.stringify({code:0,stdout:"private-output"})});
    process.exit(23);
  `,
    ],
    { encoding: "utf8", timeout: 20000 },
  );
  assert.equal(processResult.status, 23, processResult.stderr);
  const db = new Store(root, home);
  try {
    const { id } = db.resume();
    assert.deepEqual(db.unknown(id), []);
    assert.equal(db.events(id).at(-1)?.type, "operation.finished");
    for (const context of [
      db.context(id),
      db.compact(id).text,
      db.context(id),
    ]) {
      assert.equal(context.match(/receipt-1/g)?.length, 1);
      assert.match(context, /Do not repeat/);
      assert.match(context, /run_process/);
      assert.match(context, /counter/);
      assert.match(context, /exitCode.*?0/);
      assert.doesNotMatch(context, /private-arg|private-output/);
    }
    assert.equal(readFileSync(counter, "utf8"), "1");
  } finally {
    db.close();
  }
});

test("A14 regular tool results are not duplicated by operation receipts", (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home);
  try {
    const { id } = db.create("demo");
    const result = { ok: true, content: "one report" };
    db.begin(id, "receipt-2", { name: "create_file", paths: ["ok.txt"] });
    db.finish(id, "receipt-2", result);
    db.append(id, "state.changed", { state: "verifying" });
    db.append(id, "tool.result", { name: "create_file", ...result });
    assert.doesNotMatch(db.context(id), /receipt-2|Do not repeat/);
    assert.equal(db.context(id).match(/one report/g)?.length, 1);
  } finally {
    db.close();
  }
});
