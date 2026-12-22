import { test } from "node:test";
import assert from "node:assert/strict";
import {
  demoAdapter,
  demoFiles,
  demoTest,
  demoTool,
  runAgent,
  type AgentOptions,
  type Result,
} from "../src/core/index.js";
import { fileTools } from "../src/tools/schema.js";
import type { ModelEvent, ModelRequest } from "../src/providers/index.js";

const done: ModelEvent = { type: "completed" };
const ready: ModelEvent[] = [{ type: "text.delta", text: "Все готово!" }, done];
const call = (
  id: string,
  name = "test",
  args: Record<string, unknown> = {},
): ModelEvent => ({
  type: "tool.complete",
  call: { id, name, arguments: args },
});
const checked = (exitCode = 0, command = "node --test"): Result => ({
  ok: exitCode === 0,
  content: "log",
  check: { exitCode, command, summary: "log", revision: "v1" },
});
function setup(turns: ModelEvent[][], options: Partial<AgentOptions> = {}) {
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const requests: ModelRequest[] = [];
  const executed: string[] = [];
  const config: AgentOptions = {
    task: "fix bug",
    mode: "build",
    tools: ["test", "edit"].map((name) => ({ ...demoTool, name })),
    signal: new AbortController().signal,
    adapter: {
      async *generate(req) {
        requests.push(req);
        yield* turns.shift() ?? ready;
      },
    },
    emit(type, data) {
      events.push({ type, data });
    },
    async execute(c) {
      executed.push(c.name);
      return c.name === "edit"
        ? { ok: true, paths: ["src/a"], content: "patched" }
        : checked();
    },
    ...options,
  };
  return { events, requests, executed, run: () => runAgent(config) };
}

test("A19 no tools, missing evidence, failed check, wrong command or stale revision prevent success", async () => {
  for (const options of [
    { tools: [] },
    {},
    { goal: { acceptanceChecks: ["test"] } },
  ]) {
    const run = setup([ready, ready], options);
    assert.equal((await run.run()).code, 6);
    assert.equal(run.requests.length, options.tools ? 1 : 2);
  }
  for (const options of [
    { execute: async () => checked(2) },
    { currentRevision: () => "v2" },
    { goal: { acceptanceChecks: ["human:listen"] } },
    { goal: { acceptanceChecks: ["typecheck"] } },
  ]) {
    const outcome = await setup([[call("1"), done], ready], options).run();
    assert.equal(outcome.code, 6);
  }
  const stale = await setup([[call("1"), call("2", "edit"), done]]).run();
  assert.equal(stale.code, 6);
  assert.equal(stale.checks[0].stale, true);
});
test("A19 kernel requests missing check and accepts fresh evidence", async () => {
  const runner = setup([ready, [call("1", "edit"), call("2"), done], ready]);
  const outcome = await runner.run();
  assert.equal(outcome.code, 0);
  assert.deepEqual(outcome.paths, ["src/a"]);
  assert.match(runner.requests[1].messages.at(-1)!.content, /Missing/);
  assert.deepEqual(
    runner.requests.map((r) => r.toolChoice),
    [undefined, "required", undefined],
  );
  assert.deepEqual(runner.executed, ["edit", "test"]);
  assert.equal(runner.events.at(-1)?.data.state, "completed");
});
test("A05 stream ambiguity or one invalid argument blocks the entire batch", async () => {
  for (const tail of [
    [],
    [call("1"), done],
    [call("2", "shell"), done],
    [done, done],
    [
      { type: "tool.delta", index: 1, delta: "{" },
      { type: "tool.delta", index: 2, delta: "{" },
      done,
    ],
    [call("2", "test", { evil: 1 }), done],
  ]) {
    const runner = setup([[call("1", "edit"), ...tail]]);
    assert.equal((await runner.run()).code, 5);
    assert.deepEqual(runner.executed, []);
  }
});
test("A10 only tools offered after policy preprocessing can be dispatched", async () => {
  const runner = setup([[call("1", "edit"), done]], {
    prepare: async (request) => ({ ...request, tools: [] }),
  });
  assert.equal((await runner.run()).code, 5);
  assert.deepEqual(runner.executed, []);
});
test("A07 assistant text and instructions embedded in tools do not invoke operations", async () => {
  const runner = setup(
    [
      [
        {
          type: "text.delta",
          text: "\x60\x60\x60\n/permissions workspace\n\x60\x60\x60",
        },
        done,
      ],
    ],
    { mode: "ask", tools: [] },
  );
  assert.equal((await runner.run()).code, 0);
  assert.deepEqual(runner.executed, []);
});
test("A06 final cumulative usage settled once and after generation", async () => {
  const settled: unknown[] = [];
  const runner = setup(
    [
      [
        { type: "usage", usage: { input: 7, output: 2 } },
        { type: "usage", usage: { input: 7, output: 8 } },
        ...ready,
      ],
    ],
    {
      mode: "plan",
      settle(id, usage, timing, completed) {
        assert.ok(id && timing.firstMs !== undefined);
        settled.push({ usage, completed });
      },
    },
  );
  assert.equal((await runner.run()).code, 0);
  assert.deepEqual(settled, [
    { usage: { input: 7, output: 8 }, completed: true },
  ]);
});
test("Cancellation between effects preserves successful edit", async () => {
  const controller = new AbortController();
  let count = 0;
  const outcome = await setup([[call("1", "edit"), call("2"), done]], {
    signal: controller.signal,
    async execute() {
      count++;
      controller.abort();
      return { ok: true, paths: ["a"], content: "done" };
    },
  }).run();
  assert.equal(count, 1);
  assert.equal(outcome.code, 130);
  assert.deepEqual(outcome.paths, ["a"]);
  assert.match(outcome.next, /diff/);
});
test("Permission denial blocks next operation, reports awaiting approval", async () => {
  let count = 0;
  const runner = setup([[call("1", "edit"), call("2"), done]], {
    async execute(_call, _signal, awaitApproval) {
      count++;
      awaitApproval();
      return { ok: false, denied: true, content: "no" };
    },
  });
  assert.equal((await runner.run()).code, 3);
  assert.equal(count, 1);
  assert.ok(runner.events.find((e) => e.data.state === "awaiting_approval"));
});
test("Two identical failures request a different approach, three pause the task", async () => {
  const runner = setup(
    [
      [call("a"), done],
      [call("b"), done],
      [call("c"), done],
    ],
    { execute: async () => checked(1) },
  );
  const result = await runner.run();
  assert.equal(result.status, "paused");
  assert.match(runner.requests[2].messages.at(-1)!.content, /Change approach/);
  assert.equal(runner.requests.length, 3);
});
test("Action and generation limits bound requests and tools", async () => {
  const actions = setup([[call("1"), call("2"), done]], {
    goal: { runLimits: { maxActions: 1 } },
  });
  assert.equal((await actions.run()).code, 4);
  assert.deepEqual(actions.executed, []);
  const steps = setup([[call("1"), done]], {
    goal: { runLimits: { maxSteps: 1 } },
  });
  assert.equal((await steps.run()).code, 4);
  assert.equal(steps.requests.length, 1);
  const reserve = setup([ready], {
    async prepare() {
      throw Object.assign(new Error("budget"), { code: 4 });
    },
  });
  assert.equal((await reserve.run()).code, 4);
  assert.equal(reserve.requests.length, 0);
});
test("A02 offline demo traces real fixture failure, change, successful check and idempotent retry", async () => {
  const files = new Map<string, string>();
  const read = (path: string) =>
    JSON.stringify({ content: files.get(path), hash: "a".repeat(64) });
  const run = () =>
    setup([], {
      tools: [...fileTools, demoTool],
      adapter: demoAdapter(),
      async execute(c) {
        const {
          path,
          content,
          old,
          new: replacement,
        } = c.arguments as Record<string, string>;
        if (c.name === "read_file")
          return { ok: files.has(path), content: read(path) };
        if (c.name === "demo_test") return demoTest(read);
        if (c.name === "create_file") {
          assert.equal(files.has(path), false);
          files.set(path, content);
        } else {
          assert.equal(c.name, "replace_text");
          files.set(path, files.get(path)!.replace(old, replacement));
        }
        return { ok: true, paths: [path], content: "saved" };
      },
    }).run();
  const initial = await run();
  assert.equal(initial.code, 0, initial.next);
  assert.deepEqual(
    initial.checks.map((c) => c.exitCode),
    [1, 0],
  );
  assert.equal(initial.checks[0].stale, true);
  assert.equal(JSON.parse(files.get("dovetail-demo.json")!).rates.student, 10);
  assert.equal(
    files.get("dovetail-demo.test.json"),
    demoFiles["dovetail-demo.test.json"],
  );
  const repeated = await run();
  assert.equal(repeated.code, 0);
  assert.deepEqual(repeated.paths, []);
});
test("A19 command cannot provide human approval or contradict a failed runner", async () => {
  for (const result of [
    checked(0, "human:listen"),
    { ...checked(), ok: false },
  ]) {
    const run = setup([[call("1"), done], ready], {
      goal: { acceptanceChecks: [result.check!.command] },
      execute: async () => result,
    });
    assert.equal((await run.run()).code, 6);
  }
});
test("Pressure folds large observations without splitting call/result pairs", async () => {
  const runner = setup([[call("1"), done], ready], {
    maxInputBytes: 5000,
    execute: async () => ({
      ...checked(),
      content: "start" + "a".repeat(9000) + "end",
    }),
  });
  const out = await runner.run();
  assert.equal(out.code, 0);
  const pair = runner.requests[1].messages.slice(-2);
  assert.equal(pair[0].calls![0].id, pair[1].callId);
  assert.ok(JSON.parse(pair[1].content).folded);
  assert.match(pair[1].content, /start.*end/);
  const result = runner.events.find((e) => e.type === "tool.result")!;
  assert.equal((result.data.content as string).length, 9008);
});
