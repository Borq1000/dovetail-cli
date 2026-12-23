import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { runAgent } from "../src/core/index.js";
import {
  capabilityReport,
  createAdapter,
  type ModelEvent,
  type ModelRequest,
  type Profile,
} from "../src/providers/index.js";
import { invalidateCatalog } from "../src/providers/capabilities.js";
import { registeredModels } from "../src/providers/catalog.js";
import { frames } from "../src/providers/transport.js";

const request: ModelRequest = {
  messages: [{ role: "user", content: "inspect" }],
  tools: [
    { name: "read", description: "Read", parameters: { type: "object" } },
  ],
};
const signal = () => AbortSignal.timeout(5000);
const sse = (...items: unknown[]) =>
  items.map((item) => "data: " + JSON.stringify(item) + "\r\n\r\n").join("");
const ndjson = (...items: unknown[]) =>
  items.map((item) => JSON.stringify(item)).join("\n");
const args = { path: "путь/🪶" };
const content = "готово 🪶";
const msg = {
  id: "m",
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: content }],
};
const call = {
  type: "function_call",
  id: "f",
  call_id: "native",
  name: "read",
  arguments: JSON.stringify(args),
};
const completed = {
  status: "completed",
  output: [msg, call],
  usage: { input_tokens: 17, output_tokens: 8 },
};
const complete = { type: "response.completed", response: completed };
const textDelta = {
  type: "response.output_text.delta",
  item_id: msg.id,
  output_index: 0,
  content_index: 0,
  delta: content,
};
const textDone = {
  type: "response.output_text.done",
  item_id: msg.id,
  output_index: 0,
  content_index: 0,
  text: content,
};
const partDone = {
  type: "response.content_part.done",
  item_id: msg.id,
  output_index: 0,
  content_index: 0,
  part: msg.content[0],
};
const ollama = {
  message: {
    content,
    tool_calls: [{ function: { name: "read", arguments: args } }],
  },
};
const end = { done: true, prompt_eval_count: 17, eval_count: 8 };
const tool = {
  type: "function",
  id: call.call_id,
  function: { name: "read", arguments: call.arguments },
};
const chat = {
  choices: [
    { message: { content, tool_calls: [tool] }, finish_reason: "tool_calls" },
  ],
  usage: { prompt_tokens: 17, completion_tokens: 8 },
};

async function fixture(t: TestContext) {
  const posts: { path: string; body: any }[] = [];
  let value = "",
    mime = "";
  const server = createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    if (req.method === "POST")
      posts.push({ path: req.url!, body: JSON.parse(raw) });
    res.setHeader("content-type", mime);
    const bytes = Buffer.from(value);
    const split = bytes.indexOf("🪶") + 1;
    if (split) {
      res.write(bytes.subarray(0, split));
      setImmediate(() => res.end(bytes.subarray(split)));
    } else res.end(bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const profile = (
    protocol: string,
    streaming: "yes" | "no" = "yes",
  ): Profile => ({
    provider: protocol === "ollama" ? "ollama" : "custom",
    model: "local",
    protocol,
    baseURL: "http://127.0.0.1:" + addr.port,
    capabilities: {
      tools: "yes",
      streaming,
      streamingTools: "yes",
      parallelTools: "no",
    },
  });
  return {
    profile,
    posts,
    reply(body: unknown, type = "application/json") {
      value = typeof body === "string" ? body : JSON.stringify(body);
      mime = type;
    },
  };
}
async function receive(p: Profile, r = request) {
  const events: ModelEvent[] = [];
  for await (const e of createAdapter(p).generate(r, signal())) events.push(e);
  return events;
}

test("F090 every UTF-8 byte and line separator can straddle a transport boundary", async () => {
  for (const [mode, raw] of [
    ["sse", ': ping\rdata: {\r\ndata: "text":"🪶"}\r\rdata: [DONE]\n\n'],
    ["ndjson", "\r\n" + ndjson({ text: "🪶" }, { done: true })],
  ] as const) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of Buffer.from(raw))
          controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const seen = [];
    for await (const frame of frames(new Response(stream), mode))
      seen.push(frame);
    assert.deepEqual(seen, [
      { text: "🪶" },
      mode === "sse" ? null : { done: true },
    ]);
  }
});

test("F090 JSON and streams agree on text, complete calls and usage for three protocols", async (t) => {
  const { profile, posts, reply } = await fixture(t);
  for (const [protocol, json, streamed] of [
    [
      "responses",
      completed,
      sse(
        textDelta,
        textDone,
        partDone,
        { type: "response.output_item.done", item: msg, output_index: 0 },
        {
          type: "response.output_item.added",
          item: { ...call, arguments: "" },
          output_index: 1,
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: call.id,
          output_index: 1,
          delta: call.arguments,
        },
        { type: "response.output_item.done", item: call, output_index: 1 },
        complete,
      ),
    ],
    [
      "chat-completions",
      chat,
      sse(
        {
          choices: [
            {
              delta: { content, tool_calls: [{ ...tool, index: 0 }] },
              finish_reason: "tool_calls",
            },
          ],
        },
        { choices: [], usage: chat.usage },
      ) + "data: [DONE]\n\n",
    ],
    ["ollama", { ...ollama, ...end }, ndjson({ ...ollama, done: false }, end)],
  ] as const) {
    for (const stream of [false, true]) {
      if (stream)
        reply(
          streamed,
          protocol === "ollama" ? "application/x-ndjson" : "text/event-stream",
        );
      else reply(json);
      const events = await receive(profile(protocol, stream ? "yes" : "no"));
      assert.equal(posts.at(-1)?.body.stream, stream);
      assert.equal(events.at(-1)?.type, "completed");
      assert.equal(
        events
          .filter((e) => e.type === "text.delta")
          .map((e) => e.text)
          .join(""),
        content,
      );
      assert.deepEqual(
        events
          .filter((e) => e.type === "tool.complete")
          .map((e) => [e.call.name, e.call.arguments]),
        [["read", args]],
      );
      assert.deepEqual(
        events.filter((e) => e.type === "usage").map((e) => e.usage),
        [{ input: 17, output: 8 }],
      );
    }
  }
  reply(chat, "Application/JSON ; charset=UTF-8");
  assert.equal(
    (await receive(profile("chat-completions"))).at(-1)?.type,
    "completed",
  );
});

test("F090 contradictions and missing terminal records cannot release calls or final receipts", async (t) => {
  const { profile, reply } = await fixture(t);
  for (const [protocol, raw] of [
    ["responses", sse({ ...textDelta, delta: "different" }, complete)],
    [
      "responses",
      sse({
        ...complete,
        response: { ...completed, error: { code: "failed" } },
      }),
    ],
    ["responses", sse({ ...textDelta, item_id: "other" }, complete)],
    ["responses", sse({ ...textDelta, output_index: 1 }, complete)],
    ["responses", sse({ ...textDelta, content_index: 1 }, complete)],
    ["responses", sse(textDelta, { ...textDone, text: "different" }, complete)],
    ["responses", sse(textDelta, textDone, textDone, complete)],
    [
      "responses",
      sse(
        textDelta,
        textDone,
        { ...partDone, part: { type: "output_text", text: "different" } },
        complete,
      ),
    ],
    ["responses", sse(textDelta, textDone, partDone, partDone, complete)],
    [
      "responses",
      sse(
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { ...call, arguments: "{}" },
        },
        complete,
      ),
    ],
    ["responses", sse(textDone, textDelta, complete)],
    [
      "responses",
      sse(
        textDelta,
        {
          type: "response.output_item.done",
          item: { ...msg, content: [] },
          output_index: 0,
        },
        complete,
      ),
    ],
    [
      "responses",
      sse(
        {
          type: "response.output_item.added",
          item: { ...msg, content: [] },
          output_index: 1,
        },
        complete,
      ),
    ],
    [
      "responses",
      sse(
        {
          type: "response.output_item.done",
          output_index: 1,
          item: { ...call, arguments: "{}" },
        },
        complete,
      ),
    ],
    [
      "responses",
      sse({
        ...complete,
        response: {
          ...completed,
          output: [{ ...msg, status: "incomplete" }, call],
        },
      }),
    ],
    [
      "responses",
      sse(textDelta, {
        type: "response.output_item.done",
        output_index: 1,
        item: call,
      }),
    ],
    ["ollama", ndjson(ollama, { ...end, done: "false" })],
    ["ollama", ndjson(ollama, { ...end, done_reason: false })],
    [
      "ollama",
      ndjson(ollama, { ...end, done: false, finish_reason: "stop" }, null),
    ],
    ["ollama", ndjson(ollama, { done: false })],
    ["chat-completions", sse(chat)],
    [
      "chat-completions",
      sse({
        choices: [
          {
            message: {
              content: [{ type: "text", text: ["wrong"] }],
              tool_calls: [tool],
            },
            finish_reason: "stop",
          },
        ],
      }) + "data: [DONE]\n\n",
    ],
  ]) {
    reply(
      raw,
      protocol === "ollama" ? "application/x-ndjson" : "text/event-stream",
    );
    const events = await receive(profile(protocol));
    assert.equal(events.at(-1)?.type, "error", raw);
    assert(
      !events.some((e) => e.type === "tool.complete" || e.type === "usage"),
    );
  }
});

test("F091 closed schemas gate HTTP and final answers through the agent on each protocol", async (t) => {
  const { profile, posts, reply } = await fixture(t);
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
  };
  for (const protocol of ["chat-completions", "responses", "ollama"]) {
    const p = profile(protocol, "no");
    const visible: unknown[] = [];
    const send = () =>
      runAgent({
        mode: "ask",
        task: "inspect",
        tools: [],
        signal: signal(),
        outputSchema: schema,
        adapter: createAdapter(p),
        emit(type, payload) {
          if (type === "text.delta" || type === "message.assistant")
            visible.push(payload.content ?? payload.text);
        },
        async execute() {
          throw Error("unexpected tool");
        },
      });
    const initial = posts.length;
    for (const flag of ["unknown", "no"] as const) {
      p.capabilities!.structuredOutput = flag;
      assert.notEqual((await send()).code, 0);
      assert.equal(posts.length, initial);
    }
    p.capabilities!.structuredOutput = "yes";
    for (const text of [
      '{"ok":true}',
      '{"ok":0}',
      '{"ok":true,"extra":1}',
      '{"ok":false,"\\u006fk":true}',
    ]) {
      const message = { role: "assistant", content: text };
      reply(
        protocol === "responses"
          ? {
              status: "completed",
              output: [{ ...msg, content: [{ type: "output_text", text }] }],
            }
          : protocol === "ollama"
            ? { message, done: true }
            : { choices: [{ message, finish_reason: "stop" }] },
      );
      const result = await send();
      assert.equal(result.code, text === '{"ok":true}' ? 0 : 5, text);
      const { body } = posts.at(-1)!;
      assert.equal("include" in body, false);
      const format =
        protocol === "responses"
          ? body.text.format
          : protocol === "ollama"
            ? body.format
            : body.response_format.json_schema;
      assert.deepEqual(protocol === "ollama" ? format : format.schema, schema);
      if (protocol !== "ollama") assert.equal(format.strict, true);
    }
    assert.equal(posts.length, initial + 4);
    if (protocol !== "ollama") {
      const text = '{"ok":true}';
      reply(
        protocol === "responses"
          ? {
              status: "completed",
              output: [
                { ...msg, content: [{ type: "refusal", refusal: text }] },
              ],
            }
          : {
              choices: [
                {
                  message: { content: text, refusal: "declined" },
                  finish_reason: "stop",
                },
              ],
            },
      );
      assert.equal((await send()).code, 5);
    }
    assert.deepEqual(visible, ['{"ok":true}']);
  }
});

test("F096 Responses requests encrypted continuation data only if it can replay tool results", async (t) => {
  const { profile, posts, reply } = await fixture(t);
  const p = profile("responses", "no");
  reply(completed);
  assert.equal((await receive(p)).at(-1)?.type, "completed");
  assert.deepEqual(posts[0].body.include, ["reasoning.encrypted_content"]);
  reply({ ...completed, output: [msg] });
  p.capabilities!.tools = "no";
  assert.equal((await receive(p)).at(-1)?.type, "completed");
  for (const field of ["include", "tools", "parallel_tool_calls", "reasoning"])
    assert(!Object.hasOwn(posts[1].body, field), field);
  assert.equal(posts[1].body.store, false);
});

test("F096 stop is limited by the profile, protocol and exact catalog row before dispatch", async (t) => {
  const { profile, posts, reply } = await fixture(t);
  const p = profile("chat-completions", "no");
  p.params = { stop: ["<end>"] };
  p.capabilities!.parameters = ["stop"];
  const adapter = createAdapter(p);
  reply({
    data: [
      { id: p.model, capabilities: { parameters: [] } },
      { id: "other", capabilities: { parameters: ["stop"] } },
    ],
  });
  const models = await adapter.listModels(signal());
  const allowed = { ...p, model: "other" };
  const menu = registeredModels({ blocked: p, allowed }, p, models);
  assert.match(menu[0].blocked ?? "", /stop/);
  assert.deepEqual(menu[0].effective.parameters, []);
  assert.equal(menu[1].blocked, undefined);
  assert.deepEqual(menu[1].effective.parameters, ["stop"]);
  assert.deepEqual(capabilityReport(p).effective.parameters, []);
  assert.deepEqual(capabilityReport(p).restrictedBy.parameters, ["catalog"]);
  assert.throws(() => adapter.estimate(request), /stop/);
  assert.equal((await receive(p)).at(-1)?.type, "error");
  assert.throws(
    () => createAdapter({ ...p, capabilities: { parameters: [] } }),
    /stop/,
  );
  assert.throws(
    () => createAdapter({ ...p, protocol: "responses" }).estimate(request),
    /stop/,
  );
  const legacy = { ...p, capabilities: { streaming: "no" as const } };
  assert.throws(() => createAdapter(legacy).estimate(request), /stop/);
  assert.deepEqual(capabilityReport(legacy).sources.parameters, [
    "params.stop",
    "catalog",
  ]);
  const ollamaProfile = { ...legacy, protocol: "ollama", provider: "ollama" };
  assert.deepEqual(capabilityReport(ollamaProfile).effective.parameters, [
    "stop",
  ]);
  assert.equal(posts.length, 0);
  assert.deepEqual(capabilityReport(allowed).effective.parameters, ["stop"]);
  reply(chat);
  assert.equal((await receive(allowed)).at(-1)?.type, "completed");
  assert.deepEqual(posts[0].body.stop, ["<end>"]);
  reply({ ...ollama, ...end });
  assert.equal((await receive(ollamaProfile)).at(-1)?.type, "completed");
  assert.deepEqual(posts[1].body.options.stop, ["<end>"]);
  for (const malformed of [null, [], "bad", { reasoning_effort: "false" }]) {
    invalidateCatalog(p);
    reply({ data: [{ id: p.model, capabilities: malformed }] });
    await assert.rejects(adapter.listModels(signal()), /capabilit|effort/);
    assert.throws(() => adapter.estimate(request), /stop/);
  }
  assert.equal(posts.length, 2);
});
