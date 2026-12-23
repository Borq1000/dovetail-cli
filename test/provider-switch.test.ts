import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createAdapter,
  capabilityReport,
  presets,
  cachedModels,
  type ModelRequest,
  type Profile,
  type ModelEvent,
} from "../src/providers/index.js";
import { cacheModels } from "../src/providers/capabilities.js";
import { ensureFits, windowOf, outputOf } from "../src/runner.js";

const signal = () => AbortSignal.timeout(10000);
const sample: ModelRequest = {
  messages: [{ role: "user", content: "hello" }],
  tools: [
    { name: "echo", description: "Echo", parameters: { type: "object" } },
  ],
};
const completion = (content: string) => ({
  choices: [{ message: { content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 120, completion_tokens: 10 },
});
async function send(p: Profile, r = sample) {
  const events: ModelEvent[] = [];
  for await (const event of createAdapter(p).generate(r, signal()))
    events.push(event);
  return events.at(-1)!;
}

test("F084 catalogue and successful nonce probe expire independently, negative observations survive switch and failed refresh", async (t) => {
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const posts: any[] = [];
  let lists = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/models") {
      lists++;
      if (lists === 2)
        return res.end(
          JSON.stringify({
            data: [{ id: "a", capabilities: { parameters: [false] } }],
          }),
        );
      return res.end(
        JSON.stringify({
          data: [
            {
              id: "a",
              max_context_length: lists === 1 ? 2048 : 4096,
              capabilities: {
                function_calling: lists !== 1,
                reasoning_effort: ["low"],
                vision: true,
                temperature: false,
                parameters: ["top_p"],
              },
            },
            {
              id: "b",
              max_context_length: 90000,
              max_output_tokens: 8192,
              capabilities: {
                function_calling: true,
                temperature: true,
                parameters: ["seed", "top_p"],
              },
            },
          ],
        }),
      );
    }
    let bytes = "";
    for await (const part of req) bytes += part;
    const body = JSON.parse(bytes);
    posts.push(body);
    const last = body.messages.at(-1);
    if (last.content.startsWith("Call echo_nonce")) {
      const nonce = last.content.split("nonce ").at(-1).split(" ")[0];
      return res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    type: "function",
                    id: "n",
                    function: {
                      name: "echo_nonce",
                      arguments: JSON.stringify({ nonce }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    }
    res.end(
      JSON.stringify(completion(last.role === "tool" ? last.content : "ok")),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const a: Profile = {
    ...presets.custom,
    model: "a",
    baseURL: "http://127.0.0.1:" + addr.port,
    capabilities: {
      tools: "yes",
      temperature: "yes",
      contextTokens: 65536,
      effort: ["low", "high"],
      parameters: ["top_p", "seed"],
    },
  };
  const b: Profile = { ...a, model: "b", capabilities: {} };
  const adapter = createAdapter(a);
  const probe = await adapter.probe("a", signal());
  assert.equal(probe.tools, "yes");
  assert.equal(posts.length, 2);
  assert.equal(capabilityReport(b).effective.tools, "unknown");
  time += 60000;
  await adapter.listModels(signal());
  const report = capabilityReport(a);
  assert.deepEqual(report.sources.tools, ["profile", "catalog", "probe"]);
  assert.deepEqual(report.restrictedBy.tools, ["catalog"]);
  assert.deepEqual(report.restrictedBy.contextTokens, ["catalog"]);
  assert.deepEqual(report.restrictedBy.parameters, ["catalog"]);
  assert.deepEqual(report.restrictedBy.effort, ["catalog"]);
  assert.equal(report.effective.tools, "no");
  assert.equal(report.effective.streamingTools, "no");
  assert.equal(windowOf(a), 2048);
  assert.equal(windowOf(b), 90000);
  assert.equal(outputOf(b), 8192);
  assert.equal(capabilityReport(b).effective.tools, "yes");
  assert.equal(capabilityReport(a).effective.images, "yes");
  await assert.rejects(adapter.probe("a", signal()), /tools/);
  time += 240000;
  assert.ok(cachedModels(b));
  assert.deepEqual(capabilityReport(a).sources.tools, ["profile", "catalog"]);
  time += 60000;
  assert.equal(cachedModels(a), undefined);
  assert.equal(windowOf(b), 32768);
  assert.equal(outputOf(b), 4096);
  assert.deepEqual(capabilityReport(b).sources.maxOutputTokens, ["fallback"]);
  assert.equal(capabilityReport(b).effective.tools, "unknown");
  assert.equal(capabilityReport(a).effective.images, "unknown");
  await assert.rejects(createAdapter(b).listModels(signal()), /parameters/);
  assert.equal(windowOf(a), 2048);
  assert.equal(capabilityReport(a).effective.tools, "no");
  for (const [name, value] of [
    ["temperature", 0.5],
    ["seed", 3],
  ] as const) {
    const event = await send({ ...a, params: { [name]: value } });
    assert.ok(event.type === "error");
    assert.match(event.message, new RegExp(name));
  }
  assert.equal((await send({ ...a, effort: "high" })).type, "error");
  assert.equal(posts.length, 2);
  assert.equal(
    (await send({ ...a, params: { top_p: 0.4 } })).type,
    "completed",
  );
  assert.equal(posts[2].top_p, 0.4);
  assert.ok(!("tools" in posts[2]));
  await createAdapter(b).listModels(signal());
  assert.equal(windowOf(a), 4096);
  assert.equal((await send(a)).type, "completed");
  assert.equal(posts[3].tools[0].function.name, "echo");
  const params = { temperature: 1.5, seed: -9, top_p: 1 };
  assert.equal((await send({ ...a, model: "b", params })).type, "completed");
  assert.equal(posts[4].model, "b");
  for (const [name, value] of Object.entries(params))
    assert.equal(posts[4][name], value);
  assert.equal(lists, 3);
});

test("F088 exact UTF-8 envelope, history, schema and output boundary under a 2048 limit", async (t) => {
  const p: Profile = {
    ...presets.custom,
    model: "bounded",
    baseURL: "http://localhost:19191",
    capabilities: {
      contextTokens: 65536,
      tools: "yes",
      structuredOutput: "yes",
    },
  };
  cacheModels(p, [{ id: p.model, capabilities: { contextTokens: 2048 } }]);
  const adapter = createAdapter(p);
  const r: ModelRequest = {
    ...sample,
    maxOutputTokens: outputOf(p),
    messages: [
      { role: "user", content: "история 🪶" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "" },
    ],
    outputSchema: { type: "object", properties: { x: { type: "string" } } },
  };
  const body: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init: RequestInit) => {
      body.push(String(init.body));
      return Response.json(completion("ok"));
    },
  );
  const last = r.messages.at(-1)!;
  last.content = "x".repeat(
    windowOf(p) - outputOf(p) - ensureFits(p, r, adapter),
  );
  assert.equal(ensureFits(p, r, adapter) + outputOf(p), 2048);
  assert.throws(
    () => ensureFits(p, { ...r, maxOutputTokens: 513 }, adapter),
    /Context too large/,
  );
  last.content += "x";
  assert.equal(
    ensureFits(p, { ...r, maxOutputTokens: 511 }, adapter) + 511,
    2048,
  );
  assert.throws(() => ensureFits(p, r, adapter), /Context too large/);
  // Low-level transport carries a 64-byte envelope. The runner adds a
  // separate 512-byte safety margin before reservation.
  last.content += "x".repeat(511);
  assert.equal(adapter.estimate(r).input + outputOf(p), 2048);
  assert.equal((await send(p, r)).type, "completed");
  const first = JSON.parse(body[0]);
  assert.equal(Buffer.byteLength(body[0]) + 64 + first.max_tokens, 2048);
  assert.deepEqual(first.messages, r.messages);
  assert.deepEqual(first.response_format.json_schema.schema, r.outputSchema);
  assert.equal(first.tools[0].function.name, "echo");
  last.content += "x";
  const event = await send(p, r);
  assert.ok(event.type === "error");
  assert.match(event.message, /context window/);
  assert.equal(body.length, 1);
});

test("F089 F096 protocol restrictions and invalid settings agree with displayed controls and stop before HTTP", async (t) => {
  const p: Profile = {
    ...presets.custom,
    capabilities: {
      temperature: "yes",
      parameters: ["seed", "top_p"],
      thinking: "yes",
      effort: ["low"],
    },
  };
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json(completion("ok")),
  );
  for (const [field, value] of [
    ["seed", 1.5],
    ["seed", Number.MAX_SAFE_INTEGER + 1],
    ["temperature", -0.1],
    ["top_p", 1.01],
  ] as const)
    assert.throws(
      () => createAdapter({ ...p, params: { [field]: value } }),
      new RegExp(field),
    );
  const responses = { ...p, protocol: "responses" };
  assert.deepEqual(capabilityReport(responses).effective.parameters, ["top_p"]);
  assert.throws(
    () => createAdapter({ ...responses, params: { seed: 15 } }),
    /seed/,
  );
  const zai = { ...p, provider: "zai" };
  assert.deepEqual(capabilityReport(zai).effective.effort, []);
  assert.throws(() => createAdapter({ ...zai, effort: "low" }), /effort/);
  const ollama = { ...p, protocol: "ollama", thinking: false };
  assert.deepEqual(capabilityReport(ollama).effective.effort, []);
  assert.throws(() => createAdapter({ ...ollama, effort: "low" }), /thinking/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("F096 429 cannot replay a body after a concurrent capability downgrade", async (t) => {
  const p: Profile = {
    ...presets.custom,
    model: "limited",
    baseURL: "http://localhost:19192",
    capabilities: { tools: "yes" },
  };
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    cacheModels(p, [{ id: p.model, capabilities: { tools: "no" } }]);
    return new Response(null, { status: 429, headers: { "retry-after": "0" } });
  });
  const event = await send(p);
  assert.ok(event.type === "error" && event.rejected);
  assert.match(event.message, /capabilities changed/);
  assert.equal(fetch.mock.callCount(), 1);
});
