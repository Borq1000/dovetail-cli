import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { demoFiles, type Goal } from "../src/core/index.js";
import { evaluate } from "../src/obligations.js";
import { replay } from "../src/parallel/verification.js";
import { boardFailure } from "../src/runtime/worker-report.js";
import { Store } from "../src/store/index.js";

test("G03 / I06 replay rechecks each worker contract even when a shared test passes", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-criteria-")));
  const worker = join(dir, "worker");
  mkdirSync(worker);
  const databases: Store[] = [];
  t.after(() => {
    for (const db of databases) db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  function workspace(name: string, value: string) {
    const root = join(dir, name);
    const home = join(dir, name + "-state");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    for (const [path, content] of Object.entries(demoFiles))
      writeFileSync(
        join(root, path),
        content.replace('"student": 15', '"student": 10'),
      );
    writeFileSync(join(root, "shared.txt"), value);
    const config = new Config(home, root);
    config.trust(true);
    const db = new Store(root, home);
    databases.push(db);
    return new Broker(
      config,
      db,
      db.create("demo").id,
      async () => false,
      "workspace",
    );
  }
  function contract(criterion: string, summary = "2/2 passed") {
    const goal: Goal = {
      objective: "Prepare report",
      plan: [],
      constraints: [],
      acceptanceChecks: ["regression:demo_test", criterion],
      artifacts: ["report.txt"],
      runLimits: {},
      doneEvidence: [
        {
          command: "demo_test",
          revision: "baseline",
          exitCode: 1,
          summary: "failed",
        },
        { command: "demo_test", revision: "worker", exitCode: 0, summary },
      ],
    };
    goal.verification = evaluate(goal, "worker", () => worker);
    assert.deepEqual(goal.verification.missing, []);
    assert.equal(goal.verification.pending.length, 1);
    return goal;
  }
  writeFileSync(join(worker, "shared.txt"), "old");
  const file = contract("file:shared.txt=old");
  const output = contract("output:demo_test=2/2 passed");
  const changedOutput = contract("output:demo_test=worker-only", "worker-only");
  const run = (broker: Broker, goals: Goal[]) =>
    replay(
      broker,
      [{ name: "demo_test", arguments: {} }],
      new AbortController().signal,
      () => {},
      () => {},
      goals,
    );
  const integration = workspace("integration", "old");
  const checkout = workspace("checkout", "new");
  await t.test(
    "one replay can satisfy two independently reproduced regressions",
    async () => {
      const verified = await run(integration, [output, file]);
      assert.equal(verified.length, 1);
      assert.equal(verified[0].summary, "2/2 passed");
    },
  );
  await t.test(
    "a peer's baseline failure cannot prove another regression",
    async () => {
      const lost = structuredClone(file);
      lost.doneEvidence.shift();
      await assert.rejects(
        run(integration, [output, lost]),
        /regression: demo_test/,
      );
    },
  );
  await t.test(
    "an obsolete success summary cannot satisfy an output criterion",
    async () => {
      await assert.rejects(run(integration, [file, changedOutput]), (error) => {
        assert.match(String(error), /output: demo_test.*worker-only/);
        for (const phase of ["integration", "checkout"]) {
          const shared = String(boardFailure(phase, error));
          assert.doesNotMatch(shared, /demo_test|worker-only/);
          assert.match(shared, /verification/i);
          assert.equal(shared.includes("Applied"), phase === "checkout");
        }
        return true;
      });
    },
  );
  await t.test(
    "checkout rechecks artifacts despite a passing integration",
    async () => {
      assert.equal((await run(checkout, [output]))[0].exitCode, 0);
      await assert.rejects(run(checkout, [output, file]), /file: shared.txt/);
    },
  );
  await t.test(
    "a disjoint patch invalidating a peer's file blocks integration",
    async () => {
      writeFileSync(join(integration.config.root, "shared.txt"), "new");
      await assert.rejects(
        run(integration, [output, file]),
        /file: shared.txt/,
      );
    },
  );
});
