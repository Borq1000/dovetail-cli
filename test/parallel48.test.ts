import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { run } from "../src/runner.js";
import { Team } from "../src/runtime/team.js";
import { runAgent, type AgentOptions } from "../src/core/index.js";
import { fileTools } from "../src/tools/schema.js";
import { Store } from "../src/store/index.js";
import { prepare } from "../src/providers/protocol.js";
import { cacheModels } from "../src/providers/capabilities.js";
import {
  createAdapter,
  presets,
  type Call,
  type Profile,
  type Support,
} from "../src/providers/index.js";

const searches: Call[] = ["alpha", "beta"].map((word) => ({
  id: "wire-" + word,
  name: "search_text",
  arguments: { path: word + ".txt", query: word },
}));

async function project(
  t: TestContext,
  parallelTools: Support,
  batch = searches,
) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-reads-")));
  const home = join(temp, "home"),
    root = join(temp, "project");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  for (const word of ["alpha", "beta"])
    writeFileSync(join(root, word + ".txt"), word);
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const { id } = db.create("reader", "plan");
  const broker = new Broker(config, db, id, async () => false, "read-only");
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    const calls = requests.length === 1;
    const message = calls
      ? {
          role: "assistant",
          tool_calls: batch.map((call) => ({
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.arguments),
            },
          })),
        }
      : { role: "assistant", content: "Done." };
    res.setHeader("Content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: calls ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 80, completion_tokens: 30 },
      }),
    );
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const profile: Profile = {
    ...presets.custom,
    baseURL: "http://127.0.0.1:" + addr.port,
    capabilities: { tools: "yes", streaming: "no", parallelTools },
  };
  const options = {
    broker,
    profile,
    profileId: "reader",
    mode: "plan" as const,
    context: "",
    task: "Inspect both files",
    send: "workspace",
    only: [...new Set(batch.map((c) => c.name))],
    signal: AbortSignal.timeout(20000),
    limits: { maxSteps: 2, maxActions: batch.length, timeoutMs: 15000 },
    emit(_type: string, _data: Record<string, unknown>) {},
  };
  return { options, requests, broker, db, id, server };
}

test("F093 two real search workers overlap, reverse completion preserves journal and wire IDs", async (t) => {
  const { options, requests, broker, db, id } = await project(t, "yes");
  const search = broker.files.search.bind(broker.files);
  const trace: string[] = [],
    started: unknown[] = [];
  let running = 0,
    peak = 0;
  let release!: () => void;
  const secondFinished = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Only release the first result after the second worker has returned.
  // The watchdog bounds a broken serial implementation, never proves overlap.
  const watchdog = setTimeout(release, 6000);
  t.after(() => clearTimeout(watchdog));
  broker.files.search = async (...args) => {
    const query = args[1].query;
    const worker = search(...args);
    peak = Math.max(peak, ++running);
    trace.push("start " + query);
    const content = await worker;
    running--;
    if (query === "alpha") await secondFinished;
    trace.push("end " + query);
    if (query === "beta") release();
    return content;
  };
  const result = await run({
    ...options,
    emit(type, data) {
      if (type === "tool.started") started.push(data.callId);
    },
    emitStep(result, goal) {
      db.appendStep(id, "parallel", result, goal, "plan.updated");
    },
  });
  assert.equal(result.code, 0, result.next);
  assert.equal(
    peak,
    2,
    "both worker promises must overlap before the release barrier",
  );
  assert.deepEqual(trace, [
    "start alpha",
    "start beta",
    "end beta",
    "end alpha",
  ]);
  assert.equal(new Set(started).size, 2);
  const committed = db.events(id).filter((e) => e.turnId === "parallel");
  assert.deepEqual(
    committed.map((e) => e.type),
    ["tool.result", "plan.updated", "tool.result", "plan.updated"],
  );
  assert.deepEqual(
    committed.filter((e) => e.type === "tool.result").map((e) => e.data.callId),
    started,
  );
  assert.deepEqual(
    result.messages.filter((m) => m.role === "tool").map((m) => m.callId),
    started,
  );
  const outputs = requests[1].messages.filter((m: any) => m.role === "tool");
  assert.deepEqual(
    outputs.map((m: any) => [m.tool_call_id, JSON.parse(m.content).content]),
    [
      ["wire-alpha", "alpha.txt:1: alpha\n"],
      ["wire-beta", "beta.txt:1: beta\n"],
    ],
  );
});

test("F093 serial HTTP contract rejects a multi-call response before any tool starts", async (t) => {
  const { options, requests, broker } = await project(t, "no");
  const read = t.mock.method(broker.files, "search");
  const result = await run(options);
  assert.equal(result.code, 5);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].parallel_tool_calls, false);
  for (const protocol of ["responses", "chat-completions"]) {
    const body = prepare(
      { ...options.profile, protocol },
      {
        messages: [],
        tools: [
          { name: "sample", description: "", parameters: { type: "object" } },
        ],
      },
    ).body;
    assert.equal((body as any).parallel_tool_calls, false);
  }
  const request = {
    messages: [{ role: "system" as const, content: "Inspect." }],
    tools: fileTools,
  };
  const native = prepare({ ...options.profile, protocol: "ollama" }, request)
    .body as any;
  assert.equal(native.parallel_tool_calls, undefined);
  assert.match(
    native.messages[0].content,
    /^Inspect\.\nReturn at most one tool call/,
  );
  assert.equal(request.messages[0].content, "Inspect.");
});

test("F093 pending steering at tool.started fences both reads before workspace access", async (t) => {
  const { options, requests, broker, db, id } = await project(t, "yes");
  const team = new Team(db, id);
  const channel = team.start(
    "main",
    "reader",
    "reviewer",
    options.task,
    options.signal,
  );
  const search = t.mock.method(broker.files, "search");
  let sent = false;
  const result = await run({
    ...options,
    channel,
    emit(type) {
      if (!sent && type === "tool.started") {
        sent = true;
        team.send("main", "Stop reading these files.");
      }
    },
  });
  assert.equal(result.code, 0, result.next);
  assert.equal(sent, true);
  assert.equal(search.mock.callCount(), 0);
  assert.deepEqual(
    requests[1].messages.slice(-3).map((m: any) => m.role),
    ["tool", "tool", "user"],
  );
  assert.match(requests[1].messages.at(-1).content, /Stop reading/);
  assert.equal(team.inbox().length, 0);
});

test("F093 conflicting creates and their approval prompts wait for both reads and execute one at a time", async (t) => {
  const writes: Call[] = ["note.txt", "note.txt", "other.txt"].map(
    (path, i) => ({
      id: "create-" + i,
      name: "create_file",
      arguments: { path, content: "value-" + i },
    }),
  );
  const { options, broker } = await project(t, "yes", [...searches, ...writes]);
  broker.permission = "ask";
  const trace: string[] = [];
  broker.approve = async () => {
    trace.push("prompt");
    await new Promise((resolve) => setImmediate(resolve));
    trace.push("approved");
    return true;
  };
  const result = await run({
    ...options,
    mode: "build",
    emit(type, data) {
      if (type === "tool.started") trace.push("start " + data.name);
      if (type === "tool.result")
        trace.push("end " + data.name + " " + data.ok);
    },
  });
  // The unverified build still requires human confirmation.
  assert.equal(result.status, "awaiting_confirmation", result.next);
  assert.deepEqual(trace, [
    "start search_text",
    "start search_text",
    "end search_text true",
    "end search_text true",
    "start create_file",
    "prompt",
    "approved",
    "end create_file true",
    "start create_file",
    "end create_file false",
    "start create_file",
    "prompt",
    "approved",
    "end create_file true",
  ]);
  assert.equal(
    readFileSync(join(broker.config.root, "note.txt"), "utf8"),
    "value-0",
  );
  assert.equal(
    readFileSync(join(broker.config.root, "other.txt"), "utf8"),
    "value-2",
  );
});

const reads: Call[] = ["a", "b", "c", "d"].map((id) => ({
  id,
  name: "read_file",
  arguments: { path: id },
}));

function scripted(
  calls: Call[],
  execute: AgentOptions["execute"],
  overrides: Partial<AgentOptions> = {},
) {
  let first = true;
  return runAgent({
    task: "inspect",
    mode: "plan",
    tools: fileTools,
    signal: AbortSignal.timeout(10000),
    parallelTools: "yes",
    canReadWithoutApproval: () => true,
    adapter: {
      async *generate() {
        if (first) {
          first = false;
          for (const call of calls) yield { type: "tool.complete", call };
        } else yield { type: "text.delta", text: "Done." };
        yield { type: "completed" };
      },
    },
    emit() {},
    execute,
    ...overrides,
  });
}

test("F093 the scheduler bounds concurrency and serializes aliased edit witnesses and interactive reads", async () => {
  for (const policy of ["yes", "unknown", "ask", "alias"] as const) {
    const trace: string[] = [];
    const calls =
      policy === "alias"
        ? [reads[0], { ...reads[1], arguments: { path: "./a" } }]
        : reads;
    const result = await scripted(
      calls,
      async (c, _signal, waiting) => {
        if (policy === "ask") waiting();
        trace.push("+" + c.id);
        await new Promise((resolve) => setImmediate(resolve));
        trace.push("-" + c.id);
        return { ok: true, content: c.id };
      },
      {
        parallelTools: policy === "unknown" ? "unknown" : "yes",
        canReadWithoutApproval: () => policy !== "ask",
      },
    );
    assert.equal(result.code, 0, result.next);
    assert.deepEqual(
      trace,
      policy === "yes"
        ? ["+a", "+b", "-a", "-b", "+c", "+d", "-c", "-d"]
        : calls.flatMap((c) => ["+" + c.id, "-" + c.id]),
      policy,
    );
  }
});

test("F093 plugin serial contract, action budget, settlement and schema errors reject the entire batch", async () => {
  for (const [code, overrides, batch = reads] of [
    [5, { parallelTools: "no" }],
    [4, { goal: { runLimits: { maxActions: 1 } } }],
    [
      3,
      {
        settle() {
          throw Object.assign(Error("budget"), { code: 3 });
        },
      },
    ],
    [5, {}, [...reads, { ...reads[0], id: "bad", arguments: {} }]],
  ] as [number, Partial<AgentOptions>, Call[]?][]) {
    let count = 0;
    const result = await scripted(
      batch,
      async () => {
        count++;
        return { ok: true, content: "" };
      },
      overrides,
    );
    assert.equal(result.code, code, result.next);
    assert.equal(count, 0);
  }
});

test("F093 drain both reads on errors or abort before returning, without launching a later pair", async () => {
  for (const event of ["reject", "abort", "denied", "prompt"]) {
    const controller = new AbortController();
    const seen: string[] = [];
    const result = await scripted(
      reads,
      async (c, signal, waiting) => {
        seen.push(c.id);
        if (c.id === "a") {
          if (event === "reject") throw Error("failed read");
          if (event === "prompt") waiting();
          if (event === "denied")
            return { ok: false, content: "No", denied: true };
        } else if (event === "abort") controller.abort();
        await new Promise((resolve) => setImmediate(resolve));
        seen.push(c.id + " done");
        signal.throwIfAborted();
        return { ok: true, content: "read" };
      },
      { signal: controller.signal },
    );
    assert.equal(
      result.code,
      event === "abort" ? 130 : event === "reject" ? 1 : 3,
      result.next,
    );
    assert.deepEqual(
      seen.filter((x) => x.length === 1),
      ["a", "b"],
    );
    assert.ok(seen.includes("b done"));
  }
});

test("F093 admission listeners can stop both reads without leaking work", async () => {
  for (const event of ["abort", "journal", "policy"]) {
    const controller = new AbortController();
    let allowed = true,
      count = 0;
    const outcome = await scripted(
      reads,
      async () => {
        count++;
        return { ok: true, content: "unreachable" };
      },
      {
        signal: controller.signal,
        canReadWithoutApproval: () => allowed,
        emit(type, data) {
          if (type !== "tool.started" || data.callId !== "b") return;
          if (event === "abort") controller.abort();
          if (event === "journal") throw Error("cannot persist start");
          if (event === "policy") allowed = false;
        },
      },
    );
    assert.equal(
      outcome.code,
      event === "abort" ? 130 : event === "journal" ? 1 : 3,
      outcome.next,
    );
    assert.equal(count, 0);
  }
});

test("F093 a catalogue refresh cannot relax a serial request already sent", async (t) => {
  const { options, requests, server } = await project(t, "unknown");
  const { profile, signal } = options;
  const refresh = (parallelTools: Support) =>
    cacheModels(profile, [
      { id: profile.model, capabilities: { parallelTools } },
    ]);
  refresh("no");
  server.prependOnceListener("request", () => refresh("yes"));
  const events = [];
  for await (const event of createAdapter(profile).generate(
    {
      messages: [{ role: "user", content: "inspect" }],
      tools: fileTools,
    },
    signal,
  ))
    events.push(event);
  assert.equal(requests[0].parallel_tool_calls, false);
  assert.equal(events.at(-1)?.type, "error");
  assert.equal(
    events.some((e) => e.type === "tool.complete"),
    false,
  );
});
