// Re-run of docs/audit/goal-probe.mjs adapted to the v2 command grammar. No network or AI.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename, delimiter } from "node:path";
import { Config } from "../dist/src/config.js";
import { Store } from "../dist/src/store/index.js";
import { Terminal } from "../dist/src/tui/index.js";
import { registerAdapter } from "../dist/src/providers/index.js";
import { interactive } from "../dist/src/interactive.js";
import { GoalQueue } from "../dist/src/queue.js";
import { revision } from "../dist/src/evidence.js";

const temp = realpathSync.native(tmpdir());
const dir = realpathSync.native(mkdtempSync(join(temp, "dt-audit-goal-")));
const root = join(dir, "repo"),
  home = join(dir, "state");
const output = [],
  stats = {};
let db,
  session,
  phase = "",
  calls = 0;
const queue = () => new GoalQueue(db, session.id, () => true);
const current = () => db.currentGoal(session.id);
const initialTest =
  'require("node:test")("unrelated smoke",()=>require("node:assert/strict").equal(1+1,2))';
const fixture = "unrelated.test.cjs";
const objective = "Create report.txt containing the exact text Hello";
delete process.env.DOVETAIL_SANDBOX_IMAGE;
process.env.PATH = dirname(process.execPath) + delimiter + process.env.PATH;
registerAdapter("goal-audit", () => ({
  estimate() {
    return { input: 300, output: 100 };
  },
  async *generate(req) {
    calls++;
    // This adversarially unhelpful adapter runs only the pre-existing smoke test.
    if (phase !== "noTest" && !req.messages.some((m) => m.role === "tool")) {
      yield {
        type: "tool.complete",
        call: {
          id: "audit" + calls,
          name: "test",
          arguments: { executable: "node", argv: ["--test", fixture] },
        },
      };
    } else
      yield {
        type: "text.delta",
        text: "The requested file still does not exist.",
      };
    yield { type: "usage", usage: { input: 300, output: 100 } };
    yield { type: "completed" };
  },
}));
try {
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(root, fixture), initialTest);
  const config = new Config(home, root);
  config.trust(true);
  config.save("audit", {
    provider: "custom",
    protocol: "goal-audit",
    model: "offline",
    baseURL: "http://127.0.0.1:1",
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 512,
    },
    tariff: { currency: "USD", input: 1, output: 1 },
  });
  db = new Store(root, home);
  session = db.create("audit", "build");
  const id = session.id;
  for (const stream of [process.stdin, process.stdout])
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  Terminal.prototype.write = function (t) {
    output.push(String(t));
  };
  async function visit(script, restart = false) {
    Terminal.prototype.run = async function (dispatch) {
      await script(async (line, answers = []) => {
        const n = output.length;
        this.ask = async (label) => {
          assert(answers.length, "Unexpected prompt " + label);
          return answers.shift();
        };
        await dispatch(line, new AbortController().signal);
        const shown = output.slice(n).join("\n");
        assert.equal(answers.length, 0, shown.slice(-620));
        return shown;
      });
    };
    await interactive({
      db,
      session,
      config,
      permission: "ask",
      plain: true,
      verifyObjective: true,
      limits: { maxSteps: 6, maxActions: 5, timeoutMs: 30000 },
      ...(restart ? { cmd: "resume", overrides: {} } : {}),
    });
  }
  await visit(async (command) => {
    for (const [kind, task, check] of [
      ["noTest", objective, ""],
      ["unrelated", objective, ""],
      ["human", objective, "human:check file"],
      ["required", objective, "node --test report.test.cjs"],
      ["regression", objective + ". Add a regression test.", ""],
    ]) {
      phase = kind;
      const start = calls;
      const before = revision(root);
      const text = await command("/goal " + task, [
        "",
        check,
        "yes",
        "workspace",
        ...(phase === "noTest" ? [] : ["yes"]),
      ]);
      const goal = current();
      const item = queue()
        .list()
        .find((q) => q.id === goal.queueId);
      stats[kind] = {
        queue: item.state,
        run: text.match(/"status": "(\w+)"/)?.[1],
        turns: calls - start,
        files: goal.artifacts,
        checks: goal.doneEvidence.map((c) => [c.command, c.exitCode]),
        revisionUnchanged: revision(root) === before,
        reportExists: existsSync(join(root, "report.txt")),
      };
      assert.notEqual(item.state, "completed");
      assert.notEqual(stats[kind].run, "completed");
      if (kind === "unrelated") {
        assert.match(text, /requested file still does not exist/);
        assert.match(text, /unrelated smoke/);
        stats.unrelated.plan = goal.plan;
        stats.unrelated.doneAfterExternalChange = false;
        writeFileSync(join(root, fixture), initialTest + "\n");
        await command("/tasks");
        stats.unrelated.doneAfterExternalChange = (
          await command("/tasks done " + item.id)
        ).includes('"completed"');
        stats.unrelated.evidenceStale = current().doneEvidence[0].stale;
        stats.unrelated.continueClosed = (
          await command("/continue", ["workspace", "yes"])
        ).includes("Task already closed");
      }
    }
    assert.equal(stats.unrelated.doneAfterExternalChange, false);
    assert.equal(stats.unrelated.continueClosed, false);
    const beforeActions = queue().list().length;
    stats.subcommands = [];
    for (const action of ["status", "edit", "pause", "resume", "stop"]) {
      await command(
        "/goal " + action,
        action === "edit"
          ? ["", "", ""]
          : action === "resume"
            ? ["workspace", "yes"]
            : [],
      );
      if (
        queue()
          .list()
          .some((t) => t.objective === action)
      )
        stats.subcommands.push(action);
    }
    assert.deepEqual(stats.subcommands, []);
    assert.equal(queue().list().length, beforeActions);
    stats.unknown = [];
    for (const line of ["/goals", "/todo"])
      if ((await command(line)).includes("Unknown command"))
        stats.unknown.push(line);
    assert.deepEqual(stats.unknown, []);
    const check = "file:report.txt=Hello";
    phase = "human-check";
    writeFileSync(join(root, "report.txt"), "Hello");
    await command("/goal " + objective, [
      "",
      check + "|human:verify scope",
      "yes",
      "workspace",
      "yes",
    ]);
    const approvalId = current().queueId;
    assert.equal(
      queue()
        .list()
        .find((q) => q.id === approvalId).state,
      "awaiting_confirmation",
    );
    await command("/goal approve " + approvalId, ["yes"]);
    assert.equal(
      queue()
        .list()
        .find((q) => q.id === approvalId).state,
      "completed",
    );
    writeFileSync(join(root, "report.txt"), "changed");
    assert.equal(
      queue()
        .list()
        .find((q) => q.id === approvalId).state,
      "stale",
    );
    assert.match(
      await command("/tasks done " + approvalId),
      /requires verified evidence/,
    );
    await command("/limits 1 5 1");
    phase = "oneTurn";
    await command("/goal " + objective, ["", "", "yes", "workspace", "yes"]);
    await command("/compact");
    stats.summaryPresent = !!db.summary(id);
    stats.beforeRestart = {
      id: current().queueId,
      state: queue().list().at(-1).state,
    };
  });
  db.close();
  db = new Store(root, home);
  session = db.resume(id);
  await visit(async (command) => {
    const same = current().queueId === stats.beforeRestart.id;
    delete stats.beforeRestart.id;
    const before = calls;
    await command("/limits 6 5 1");
    const text = await command("/continue", ["workspace", "yes"]);
    stats.continue = {
      same,
      turns: calls - before,
      state: queue().list().at(-1).state,
      checks: current().doneEvidence.map((c) => ({
        stale: !!c.stale,
        code: c.exitCode,
      })),
      run: text.match(/"status": "(\w+)"/)?.[1],
    };
  }, true);
  assert.ok(stats.summaryPresent && stats.continue.same);
  assert.notEqual(stats.continue.run, "completed");
  assert.notEqual(stats.continue.state, "completed");
  console.log(JSON.stringify(stats, null, 2));
} finally {
  db?.close();
  if (
    dirname(dir) === temp &&
    basename(dir).startsWith("dt-audit-goal-") &&
    realpathSync.native(dir) === dir
  )
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
