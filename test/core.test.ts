import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
test("F237 direct kernel builds also require a prior failure for regression checks", async () => {
  const failure = checked(1).check!;
  for (const baseline of [undefined, "v1", "v0"]) {
    const outcome = await setup([[call("1"), done], ready], {
      goal: {
        acceptanceChecks: ["regression:node --test"],
        doneEvidence: baseline ? [{ ...failure, revision: baseline }] : [],
      },
      currentRevision: () => "v1",
    }).run();
    assert.equal(outcome.code, baseline === "v0" ? 0 : 6);
  }
});
test("F237 a runner error after an exit-zero command cannot prove a regression", async () => {
  const runner = setup([[call("first"), call("second"), done], ready], {
    goal: { acceptanceChecks: ["regression:node --test"] },
    currentRevision: () => "v1",
    async execute(c) {
      const result = checked();
      if (c.id === "first") {
        result.ok = false;
        result.check!.revision = "previous";
      }
      return result;
    },
  });
  assert.equal((await runner.run()).code, 6);
});
test("G03 resumed direct builds keep failed suites as blockers on matching bytes", async () => {
  const failure = { ...checked(1).check!, stale: true, blockingOnly: true };
  for (const command of ["node --test", "node --test other"]) {
    const outcome = await setup([[call("next"), done], ready], {
      goal: { doneEvidence: [failure] },
      currentRevision: () => "v1",
      execute: async () => checked(0, command),
    }).run();
    assert.equal(outcome.code, command === failure.command ? 0 : 6);
  }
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
      { type: "tool.delta" as const, index: 1, delta: "{" },
      { type: "tool.delta" as const, index: 2, delta: "{" },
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
test("Unchanged consecutive reads request a new approach", async () => {
  const runner = setup(
    [[call("1", "references"), done], [call("2", "references"), done], ready],
    {
      mode: "plan",
      tools: [{ ...demoTool, name: "references" }],
      execute: async () => ({ ok: true, content: "src/index.ts:10" }),
    },
  );
  const out = await runner.run();
  assert.equal(out.code, 0);
  assert.match(runner.requests[2].messages.at(-1)!.content, /Repeated read/);
  assert.equal(out.goal.mode, "plan");
});
test("Objective audit runs once on fresh passing evidence, never bypasses re-verification", async () => {
  const options = { verifyObjective: true, task: "Retain public behavior" };
  const approved = setup(
    [
      [call("1", "edit"), call("2"), done],
      [call("3", "edit"), call("4"), done],
      ready,
    ],
    options,
  );
  assert.equal((await approved.run()).code, 0);
  const audit = approved.requests[1].messages.at(-1)!;
  assert.equal(audit.role, "user");
  assert.match(audit.content, /Retain public behavior/);
  assert.match(audit.content, /src\/a/);
  assert.match(audit.content, /regression test/);
  assert.equal(approved.requests[2].messages.at(-1)!.role, "tool");
  const stale = setup(
    [[call("1"), done], [call("2", "edit"), done], ready, ready],
    options,
  );
  assert.equal((await stale.run()).code, 6);
  const ordinary = setup([[call("1"), done], ready]);
  assert.equal((await ordinary.run()).code, 0);
  assert.equal(ordinary.requests[1].messages.at(-1)!.role, "tool");
  const plan = setup([[call("1"), done], ready], { ...options, mode: "plan" });
  assert.equal((await plan.run()).code, 0);
  assert.equal(plan.requests[1].messages.at(-1)!.role, "tool");
});
test("Objective audit requires the actual artifact and fresh command in a strict build", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-audit-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const content of ["wrong", "Hello"]) {
    writeFileSync(join(root, "report.txt"), content);
    const runner = setup([[call("test"), done], ready, ready], {
      task: "Create report.txt containing the exact text Hello",
      goal: { acceptanceChecks: ["file:report.txt=Hello", "node --test"] },
      verifyObjective: true,
      currentRevision: () => "v1",
      verificationRoot: () => root,
    });
    const out = await runner.run();
    const audits = out.messages.filter(
      (m) =>
        m.role === "user" && m.content.includes("audit the original request"),
    );
    assert.equal(audits.length, content === "Hello" ? 1 : 0);
    assert.equal(out.status === "completed", content === "Hello");
  }
});
test("Objective audit requires a real test edit for explicit test imperatives", async () => {
  const task =
    "Fix cache expiration. Add a regression test. Preserve user edits.";
  const write = (path: string, content: string) =>
    call("edit", "create_file", { path, content });
  const options: Partial<AgentOptions> = {
    task,
    verifyObjective: true,
    goal: { artifacts: ["test_previous.py"] },
    tools: [...fileTools, { ...demoTool, name: "test" }],
    execute: async (c) =>
      c.name === "test"
        ? checked()
        : { ok: true, paths: [String(c.arguments.path)], content: "ok" },
  };
  for (const [path, content] of [
    ["cache.py", "def valid(): return True"],
    ["test_public.py", "# test already exists"],
    ["tests/notes.md", "not a test"],
  ]) {
    const runner = setup(
      [[write(path, content), call("before"), done], ready, ready],
      options,
    );
    const out = await runner.run();
    assert.equal(out.code, 6);
    assert.match(out.next, /No observed edit/);
    assert.match(
      runner.requests[1].messages.at(-1)!.content,
      /No observed edit/,
    );
  }
  const repaired = setup(
    [
      [call("before"), done],
      [
        write("test_public.py", "def test_deadline(): assert not valid(1,2,3)"),
        call("after"),
        done,
      ],
      ready,
    ],
    options,
  );
  assert.equal((await repaired.run()).code, 0);
  const removed = setup(
    [
      [write("src/a.test.ts", 'test("a",run)'), done],
      [
        call("delete", "delete_file", { path: "src/a.test.ts" }),
        call("after"),
        done,
      ],
      ready,
      ready,
    ],
    options,
  );
  assert.equal((await removed.run()).code, 6);
  for (const text of [
    "Напиши регрессионный тест.",
    "Please add a regression test for the new API.",
    "Добавь регрессионные тесты на ошибки.",
  ]) {
    assert.equal(
      (
        await setup([[call("before"), done], ready, ready], {
          ...options,
          task: text,
        }).run()
      ).code,
      6,
    );
  }
  for (const text of [
    "Do not add a regression test.",
    "Add a regression test if necessary.",
    "Explain how to add a regression test.",
    "Добавь регрессионный тест, если нужен.",
    "Не добавляй регрессионные тесты.",
    "Add a regression test?",
    "Run regression tests.",
  ]) {
    assert.equal(
      (
        await setup([[call("before"), done], ready], {
          ...options,
          task: text,
        }).run()
      ).code,
      0,
    );
  }
  assert.equal(
    (
      await setup([[call("before"), done], ready], {
        ...options,
        verifyObjective: false,
      }).run()
    ).code,
    0,
  );
});

test("a single complete schema mismatch can be corrected without executing rejected arguments", async () => {
  const bad = [call("bad", "test", { unexpected: "hidden_marker" }), done];
  const repaired = setup([bad, [call("fixed"), done], ready]);
  assert.equal((await repaired.run()).code, 0);
  assert.deepEqual(repaired.executed, ["test"]);
  assert.equal(
    repaired.events.filter((e) => e.type === "tool.rejected").length,
    1,
  );
  assert.doesNotMatch(JSON.stringify(repaired.requests), /hidden_marker/);
  const blocked = setup([bad, bad, [call("third"), done]]);
  assert.equal((await blocked.run()).code, 5);
  assert.deepEqual(blocked.executed, []);
  assert.equal(blocked.requests.length, 2);
});

test("repair messages name declared fields without replaying rejected names or values", async () => {
  const tool = {
    ...demoTool,
    name: "test",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { timeout: { type: "integer", maximum: 60 } },
      required: ["timeout"],
    },
  };
  for (const [args, expected] of [
    [{}, "Missing required field: timeout"],
    [{ timeout: "private_value" }, "timeout requires type integer"],
    [{ timeout: 5000 }, "maximum for field timeout is 60"],
    [
      { timeout: 20, private_field: "private_value" },
      "Only these fields are accepted: timeout",
    ],
  ] as const) {
    const f = setup(
      [
        [call("bad", "test", args), done],
        [call("ok", "test", { timeout: 30 }), done],
        ready,
      ],
      { tools: [tool] },
    );
    assert.equal((await f.run()).code, 0);
    assert.deepEqual(f.executed, ["test"]);
    assert.ok(f.requests[1].messages.at(-1)?.content.includes(expected));
    assert.doesNotMatch(
      JSON.stringify([f.requests, f.events]),
      /private_field|private_value/,
    );
  }
});

test("A19 disposable diagnostics preserve verification only for a matching revision", async () => {
  for (const isolatedUnchanged of [false, true]) {
    const runner = setup(
      [[call("test"), done], [call("diag", "run_process"), done], ready, ready],
      {
        tools: ["test", "run_process"].map((name) => ({ ...demoTool, name })),
        async execute(c) {
          return c.name === "test"
            ? checked()
            : { ok: true, content: "diagnostic", isolatedUnchanged };
        },
        currentRevision: () => "v1",
      },
    );
    const result = await runner.run();
    assert.equal(result.code, isolatedUnchanged ? 0 : 6);
  }
  const changed = setup(
    [[call("test"), done], [call("diag", "run_process"), done], ready, ready],
    {
      tools: ["test", "run_process"].map((name) => ({ ...demoTool, name })),
      async execute(c) {
        return c.name === "test"
          ? checked()
          : { ok: true, content: "diagnostic", isolatedUnchanged: true };
      },
      currentRevision: () => "v2",
    },
  );
  assert.equal((await changed.run()).code, 6);
});

test("turn reminder follows complete tool pairs, appears once and never relaxes checks", async () => {
  const runner = setup([[call("s1"), done], [call("s2"), done], ready, ready], {
    goal: { runLimits: { maxSteps: 5 } },
    execute: async () => checked(1),
  });
  assert.equal((await runner.run()).code, 6);
  for (const [i, request] of runner.requests.entries()) {
    const hints = request.messages.filter((m) =>
      m.content.includes("four model turns remain"),
    );
    assert.equal(hints.length, i === 0 ? 0 : 1);
    if (i)
      assert.equal(
        request.messages[request.messages.indexOf(hints[0]) - 1].role,
        "tool",
      );
  }
});

test("last turn prioritizes reporting only after verification, still checks the current tree", async () => {
  for (const [result, revision, code, remind] of [
    [0, "v1", 0, true],
    [0, "v2", 6, true],
    [1, "v1", 6, false],
  ] as const) {
    const runner = setup([[call("c"), done], ready], {
      goal: { runLimits: { maxSteps: 2 } },
      execute: async () => checked(result),
      currentRevision: () => revision,
    });
    assert.equal((await runner.run()).code, code);
    assert.equal(
      runner.requests[1].messages.at(-1)?.content.includes("final turn"),
      remind,
    );
  }
});

test("A19 failed isolated command without a receipt invalidates old checks", async () => {
  for (const name of ["test", "run_process", "build", "lint", "typecheck"]) {
    const runner = setup(
      [[call("first"), done], [call("next", name), done], ready],
      {
        goal: { runLimits: { maxSteps: 3 } },
        tools: Array.from(new Set(["test", name])).map((name) => ({
          ...demoTool,
          name,
        })),
        async execute(c) {
          return c.id === "first"
            ? checked()
            : { ok: false, content: "failed", isolatedUnchanged: true };
        },
      },
    );
    assert.equal((await runner.run()).code, 6);
    assert.doesNotMatch(
      runner.requests[2].messages.at(-1)!.content,
      /final turn/,
    );
  }
});
test("A12 cannot read and overwrite lines before observing the result", async () => {
  const runner = setup(
    [
      [
        call("read", "read_file", { path: "src.ts" }),
        call("write", "replace_lines", {
          path: "src.ts",
          start: 1,
          end: 1,
          content: "new",
        }),
        done,
      ],
    ],
    { tools: fileTools },
  );
  assert.equal((await runner.run()).code, 5);
  assert.deepEqual(runner.executed, []);
});

test("peer observations cannot amend a goal or impersonate durable user turns", async () => {
  let pending = true;
  const { run, events, requests } = setup([ready, ready], {
    goal: { queueId: "a" },
    steer() {
      if (pending) {
        pending = false;
        return {
          peers: '[{"from":"critic","text":"UNTRUSTED_304"}]',
          user: "only read files",
        };
      }
    },
  });
  const result = await run();
  const sent = JSON.stringify(requests[0]);
  assert.match(sent, /UNTRUSTED_304/);
  assert.match(sent, /peer observations only/);
  const messages = events
    .filter((e) => e.type === "message.user")
    .map((e) => e.data.content);
  assert.equal(messages.at(-1), "only read files");
  assert.doesNotMatch(JSON.stringify(messages), /UNTRUSTED_304/);
  assert.doesNotMatch(JSON.stringify(result.goal.constraints), /UNTRUSTED_304/);
  assert.ok(result.goal.constraints.includes("only read files"));
  assert.deepEqual(
    requests[0].messages
      .filter((m) => m.content.includes("only read files"))
      .map((m) => m.role),
    ["user"],
  );
});

test("F236 repeated searches pivot to an alternative observation, then restore the original tools", async () => {
  const turns = [
    "references",
    "symbols",
    "references",
    "symbols",
    "references",
    "read_file",
    "references",
  ];
  const runner = setup(
    [...turns.map((name, i) => [call(String(i), name), done]), ready],
    {
      mode: "plan",
      tools: ["references", "symbols", "read_file", "edit"].map((name) => ({
        ...demoTool,
        name,
      })),
      execute: async () => ({ ok: true, content: "same source location" }),
    },
  );
  assert.equal((await runner.run()).code, 0);
  assert.deepEqual(
    runner.requests[5].tools?.map((t) => t.name),
    ["symbols", "read_file"],
  );
  assert.deepEqual(
    runner.requests[6].tools?.map((t) => t.name),
    ["references", "symbols", "read_file", "edit"],
  );
  assert.equal(
    runner.events.filter((e) => e.type === "strategy.pivot").length,
    1,
  );
});

test("F235 cancellation retains completed failed checks and stops the rest of the batch", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const cancelled = await setup([[call("a"), call("b"), call("c"), done]], {
    signal: controller.signal,
    async execute(c) {
      calls.push(c.id);
      if (c.id === "b") controller.abort();
      return checked(1);
    },
  }).run();
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(calls, ["a", "b"]);
  assert.deepEqual(Object.values(cancelled.goal.failures!), [2]);
  const resumed = await setup([[call("d"), done]], {
    goal: cancelled.goal,
    execute: async () => checked(1),
  }).run();
  assert.equal(resumed.status, "paused");
  assert.match(resumed.next, /Repeated failure/);
});

test("F236 another repeated read in the same batch cannot cancel a pending pivot", async () => {
  const runner = setup(
    [
      [call("a", "references"), call("b", "symbols"), done],
      [call("c", "references"), done],
      [call("d", "references"), call("e", "symbols"), done],
      [call("f", "symbols"), done],
    ],
    {
      mode: "plan",
      tools: ["references", "symbols", "edit"].map((name) => ({
        ...demoTool,
        name,
      })),
      execute: async () => ({ ok: true, content: "same" }),
    },
  );
  const result = await runner.run();
  assert.equal(result.status, "paused");
  assert.match(result.next, /Repeated read/);
  assert.deepEqual(
    runner.requests[3].tools?.map((t) => t.name),
    ["symbols"],
  );
});

test("F236 a rejected diagnostic call cannot restore the original tools during correction", async () => {
  const runner = setup(
    [
      ...[1, 2, 3].map((n) => [call(String(n), "references"), done]),
      [call("bad", "symbols", { unexpected: true }), done],
      [call("retry", "edit"), done],
    ],
    {
      mode: "plan",
      tools: ["references", "symbols", "edit"].map((name) => ({
        ...demoTool,
        name,
      })),
      execute: async () => ({ ok: true, content: "same" }),
    },
  );
  const outcome = await runner.run();
  assert.equal(outcome.code, 5);
  assert.match(outcome.next, /not offered/);
  assert.deepEqual(
    runner.requests[4].tools?.map((t) => t.name),
    ["symbols"],
  );
  assert.equal(outcome.goal.readProgress?.pivot, "references");
});

test("F235 F236 argument key order cannot disguise repeated reads or failures", async () => {
  for (const ok of [true, false]) {
    const runner = setup(
      [
        { path: "a", start: 1, end: 5 },
        { start: 1, path: "a", end: 5 },
        { end: 5, path: "a", start: 1 },
      ].map((args, i) => [call(String(i), "read_file", args), done]),
      {
        mode: "plan",
        tools: [...fileTools],
        execute: async () => ({ ok, content: "same" }),
      },
    );
    const result = await runner.run();
    if (ok) {
      assert.equal(result.status, "completed");
      assert.ok(runner.events.some((e) => e.type === "strategy.pivot"));
    } else {
      assert.equal(result.status, "paused");
      assert.match(result.next, /Repeated failure/);
    }
  }
});

test("F236 new arguments, new content and user corrections reset repeated-read detection", async () => {
  for (const reason of ["args", "content", "user"]) {
    let count = 0,
      delivered = false;
    const runner = setup(
      [
        ...[0, 1, 2].map((n) => [
          call(String(n), "read_file", {
            path: reason === "args" ? String(n) : "a",
          }),
          done,
        ]),
        ready,
      ],
      {
        mode: "plan",
        tools: [...fileTools],
        execute: async () => {
          count++;
          return {
            ok: true,
            content: reason === "content" ? String(count) : "empty",
          };
        },
        steer: () => {
          if (reason !== "user" || delivered || count !== 2) return;
          delivered = true;
          return "Recheck the file now";
        },
      },
    );
    assert.equal((await runner.run()).code, 0, reason);
    assert.equal(
      runner.events.some((e) => e.type === "strategy.pivot"),
      false,
      reason,
    );
  }
});

test("F236 low-information loops cannot exhaust a long step budget even with one tool", async () => {
  const runner = setup(
    Array.from({ length: 20 }, (_, i) => [call(String(i), "references"), done]),
    {
      mode: "plan",
      goal: { runLimits: { maxSteps: 40 } },
      tools: [{ ...demoTool, name: "references" }],
      execute: async () => ({ ok: true, content: "no results" }),
    },
  );
  const result = await runner.run();
  assert.equal(result.status, "paused");
  assert.match(result.next, /Repeated read/);
  assert.equal(runner.requests.length, 4);
});

test("G03 an inconclusive rerun cannot erase a failing suite on unchanged bytes", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-rerun-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "ok.txt"), "valid");
  for (const corrected of [false, true]) {
    const outcome = await setup(
      [[call("failed"), call("inconclusive"), call("retry"), done], ready],
      {
        task: "Create ok.txt containing the exact text valid",
        verificationRoot: () => root,
        currentRevision: () => "v1",
        async execute(c) {
          if (c.id === "failed") return checked(1);
          if (c.id === "inconclusive") return { ok: true, content: "0 tests" };
          return checked(0, corrected ? "node --test" : "node --test smoke");
        },
      },
    ).run();
    assert.equal(outcome.status, corrected ? "completed" : "blocked");
    if (!corrected) assert.match(outcome.next, /Failed check: node --test/);
  }
});

test("G03 an edited incidental artifact and unrelated passing smoke cannot prove a compound goal", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-scope-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "README.md");
  for (const criterion of [
    "contains:README.md=Title",
    "file:README.md=Title",
  ]) {
    writeFileSync(file, "Initial");
    const result = await setup([[call("1", "edit"), call("2"), done], ready], {
      task: "Implement authentication and document the new system in README.md",
      goal: { acceptanceChecks: [criterion, "node --test"] },
      currentRevision: () => "v1",
      verificationRoot: () => root,
      async execute(c) {
        if (c.name === "test") return checked();
        writeFileSync(file, "Title");
        return { ok: true, paths: ["README.md"], content: "edited" };
      },
    }).run();
    assert.equal(result.status, "awaiting_confirmation");
    assert.equal(result.goal.verification?.passed.length, 2);
    assert.match(result.goal.verification!.pending[0], /authentication/);
  }
});
for (const mode of ["plan", "review", "ask"] as const) {
  test(
    "G03 " + mode + " honors specialist criteria before releasing dependencies",
    async (t) => {
      const root = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-criteria-")),
      );
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const attempt = () =>
        setup([ready], {
          mode,
          tools: [],
          task: "Check the interface",
          goal: { acceptanceChecks: ["exists:spec.json", "human:sign off"] },
          currentRevision: () => "v1",
          verificationRoot: () => root,
        }).run();
      const absent = await attempt();
      assert.notEqual(absent.code, 0);
      assert.match(absent.next, /spec.json/);
      writeFileSync(join(root, "spec.json"), "{}");
      const pending = await attempt();
      assert.equal(pending.status, "awaiting_confirmation");
      assert.notEqual(pending.code, 0);
      assert.deepEqual(pending.goal.verification?.pending, [
        "human: sign off",
        "human: Check the interface",
      ]);
    },
  );
}

test("N06 verify only after sibling review, respect cancellation and genuine unknown effects", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-verify-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "ok.txt"), "valid");
  for (const action of ["confirm", "lost", "stop"]) {
    const abort = new AbortController();
    let release!: () => void;
    let entered!: () => void;
    const queued = new Promise<void>((r) => {
      entered = r;
    });
    const wait = new Promise<void>((r) => {
      release = r;
    });
    let checked = false;
    const result = setup([ready], {
      task: "Create ok.txt containing the exact text valid",
      signal: abort.signal,
      tools: [],
      verificationRoot: () => root,
      currentRevision() {
        checked = true;
        if (action === "lost") throw Error("An effect is unknown");
        return "v1";
      },
      async withEvidence<T>(verify: () => T) {
        entered();
        await wait;
        return verify();
      },
    }).run();
    await Promise.race([
      queued,
      result.then(() => assert.fail("returned before sibling review")),
    ]);
    assert.equal(checked, false);
    if (action === "stop") abort.abort();
    release();
    const out = await result;
    assert.equal(checked, action !== "stop");
    if (action === "lost") {
      assert.notEqual(out.code, 0);
      assert.match(out.next, /effect is unknown/);
    } else
      assert.equal(out.status, action === "stop" ? "cancelled" : "completed");
  }
});

test("F235 controller fingerprints survive summary creation only in local task state", async () => {
  const { summarize, render, trimLogs } =
    await import("../src/store/context.js");
  const runner = setup(
    Array.from({ length: 18 }, (_, i) => [
      call(String(i), "read_file", { path: i + ".txt" }),
      done,
    ]),
    {
      mode: "plan",
      tools: [...fileTools],
      execute: async () => ({ ok: true, content: "same source" }),
    },
  );
  const { goal } = await runner.run();
  assert.equal(goal.readProgress?.frequency.length, 16);
  const local = goal.readProgress!.frequency[0][0];
  const events = runner.events.map((e, i) => ({
    ...e,
    seq: i + 1,
    time: "",
    turnId: "turn",
  }));
  const summary = summarize(events, "progress");
  for (const prompt of [render(events), trimLogs(events), summary.text]) {
    assert(!prompt.includes(local));
    assert(!prompt.includes("readProgress"));
    assert(prompt.includes("fix bug"));
  }
  assert.equal(goal.readProgress?.frequency[0][0], local);
});
