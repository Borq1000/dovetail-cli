// Offline observation, run after npm run build. All state goes into a fresh OS temp directory.
import { Store } from "../../dist/src/store/index.js";
import { GoalQueue } from "../../dist/src/queue.js";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const dir = realpathSync.native(
  mkdtempSync(join(tmpdir(), "dovetail-memory-audit-")),
);
const root = join(dir, "repo"),
  home = join(dir, "home");
mkdirSync(root);
const rounds = [];
let db = new Store(root, home);
try {
  const { id } = db.create("demo", "build");
  const add = (kind, data) => db.append(id, kind, data);
  const goal = {
    objective: "OBJECTIVE_ALPHA",
    constraints: ["NO_SCHEMA_CHANGE"],
    acceptanceChecks: ["npm test"],
    doneEvidence: [],
    artifacts: [],
    plan: ["PHASE_ONE"],
    runLimits: {},
  };
  add("goal.updated", goal);
  add("message.user", { content: "OBJECTIVE_ALPHA" });
  db.remember("MEMORY_ALPHA");
  new GoalQueue(db, id).add("UNFINISHED_TASK");
  for (let i = 1; i <= 6; i++) {
    const note = (content) => add("message.assistant", { content });
    const test = (exitCode, summary) =>
      add("tool.result", {
        name: "test",
        ok: exitCode === 0,
        content: summary,
        check: { command: "npm test", revision: "v" + i, exitCode, summary },
      });
    note("Архитектура согласована ADR_" + i);
    note("Вариант отменён ALT_" + i);
    note("Отказ от индекса из-за задержки WITH_REASON_" + i);
    note("Принято FOCUS_" + i);
    note("Закрыт шаг STEP_" + i);
    add("tool.result", {
      name: "read_file",
      ok: true,
      content: "FILE_" + i + " " + "x".repeat(8000),
    });
    test(1, "FAILED_EXPERIMENT_" + i);
    test(0, "SUCCESSFUL_EXPERIMENT_" + i);
    const before = Buffer.byteLength(db.context(id));
    const s = db.compact(id, "FOCUS_");
    const text = db.context(id);
    assert(
      text.includes("OBJECTIVE_ALPHA") && text.includes("NO_SCHEMA_CHANGE"),
    );
    rounds.push({
      version: s.version,
      before,
      after: Buffer.byteLength(text),
      sources: s.sources.length,
    });
    db.close();
    db = new Store(root, home);
    assert.equal(db.resume().id, id);
    assert.equal(db.context(id), text);
  }
  const count = (text, prefix) =>
    rounds.filter((r) => text.includes(prefix + r.version)).length;
  const counts = Object.fromEntries(
    [
      "ADR_",
      "ALT_",
      "WITH_REASON_",
      "FOCUS_",
      "STEP_",
      "FAILED_EXPERIMENT_",
      "SUCCESSFUL_EXPERIMENT_",
      "FILE_",
    ].map((k) => [
      k,
      {
        events: count(JSON.stringify(db.events(id)), k),
        context: count(db.context(id), k),
      },
    ]),
  );
  const queue = new GoalQueue(db, id);
  const queued = {
    list: queue.list().length,
    inContext: db.context(id).includes("UNFINISHED_TASK"),
  };
  const beforeFail = db.context(id);
  assert.throws(() => db.compact(id), /No new events/);
  assert.equal(db.context(id), beforeFail);
  const stale =
    db.refreshEvidence(id, () => "new-revision") &&
    db.context(id).includes('"stale":true');
  add("goal.updated", {
    ...goal,
    objective: "OBJECTIVE_BETA",
    constraints: ["ALTERNATE_RULE"],
  });
  add("message.user", { content: "OBJECTIVE_BETA" });
  add("tool.result", {
    name: "list_files",
    ok: true,
    content: "y".repeat(6000),
  });
  const alphaBefore = db.context(id).includes("NO_SCHEMA_CHANGE");
  const next = db.compact(id);
  const goalChange = {
    alphaBefore,
    alphaAfter: next.text.includes("NO_SCHEMA_CHANGE"),
    beta: next.text.includes("ALTERNATE_RULE"),
  };
  const fresh = db.clearSession(id, "demo");
  const cleared = {
    historyBytes: Buffer.byteLength(db.context(fresh.id)),
    memory: db.memory(),
    resumeLast: db.resume().id === id ? "previous" : "new",
  };
  const tiny = db.fit(id, 512);
  const overflow = { bytes: tiny.bytes, overflow: tiny.overflow };
  const trial = db.create("demo");
  db.append(trial.id, "goal.updated", goal);
  db.append(trial.id, "tool.result", {
    name: "read_file",
    ok: true,
    content: "z".repeat(10000),
  });
  const { bytes, originalBytes, compacted } = db.fit(trial.id, 5000);
  db.close();
  const env = { ...process.env, DOVETAIL_HOME: home, NO_COLOR: "1" };
  const cli = fileURLToPath(new URL("../../dist/src/cli.js", import.meta.url));
  const invocations = {};
  for (const args of [
    ["resume"],
    ["resume", "--last"],
    ["--continue"],
    ["sessions"],
  ]) {
    const r = spawnSync(process.execPath, [cli, ...args, "--plain"], {
      cwd: root,
      env,
      input: "/exit\n",
      encoding: "utf8",
      timeout: 10000,
    });
    invocations[args.join(" ")] = r.status;
  }
  console.log(
    JSON.stringify(
      {
        rounds,
        counts,
        queued,
        failedCompactPreserved: true,
        stale,
        goalChange,
        cleared,
        overflow,
        automatic: { bytes, originalBytes, compacted },
        invocations,
      },
      null,
      2,
    ),
  );
} finally {
  try {
    db.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
