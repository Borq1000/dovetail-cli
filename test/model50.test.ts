import assert from "node:assert/strict";
import test from "node:test";
import {
  capabilityReport,
  createAdapter,
  presets,
  type ModelEvent,
  type ModelRequest,
  type Profile,
} from "../src/providers/index.js";
import { cacheModels } from "../src/providers/capabilities.js";
import { prepare } from "../src/providers/protocol.js";

const request: ModelRequest = {
  messages: [{ role: "user", content: "inspect" }],
  tools: [
    { name: "read", description: "read", parameters: { type: "object" } },
  ],
};
const chat: Profile = {
  ...presets.custom,
  capabilities: { tools: "yes", streaming: "no", parallelTools: "yes" },
};
const call = (id: string, args = "{}") => ({
  id,
  type: "function",
  function: { name: "read", arguments: args },
});
const batch = (...tool_calls: unknown[]) =>
  Response.json({
    choices: [
      {
        message: { role: "assistant", tool_calls },
        finish_reason: "tool_calls",
      },
    ],
  });
async function events(profile = chat, r = request) {
  const out: ModelEvent[] = [];
  for await (const event of createAdapter(profile).generate(
    r,
    AbortSignal.timeout(5000),
  ))
    out.push(event);
  return out;
}
function refused(out: ModelEvent[]) {
  assert.equal(out.at(-1)?.type, "error");
  assert.ok(!out.some((e) => e.type === "tool.complete"));
}
test("F092 malformed or ambiguous calls invalidate the entire turn", async (t) => {
  const cases = [
    batch(call("ok"), call("   ")),
    batch(call("ok"), call("x\ny")),
    batch(call("ok"), { ...call("other"), type: "alien" }),
    batch(
      { ...call("same", "{"), index: 0 },
      { ...call("same", "}"), index: 0 },
    ),
    batch(call("ok"), call("other", '{"n":1e9999}')),
    batch(call("ok"), call("other", '{"k":"a","\\u006b":"b"}')),
    batch(call("ok"), call("other", "[]")),
    batch(call("ok"), call("other", "{")),
  ];
  t.mock.method(globalThis, "fetch", async () => cases.shift());
  while (cases.length) refused(await events());
});
test("F092 reject distinct Responses calls that share an output item ID", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      status: "completed",
      output: ["a", "b"].map((call_id) => ({
        type: "function_call",
        id: "same",
        name: "read",
        arguments: "{}",
        call_id,
      })),
    }),
  );
  refused(await events({ ...chat, protocol: "responses" }));
});
test("F092 inconsistent Responses announcements and argument end markers cannot replace a call", async (t) => {
  const item = {
    id: "item",
    type: "function_call",
    name: "read",
    call_id: "first",
    arguments: "{}",
  };
  const added = { type: "response.output_item.added", output_index: 0, item };
  const done = {
    type: "response.function_call_arguments.done",
    output_index: 0,
    item_id: item.id,
    arguments: "{}",
  };
  const finish = {
    type: "response.completed",
    response: { status: "completed", output: [item] },
  };
  const frames = [
    [{ ...added, item: { ...item, call_id: "second" } }, done, finish],
    [added, { ...done, arguments: '{"x":"wrong"}' }, finish],
    [added, done, done, finish],
    [added, done, finish],
  ];
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        frames
          .shift()!
          .map((f) => "data: " + JSON.stringify(f) + "\n\n")
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const p: Profile = {
    ...chat,
    protocol: "responses",
    capabilities: { tools: "yes", streaming: "yes", streamingTools: "yes" },
  };
  for (let i = 0; i < 3; i++) refused(await events(p));
  assert.equal((await events(p)).at(-1)?.type, "completed");
});
test("F092 native results stay attached by local call ID when calls are reordered", async (t) => {
  t.mock.method(globalThis, "fetch", async () => batch(call("a"), call("b")));
  const out = await events();
  const calls = out
    .filter((e) => e.type === "tool.complete")
    .map((e) => e.call);
  assert.equal(calls.length, 2);
  const native = out.find((e) => e.type === "completed")!.native;
  const r: ModelRequest = {
    ...request,
    messages: [
      ...request.messages,
      { role: "assistant", content: "", calls: [calls[1], calls[0]], native },
      { role: "tool", callId: calls[0].id, content: "first" },
      { role: "tool", callId: calls[1].id, content: "second" },
    ],
  };
  const wire = JSON.parse(JSON.stringify(prepare(chat, r).body));
  assert.deepEqual(
    wire.messages.slice(-2).map((m: any) => [m.tool_call_id, m.content]),
    [
      ["a", "first"],
      ["b", "second"],
    ],
  );
  assert.throws(() =>
    prepare(chat, { ...r, messages: r.messages.slice(0, -1) }),
  );
  assert.throws(() =>
    prepare(chat, { ...r, messages: [...r.messages, r.messages.at(-1)!] }),
  );
  r.messages[1].calls = [calls[0], calls[0]];
  assert.throws(() =>
    prepare(chat, { ...r, messages: r.messages.slice(0, -1) }),
  );
});
test("F092 a catalog denial received after dispatch withholds single calls", async (t) => {
  const p = { ...chat, model: "revoked" };
  t.mock.method(globalThis, "fetch", async () => {
    cacheModels(p, [{ id: p.model, capabilities: { tools: "no" } }]);
    return batch(call("a"));
  });
  refused(await events(p));
});
test("F096 explicit unknowns withhold tools and streaming until a decision for this model", async (t) => {
  const p: Profile = {
    ...chat,
    model: "undecided",
    capabilities: {
      tools: "unknown",
      streaming: "unknown",
      streamingTools: "unknown",
      parallelTools: "unknown",
    },
  };
  const wire = () => JSON.parse(JSON.stringify(prepare(p, request).body));
  assert.equal(wire().tools, undefined);
  assert.equal(wire().stream, false);
  assert.throws(
    () => prepare(p, { ...request, toolChoice: "required" }),
    /tools/,
  );
  cacheModels(p, [
    { id: "other", capabilities: { tools: "yes", streaming: "yes" } },
  ]);
  assert.equal(wire().tools, undefined);
  cacheModels(p, [
    { id: p.model, capabilities: { tools: "yes", streaming: "yes" } },
  ]);
  assert.equal(wire().tools[0].function.name, "read");
  assert.equal(wire().stream, false);
  assert.equal(prepare(p, { messages: request.messages }).body.stream, true);
  t.mock.method(globalThis, "fetch", async () => batch(call("a"), call("b")));
  refused(await events(p));
  cacheModels(p, [
    {
      id: p.model,
      capabilities: {
        tools: "yes",
        streaming: "yes",
        streamingTools: "yes",
        parallelTools: "yes",
      },
    },
  ]);
  assert.equal(wire().stream, true);
  assert.equal((await events(p)).at(-1)?.type, "completed");
  assert.equal(capabilityReport(p).effective.tools, "yes");
});
test("F096 legacy v1 omissions are visible and do not override explicit unknowns", () => {
  const legacy = capabilityReport(presets.custom).policy;
  assert.deepEqual(legacy.legacyDefaults, [
    "tools",
    "streaming",
    "streamingTools",
    "parallelTools",
  ]);
  const p: Profile = {
    ...presets.custom,
    capabilities: { streaming: "unknown", tools: "unknown" },
  };
  const policy = capabilityReport(p).policy;
  assert.deepEqual(policy, {
    tools: false,
    streaming: false,
    streamingTools: false,
    parallelTools: false,
    legacyDefaults: [],
  });
});
test("F096 a non-streaming nonce probe grants only tools until expiration", async (t) => {
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const p: Profile = {
    ...chat,
    model: "probe-only",
    capabilities: {
      tools: "unknown",
      streaming: "unknown",
      streamingTools: "unknown",
      parallelTools: "unknown",
    },
  };
  let turns = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init: RequestInit) => {
      turns++;
      const body = JSON.parse(String(init.body));
      assert.equal(body.stream, false);
      assert.deepEqual(
        body.tools.map((t: any) => t.function.name),
        ["echo_nonce"],
      );
      const last = body.messages.at(-1);
      if (last.role === "tool")
        return Response.json({
          choices: [
            { message: { content: last.content }, finish_reason: "stop" },
          ],
        });
      const nonce = last.content.split("with nonce ")[1].split(" ")[0];
      return batch({
        id: "once",
        function: { name: "echo_nonce", arguments: JSON.stringify({ nonce }) },
      });
    },
  );
  const probe = await createAdapter(p).probe(
    p.model,
    AbortSignal.timeout(5000),
  );
  assert.equal(turns, 2);
  assert.equal(probe.tools, "yes");
  assert.equal(probe.streamingTools, "unknown");
  assert.equal(capabilityReport(p).policy.tools, true);
  assert.equal(capabilityReport(p).policy.streamingTools, false);
  const explicit: Profile = {
    ...p,
    capabilities: { streaming: "yes", streamingTools: "yes" },
  };
  assert.equal(capabilityReport(explicit).policy.streamingTools, true);
  time += 300000;
  assert.equal(capabilityReport(p).policy.tools, false);
  assert.equal(prepare(p, request).body.tools, undefined);
});
test("F096 malformed catalog flags cannot erase a cached tool denial", async (t) => {
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const p = { ...chat, model: "narrow", baseURL: "http://127.0.0.1:1022" };
  cacheModels(p, [{ id: p.model, capabilities: { tools: "no" } }]);
  time += 300000;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      data: [{ id: p.model, capabilities: { function_calling: "false" } }],
    }),
  );
  await assert.rejects(
    createAdapter(p).listModels(AbortSignal.timeout(5000)),
    /function_calling/,
  );
  assert.equal(capabilityReport(p).effective.tools, "no");
});
