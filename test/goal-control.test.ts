import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { hookCommand } from "../src/extensions/hooks.js";
import { Store } from "../src/store/index.js";
import { GoalQueue } from "../src/queue.js";
import { ApprovalBook } from "../src/security/approvals.js";
import { Board } from "../src/runtime/board.js";
import { revision } from "../src/evidence.js";
import { evaluate } from "../src/obligations.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";
import { registerAdapter } from "../src/providers/index.js";

class IO extends EventEmitter {
  output = "";
  setRawMode() {}
  setEncoding() {}
  pause() {}
  write(text: string) {
    this.output += text;
    return true;
  }
  enter(text: string) {
    this.emit("data", text);
    this.emit("data", "\r");
  }
  async until(ready: () => boolean) {
    const deadline = Date.now() + 15000;
    while (!ready()) {
      if (Date.now() > deadline) assert.fail(this.output.slice(-1500));
      await sleep(5);
    }
  }
}

test("F245 F247 interruption follows only the matching turn and preserves consumed steering", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  const queue = new GoalQueue(db, id);
  const item = queue.add("Inspect", ["No writes"]);
  queue.start(item.id, "first");
  const emit = (type: string, data: unknown) =>
    db.append(id, type, data, "first");
  emit("goal.updated", { queueId: item.id, constraints: item.constraints });
  emit("message.user", { content: item.objective });
  emit("message.user", { content: "No git" });
  emit("goal.updated", {
    queueId: item.id,
    constraints: [...item.constraints, "No git"],
  });
  db.append(id, "message.user", { content: "different turn" }, "other");
  emit("message.user", { content: "Stop at the first discrepancy" });
  assert.deepEqual(queue.active()?.constraints, [
    "No writes",
    "No git",
    "Stop at the first discrepancy",
  ]);
  const tracked = new Set(
    db
      .events(id)
      .filter((e) => e.type === "task.queue")
      .map((e) => e.seq),
  );
  assert.deepEqual(queue.list(tracked)[0].constraints, ["No writes"]);
  assert.deepEqual(queue.interrupt(item.id, "first", "pause").constraints, [
    "No writes",
    "No git",
    "Stop at the first discrepancy",
  ]);
  queue.start(item.id, "next");
  assert.throws(
    () => queue.interrupt(item.id, "first", "stop"),
    /no longer active/,
  );
  assert.throws(
    () => queue.finish(item.id, false, "first"),
    /no longer active/,
  );
  assert.equal(queue.active()?.id, item.id);
  assert.equal(queue.interrupt(item.id, "next", "stop").state, "cancelled");
  assert.throws(() => queue.finish(item.id, false, "next"), /not active/);
  assert.throws(() => queue.start(item.id, "again"), /already closed/);
});

test("F235 side commands, other calls and successful process receipts cannot amend a build", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo", "build");
  const queue = new GoalQueue(db, id);
  const item = queue.add("Build");
  const goal = {
    mode: "build" as const,
    objective: item.objective,
    queueId: item.id,
    constraints: [],
    acceptanceChecks: [],
    artifacts: [],
    plan: [],
    doneEvidence: [],
    runLimits: {},
  };
  db.append(id, "goal.updated", goal, "build");
  for (const mode of ["review", "plan", "ask"] as const) {
    const side = {
      ...goal,
      mode,
      objective: "Side command",
      queueId: undefined,
    };
    const pair = db.appendStep(
      id,
      mode,
      { name: "read_file", ok: true, content: "text" },
      side,
      `${mode}.updated`,
    );
    assert.equal(pair.snapshot.type, `${mode}.updated`);
    assert.equal(pair.snapshot.seq, pair.observation.seq + 1);
    assert.deepEqual(db.currentGoal(id), goal);
  }
  for (const [turn, callId, exitCode] of [
    ["side", "t", 1],
    ["build", "other", 1],
    ["build", "t", 0],
  ] as const) {
    db.append(id, "goal.updated", goal, "build");
    db.append(id, "tool.started", { callId: "t", name: "test" }, turn);
    const op = turn + callId;
    db.begin(id, op, {
      name: "test",
      callId,
      spec: { executable: "node", argv: ["--test"] },
      before: "bytes",
    });
    db.finish(id, op, {
      check: {
        command: "node --test",
        revision: "bytes",
        exitCode,
        summary: "PRIVATE",
      },
    });
    assert.deepEqual(queue.previous(item.id), goal);
  }
});

test("F245 F247 unrelated commands cannot be interrupted as goals or lose a draft", async (t) => {
  const io = Object.assign(new IO(), { isTTY: true });
  const terminal = new Terminal({
    input: io as unknown as NodeJS.ReadStream,
    output: io as unknown as NodeJS.WriteStream,
    plain: true,
    status: () => ({ model: "demo", mode: "ask", step: "wait" }),
  });
  t.after(() => terminal.close());
  let answer = "";
  let dispatched = 0;
  const run = terminal.run(async (_, signal) => {
    dispatched++;
    await sleep(1);
    answer = await terminal.ask("Allow once? [y/N]");
    assert(!signal.aborted);
  });
  io.enter("unrelated");
  io.emit("data", "original draft");
  await io.until(() => !!terminal["pending"]);
  io.enter("/goal stop");
  io.enter("/goal pause other");
  io.enter("n");
  await io.until(() => !terminal["active"]);
  assert.equal(answer, "n");
  assert.equal(dispatched, 1);
  assert.equal(terminal["buffer"].text, "original draft");
  terminal.close();
  await run;
});

test("F247 F251 goal controls typed before the last worker returns survive a focus change before Enter", async (t) => {
  const io = Object.assign(new IO(), { isTTY: true });
  let recipient = "all";
  const controls: string[] = [];
  const terminal = new Terminal({
    input: io as unknown as NodeJS.ReadStream,
    output: io as unknown as NodeJS.WriteStream,
    plain: true,
    status: () => ({ model: "lead", mode: "build", step: "wait" }),
    target: () => recipient,
    goalTarget: () => "running",
    control: (command) => {
      controls.push(command);
      return true;
    },
  });
  t.after(() => terminal.close());
  const run = terminal.run(
    async (_, signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve()),
      ),
  );
  io.enter("launch");
  const signal = terminal["active"]!.signal;
  for (const command of ["/background", "/background --foreground"]) {
    io.emit("data", command);
    recipient = recipient === "all" ? "main" : "all";
    io.emit("data", "\r");
  }
  assert.deepEqual(controls, ["/background", "/background --foreground"]);
  io.emit("data", "/goal stop running");
  recipient = "main";
  io.emit("data", "\r");
  assert.equal(signal.reason, "stop");
  terminal.close();
  await run;
});

for (const scenario of [
  "approval",
  "background",
  "background-finish",
  "background-reattach",
  "background-stop",
  "implicit",
  "handoff",
  "handoff-abort",
  "handoff-edit",
  "handoff-failure",
  "edit-abort",
  "manual",
  "pause",
  "stop",
  "write",
  "write-cancel-consent",
] as const) {
  test("F245 F247 goal control during " + scenario, async (t) => {
    const temp = realpathSync.native(
      mkdtempSync(join(tmpdir(), "dt-goal-control-")),
    );
    const root = join(temp, "project"),
      home = join(temp, "state");
    for (const dir of [root, home]) mkdirSync(dir, { mode: 0o700 });
    execFileSync("git", ["init", "--template=", "-q"], {
      cwd: root,
      windowsHide: true,
    });
    const config = new Config(home, root);
    config.trust(true);
    let db = new Store(root, home);
    t.after(() => {
      db.close();
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    });
    const session = db.create("lead", "build");
    if (scenario === "background") {
      writeFileSync(
        join(home, "hooks.json"),
        JSON.stringify({
          version: 1,
          rules: [
            {
              event: "UserPromptSubmit",
              action: "deny",
              contains: "F251_PRIVATE",
            },
          ],
        }),
      );
      await hookCommand(
        new Broker(config, db, session.id, async () => true, "ask"),
        "enable user",
      );
    }
    const q = new GoalQueue(db, session.id, () => true);
    const other = q.add("unrelated");
    const item =
      scenario === "implicit"
        ? undefined
        : q.add("Review module", ["Preserve API"]);
    const parallel =
      scenario === "pause" || scenario === "stop" || scenario === "background";
    const action = [
      "approval",
      "pause",
      "handoff-edit",
      "handoff-failure",
      "edit-abort",
    ].includes(scenario)
      ? "pause"
      : "stop";
    const expected = action === "pause" ? "paused" : "cancelled";
    const protocol = "control-" + scenario;
    const stream = scenario.startsWith("background-");
    let writeHidden!: () => void;
    const hidden = new Promise<void>((resolve) => {
      writeHidden = resolve;
    });
    const outstanding: AbortSignal[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lead = 0;
    registerAdapter(protocol, (p) => ({
      async listModels() {
        throw Error("unexpected lookup");
      },
      async probe() {
        throw Error("unexpected probe");
      },
      estimate() {
        return { input: 500, output: 100 };
      },
      async *generate(_req, signal) {
        if (p.model === "lead") lead++;
        if (stream) {
          yield { type: "text.delta", text: "VISIBLE_START\n" };
          await hidden;
          yield { type: "text.delta", text: "HIDDEN_LINE\nHIDDEN_" };
          outstanding.push(signal);
          await gate;
          yield { type: "text.delta", text: "END" };
          yield { type: "usage", usage: { input: 80, output: 10 } };
          yield { type: "completed" };
          return;
        }
        if (scenario.startsWith("write")) {
          yield {
            type: "tool.complete",
            call: {
              id: "write",
              name: "create_file",
              arguments: { path: "late.txt", content: "must not run" },
            },
          };
          yield { type: "usage", usage: { input: 80, output: 10 } };
          yield { type: "completed" };
          return;
        }
        if (parallel && p.model === "lead" && lead <= 2) {
          const assignments = [
            {
              key: "a",
              agent: "architect",
              objective: "Trace imports",
              paths: [],
              after: [],
              profile: "left",
            },
            {
              key: "b",
              agent: "researcher",
              objective: "Review stability",
              paths: [],
              after: [],
              profile: "right",
            },
          ];
          yield {
            type: "tool.complete",
            call:
              lead === 1
                ? { id: "plan", name: "team_plan", arguments: { assignments } }
                : { id: "run", name: "team_run", arguments: {} },
          };
          yield { type: "usage", usage: { input: 80, output: 10 } };
          yield { type: "completed" };
          return;
        }
        yield { type: "text.delta", text: "UNCOMMITTED_" + p.model };
        yield { type: "usage", usage: { input: 80, output: 10 } };
        yield { type: "completed" };
        // The last provider event has arrived, but the iterator has not closed.
        outstanding.push(signal);
        await gate;
      },
    }));
    for (const model of ["lead", "left", "right"])
      config.save(model, {
        provider: "custom",
        protocol,
        model,
        baseURL: "http://127.0.0.1:1",
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 512,
        },
        tariff: { currency: "USD", input: 1, output: 1 },
      });
    for (const stream of [process.stdin, process.stdout]) {
      const old = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", {
        value: true,
        configurable: true,
      });
      t.after(() => {
        if (old) Object.defineProperty(stream, "isTTY", old);
        else Reflect.deleteProperty(stream, "isTTY");
      });
    }
    const io = new IO();
    const run = Terminal.prototype.run;
    let target = "";
    t.mock.method(
      Terminal.prototype,
      "run",
      async function (
        this: Terminal,
        dispatch: Parameters<Terminal["run"]>[0],
      ) {
        // Exercise the real key decoder, approval dialog and dispatch lifecycle.
        this["input"] = io as unknown as NodeJS.ReadStream;
        this["output"] = io as unknown as NodeJS.WriteStream;
        const running = run.call(this, dispatch);
        try {
          if (parallel) {
            io.enter("/team team");
            await io.until(() => !this["active"]);
          }
          io.enter(item ? "/tasks start " + item.id : "implicit build");
          await io.until(() => !!this["pending"]);
          target = q.active()!.id;
          if (scenario !== "approval") {
            io.enter("workspace");
            if (stream) {
              await io.until(() => io.output.includes("VISIBLE_START"));
              io.enter("/background");
              writeHidden();
              await io.until(() => outstanding.length === 1);
              io.enter("/background --status");
              assert.doesNotMatch(io.output, /HIDDEN_/);
              if (scenario === "background-reattach") {
                io.enter("/background --foreground");
                io.enter("/background --foreground");
              } else if (scenario === "background-stop") {
                io.enter("/goal stop " + target);
                assert.equal(this["active"]!.signal.reason, "stop");
              }
              release();
              await io.until(() => !this["active"]);
              if (scenario === "background-stop") {
                assert.doesNotMatch(io.output, /HIDDEN_/);
                return;
              }
              for (const token of [
                "VISIBLE_START",
                "HIDDEN_LINE",
                "HIDDEN_END",
              ])
                assert.equal(io.output.split(token).length, 2, token);
              return;
            }
            if (parallel) {
              await io.until(() => !!this["pending"]);
              io.enter("y");
            }
            if (scenario.startsWith("write")) {
              await io.until(() => !!this["pending"]);
              assert.match(io.output, /late\.txt/);
            } else
              await io.until(() => outstanding.length === (parallel ? 2 : 1));
          }
          if (scenario === "background") {
            io.enter("/background");
            assert.match(io.output, /"detached": true/);
            assert.ok(this["options"].status().background?.includes(target));
            for (const prefix of [
              "/tasks add ",
              "/todo add ",
              "/background ",
            ]) {
              io.enter(prefix + "F251_PRIVATE");
            }
            assert.equal(q.list().length, 2);
            assert.doesNotMatch(
              this["history"].join("\n") + db.export(session.id),
              /F251_PRIVATE/,
            );
            io.enter("/tasks add Check the docs independently");
            assert.equal(
              q
                .list()
                .find((j) => j.objective === "Check the docs independently")
                ?.state,
              "queued",
            );
            io.enter("/goal status " + target);
            io.enter("/usage");
            io.enter("/board");
            assert.match(io.output, /"background": true/);
            assert.match(io.output, /"httpAttempts"/);
            const ids = this["options"].dashboard!()
              .members.map((m) => m.id)
              .filter((id) => id !== "main");
            assert.equal(ids.length, 2);
            io.enter("/agent " + ids[0] + " log");
            io.enter("/agent " + ids[0] + " stop");
            assert.equal(outstanding.filter((s) => s.aborted).length, 1);
            io.enter("/background --foreground");
            assert.ok(!this["options"].status().background?.includes(target));
            io.enter("/background");
          }
          const dialog =
            scenario === "pause"
              ? this.ask("Allow once? [y/N]", false, {
                  owner: "left",
                  preview: "worker preview",
                }).catch((e) => e.name)
              : undefined;
          const pending = this["pending"];
          const signal = this["active"]!.signal;
          if (scenario === "manual") {
            release();
            await io.until(() => !this["active"]);
            const state = () => q.list().find((x) => x.id === target)?.state;
            assert.equal(state(), "awaiting_confirmation");
            io.enter("/goal approve " + target);
            await io.until(() => !!this["pending"]);
            const approval = this["active"]!.signal;
            io.enter("y");
            io.enter("/stop");
            assert.equal(approval.reason, "stop");
            await io.until(() => !this["active"]);
            assert.equal(state(), "awaiting_confirmation");
            return;
          }
          io.enter("/goal stop " + other.id);
          io.enter("/goal pause " + target + " extra");
          assert.equal(this["pending"], pending);
          assert.equal(signal.aborted, false);
          assert.equal(q.active()?.id, target);
          assert.equal(
            q.list().find((x) => x.id === other.id)?.state,
            "queued",
          );
          if (scenario === "write-cancel-consent") {
            assert.match(io.output, /project /);
            io.enter("project");
          }
          io.enter(
            "/goal " + action + (scenario === "implicit" ? "" : " " + target),
          );
          assert.equal(signal.reason, action, io.output.slice(-500));
          assert(!this["pending"]);
          assert(outstanding.every((s) => s.aborted));
          // Already durable even while both producer iterators ignore cancellation.
          assert.equal(q.list().find((x) => x.id === target)?.state, expected);
          if (dialog) assert.equal(await dialog, "AbortError");
          release();
          await io.until(() => !this["active"]);
          if (scenario === "edit-abort") {
            io.enter("/goal edit " + target);
            for (const answer of ["Changed goal", "", "", "y"]) {
              await io.until(() => !!this["pending"]);
              io.enter(answer);
            }
            io.enter("/stop");
            await io.until(() => !this["active"]);
            assert.equal(
              q.list().find((i) => i.id === target)?.objective,
              item!.objective,
            );
          }
          if (scenario.startsWith("handoff")) {
            if (scenario === "handoff-edit")
              q.edit(target, "Edited goal", ["No writes"], ["npm test"]);
            if (scenario === "handoff-failure") {
              const prior = db.currentGoal(session.id)!;
              const check = {
                command: "node --test",
                revision: revision(root),
                summary: "stderr_omitted_from_contract",
                exitCode: 1,
              };
              db.append(session.id, "goal.updated", {
                ...prior,
                doneEvidence: [
                  check,
                  { ...check, exitCode: 0 },
                  {
                    ...check,
                    command: "npm test",
                    stale: true,
                    argv: ["private"],
                  },
                ],
              });
            }
            db.append(session.id, "tool.result", {
              name: "read_file",
              ok: true,
              content: "x".repeat(12_000),
            });
            db.compact(session.id);
            io.enter("/model right");
            await io.until(() => !!this["pending"]);
            const startPreview = io.output.length;
            io.enter("summary");
            await io.until(() => !!this["pending"] || !this["active"]);
            assert(this["pending"], io.output.slice(-500));
            const preview = io.output.slice(startPreview);
            if (scenario === "handoff-edit")
              assert.match(
                preview,
                /Edited goal[\s\S]*No writes[\s\S]*npm test/,
              );
            if (scenario === "handoff-failure") {
              // Historical observations are part of the explicit preview.
              // Only the narrower metadata is used by the new verifier.
              assert.match(preview, /stderr_omitted_from_contract/);
              assert.match(preview, /"argv":\["private"\]/);
              assert.match(preview, /"blockingOnly": true/);
            }
            io.enter("y");
            if (scenario === "handoff-abort") io.enter("/stop");
            await io.until(() => !this["active"]);
            if (scenario === "handoff-abort") {
              assert.equal(db.resume(session.id).profile, "lead");
              return;
            }
            assert.equal(db.resume(session.id).profile, "right");
            if (scenario === "handoff-edit") {
              const goal = db.currentGoal(session.id)!;
              assert.equal(goal.objective, "Edited goal");
              assert.deepEqual(goal.constraints, ["No writes"]);
              assert.deepEqual(goal.acceptanceChecks, ["npm test"]);
              assert.equal(goal.queueId, undefined);
            } else if (scenario === "handoff-failure") {
              const goal = db.currentGoal(session.id)!;
              assert.deepEqual(goal.doneEvidence, [
                {
                  command: "npm test",
                  revision: revision(root),
                  exitCode: 1,
                  stale: true,
                  summary: "",
                  blockingOnly: true,
                },
              ]);
              assert.deepEqual(
                evaluate(goal, revision(root), () => root).missing,
                ["Failed check: npm test"],
              );
            } else assert.equal(db.currentGoal(session.id), undefined);
          }
        } finally {
          writeHidden();
          release();
          this.close();
          await running;
        }
      },
    );
    await interactive({
      db,
      session,
      config,
      permission: "ask",
      plain: true,
      limits: { maxSteps: 5, maxActions: 5, timeoutMs: 30000 },
    });
    db.close();
    db = new Store(root, home);
    db.resume(session.id);
    const restored = new GoalQueue(db, session.id, () => true).list();
    if (stream) {
      assert.equal(lead, 1);
      const cancelled = scenario === "background-stop";
      assert.equal(
        restored.find((t) => t.id === target)?.state,
        cancelled ? "cancelled" : "awaiting_confirmation",
      );
      assert.deepEqual(
        db
          .events(session.id)
          .filter((e) => e.type === "message.assistant")
          .map((e) => e.data.content),
        cancelled ? [] : ["VISIBLE_START\nHIDDEN_LINE\nHIDDEN_END"],
      );
      return;
    }
    if (scenario === "handoff-failure") {
      assert.equal(
        db.currentGoal(session.id)?.doneEvidence[0].command,
        "npm test",
      );
      return;
    }
    if (scenario === "handoff-edit") {
      assert.equal(db.currentGoal(session.id)?.objective, "Edited goal");
      return;
    }
    if (scenario === "handoff") {
      assert.equal(db.currentGoal(session.id), undefined);
      return;
    }
    if (scenario === "manual") {
      assert.equal(
        restored.find((x) => x.id === target)?.state,
        "awaiting_confirmation",
      );
      return;
    }
    if (scenario === "background") {
      const flags = db
        .runtimeEvents(session.id)
        .filter((e) => e.type === "runtime.background");
      assert.deepEqual(
        flags.map((e) => [e.data.goal, e.data.detached]),
        [
          [target, true],
          [target, false],
          [target, true],
        ],
      );
      assert.equal(
        restored.find((j) => j.objective === "Check the docs independently")
          ?.state,
        "queued",
      );
      assert.equal(lead, 2);
    }
    assert.equal(restored.length, scenario === "background" ? 3 : 2);
    assert.equal(restored.find((x) => x.id === target)?.state, expected);
    assert.equal(restored.find((x) => x.id === other.id)?.state, "queued");
    const events = db.events(session.id);
    assert(!events.some((e) => e.type === "runtime.mail"));
    assert(
      !events.some(
        (e) =>
          e.type === "message.assistant" &&
          e.data.content.includes("UNCOMMITTED_"),
      ),
    );
    assert(
      !events.some(
        (e) => e.type === "task.queue" && e.data.state === "completed",
      ),
    );
    if (action === "stop")
      assert(
        !events.some(
          (e) => e.type === "task.queue" && e.data.state === "paused",
        ),
      );
    if (scenario === "stop") {
      const board = new Board(db, session.id);
      assert.deepEqual(
        board.list().map((job) => job.state),
        ["blocked", "blocked"],
      );
      assert.throws(() => board.retry("a", "architect", "again"), /cancelled/i);
      assert(!events.some((e) => e.type === "worker.candidate"));
    }
    if (scenario === "approval") assert.equal(lead, 0);
    if (scenario.startsWith("write")) {
      assert.equal(lead, 1);
      assert(!existsSync(join(root, "late.txt")));
      assert(!events.some((e) => e.type === "operation.started"));
      assert.deepEqual(
        new ApprovalBook(home, root).list(config.trustVersion!),
        [],
      );
    }
  });
}
