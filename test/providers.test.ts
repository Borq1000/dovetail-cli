import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import {
  createAdapter,
  parseProfiles,
  presets,
  registerAdapter,
  cachedModels,
  type Profile,
  type ModelRequest,
  type ModelEvent,
} from "../src/providers/index.js";

async function local(
  t: TestContext,
  serve: (res: ServerResponse, body: any, path: string) => void,
) {
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const b of req) data += b;
    serve(res, data ? JSON.parse(data) : null, req.url!);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + (server.address() as { port: number }).port;
}
const req: ModelRequest = {
  messages: [{ role: "user", content: "hi" }],
  tools: [
    { name: "read", description: "read", parameters: { type: "object" } },
  ],
};
const sse = (...frames: any[]) =>
  frames.map((f) => "data: " + JSON.stringify(f) + "\r\n\r\n").join("") +
  "data: [DONE]\n\n";
const chunk = (delta: any, finish_reason: string | null = null) => ({
  choices: [{ delta, finish_reason }],
});
const tool = (index: number, args: string, id?: string) => ({
  index,
  id,
  function: { name: id ? "read" : undefined, arguments: args },
});
const read = async (
  p: Profile,
  r = req,
  signal = new AbortController().signal,
) => {
  const events: ModelEvent[] = [];
  for await (const e of createAdapter(p).generate(r, signal)) events.push(e);
  return events;
};
test("A05 A06 multiplexed Chat completions, UTF8, cumulative usage and continuation", async (t) => {
  let counter = 0;
  const baseURL = await local(t, (res, body) => {
    counter++;
    if (counter === 2) {
      assert.deepEqual(
        body.messages.slice(-2).map((m: any) => m.tool_call_id),
        ["a", "b"],
      );
      return res.end(sse(chunk({ content: "ok" }, "stop")));
    }
    const bytes = Buffer.from(
      sse(
        chunk({
          content: [{ type: "text", text: "Привет" }],
          tool_calls: [tool(1, '{"b":"', "b"), tool(0, '{"a":', "a")],
        }),
        { choices: [], usage: { prompt_tokens: 2, completion_tokens: 3 } },
        chunk({ tool_calls: [tool(0, "123}"), tool(1, 'ё"}')] }, "stop"),
        { choices: [], usage: { prompt_tokens: 2, completion_tokens: 10 } },
      ),
    );
    const split = bytes.indexOf("ё") + 1;
    res.write(bytes.subarray(0, split));
    setTimeout(() => res.end(bytes.subarray(split)), 10);
  });
  const p = { ...presets.hetzner, baseURL, apiKeyEnv: undefined };
  const events = await read(p);
  const calls = events
    .filter((e) => e.type === "tool.complete")
    .map((e) => e.call);
  assert.deepEqual(
    calls.map((c) => c.arguments),
    [{ a: 123 }, { b: "ё" }],
  );
  assert.equal(events.find((e) => e.type === "text.delta")?.text, "Привет");
  assert.deepEqual(
    events.filter((e) => e.type === "usage").map((e) => e.usage.output),
    [10],
  );
  const native = events.find((e) => e.type === "completed")?.native;
  const r: ModelRequest = {
    ...req,
    messages: [
      ...req.messages,
      { role: "assistant", content: "", calls, native },
      ...calls.map((c) => ({
        role: "tool" as const,
        callId: c.id,
        content: "yes",
      })),
    ],
  };
  assert.equal((await read(p, r)).at(-1)?.type, "completed");
  assert.equal((await read({ ...p, model: "other" }, r)).at(-1)?.type, "error");
  assert.equal(counter, 2);
});
test("A05 broken JSON, truncation or duplicate IDs never expose complete calls", async (t) => {
  const valid = chunk({ tool_calls: [tool(0, "{}", "x")] }, "stop");
  const samples = [
    sse(valid).split("[DONE]")[0],
    sse(valid).replace("[DONE]", "null"),
    sse(chunk({ tool_calls: [tool(0, "{}", "x"), tool(1, "{", "y")] }, "stop")),
    sse(
      chunk({ tool_calls: [tool(0, "{}", "x"), tool(1, "{}", "x")] }, "stop"),
    ),
  ];
  const baseURL = await local(t, (res) => res.end(samples.shift()));
  while (samples.length) {
    const events = await read({ ...presets.custom, baseURL });
    assert.equal(events.at(-1)?.type, "error");
    assert(!events.some((e) => e.type === "tool.complete"));
  }
});
test("A07 Mistral text-only and model catalogue cache", async (t) => {
  let n = 0;
  const baseURL = await local(t, (res, body, path) => {
    if (path === "/models") {
      n++;
      return res.end(
        JSON.stringify({
          data: [{ id: "m", capabilities: { function_calling: false } }],
        }),
      );
    }
    assert(!body.tools);
    res.end(
      sse(
        chunk({ content: [{ type: "text", text: "~~~run /exit~~~" }] }, "stop"),
      ),
    );
  });
  const p: Profile = {
    ...presets.mistral,
    apiKeyEnv: undefined,
    baseURL,
    capabilities: { tools: "no" },
  };
  const a = createAdapter(p);
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await a.listModels(AbortSignal.timeout(2000)))[0].capabilities?.tools,
      "no",
    );
  assert.equal(n, 1);
  assert(cachedModels(p)?.time);
  assert.deepEqual(await read(p), [
    { type: "text.delta", text: "~~~run /exit~~~" },
    { type: "completed" },
  ]);
});
test("A08 HTTP errors, retries, timeout, cancellation, redirect isolation and effort", async (t) => {
  let code = 0,
    count = 0,
    leaks = 0;
  const dest = await local(t, (res) => {
    leaks++;
    res.end();
  });
  const baseURL = await local(t, (res) => {
    count++;
    if (code)
      res
        .writeHead(code, { location: dest, "retry-after": "0" })
        .end("PRIVATE");
  });
  process.env.DOVETAIL_PROVIDER_TEST_KEY = "PRIVATE";
  t.after(() => {
    delete process.env.DOVETAIL_PROVIDER_TEST_KEY;
  });
  const p = {
    ...presets.hetzner,
    apiKeyEnv: "DOVETAIL_PROVIDER_TEST_KEY",
    baseURL,
  };
  assert.throws(() => createAdapter({ ...p, effort: "bad" }), /effort/);
  for (code of [401, 403, 429, 500, 503, 307, 0]) {
    count = 0;
    const e = (await read({ ...p, timeoutMs: code ? 2000 : 100 })).at(-1);
    assert(e?.type === "error");
    assert(!e.message.includes("PRIVATE"));
    assert.equal(count, code === 429 ? 2 : 1);
  }
  assert.equal(leaks, 0);
  assert.equal(
    (await read(p, req, AbortSignal.abort())).at(-1)?.type,
    "cancelled",
  );
});
test("Responses encrypted native array, call_id and nonce challenge", async (t) => {
  const opaque = { type: "reasoning", encrypted_content: "opaque" };
  const baseURL = await local(t, (res, b, path) => {
    assert.equal(path, "/responses");
    assert.equal(b.store, false);
    const output =
      b.input.length === 1
        ? [
            opaque,
            {
              type: "function_call",
              name: "echo_nonce",
              call_id: "abc",
              arguments: JSON.stringify({
                nonce: b.input[0].content.split("with nonce ")[1].split(" ")[0],
              }),
            },
          ]
        : [{ type: "message", content: [{ text: b.input.at(-1).output }] }];
    if (b.input.length > 1) {
      assert.deepEqual(b.input[1], opaque);
      assert.equal(b.input.at(-1).type, "function_call_output");
      assert.equal(b.input.at(-1).call_id, "abc");
    }
    res.end(
      sse({
        type: "response.completed",
        response: {
          status: "completed",
          output,
          usage: { input_tokens: 1, output_tokens: 2 },
        },
      }),
    );
  });
  const a = createAdapter({ ...presets.openai, baseURL, apiKeyEnv: undefined });
  const result = await a.probe("test", AbortSignal.timeout(3000));
  assert.equal(result.tools, "yes");
  assert(!JSON.stringify(result).includes("opaque"));
});
test("A25 config migration, unknown fields, custom API and new adapter", async (t) => {
  const baseURL = await local(t, (res, b) => {
    assert.equal(b.stream, false);
    res.end(JSON.stringify(chunk({ content: "ok" }, "stop")));
  });
  const p = { ...presets.zai, baseURL, apiKeyEnv: undefined };
  const data = { default: "p", profiles: { p } };
  assert.throws(
    () => parseProfiles({ ...data, profiles: { p: { ...p, apiKey: "x" } } }),
    /profiles\/p.*apiKey/,
  );
  const profile = parseProfiles(data).profiles.p;
  assert.equal((await read(profile)).at(-1)?.type, "completed");
  registerAdapter("plain-test", (profile) => ({
    ...createAdapter({ ...profile, protocol: "chat-completions" }),
    async *generate(r) {
      yield { type: "text.delta", text: r.messages[0].content.toUpperCase() };
      yield { type: "completed" };
    },
  }));
  assert.deepEqual((await read({ ...profile, protocol: "plain-test" }))[0], {
    type: "text.delta",
    text: "HI",
  });
});
test("Custom Chat tool choice only when tools are offered", async (t) => {
  const choices: unknown[] = [];
  const baseURL = await local(t, (res, b) => {
    choices.push(b.tool_choice);
    res.end(sse(chunk({ content: "testing" }, "stop")));
  });
  const p = { ...presets.custom, baseURL };
  await read(p, req);
  await read(p, { ...req, toolChoice: "required" });
  const textOnly: Profile = { ...p, capabilities: { tools: "no" } };
  await read(textOnly, req);
  assert.deepEqual(choices, [undefined, "required", undefined]);
  const refused = await read(textOnly, { ...req, toolChoice: "required" });
  assert.equal(refused.at(-1)?.type, "error");
  assert.equal(choices.length, 3);
});
test("Ollama native NDJSON objects and loaded context length", async (t) => {
  const baseURL = await local(t, (res, b, path) => {
    if (path !== "/api/chat")
      return res.end(
        JSON.stringify({ models: [{ name: "model", context_length: 8192 }] }),
      );
    assert.equal(b.options.num_predict, 2048);
    res.end(
      JSON.stringify({
        message: {
          tool_calls: [
            { function: { name: "read", arguments: { path: "ok" } } },
          ],
        },
      }) +
        "\n" +
        JSON.stringify({ done: true, prompt_eval_count: 12, eval_count: 5 }),
    );
  });
  const p = { ...presets.ollama, baseURL };
  assert.equal(
    (await createAdapter(p).listModels(AbortSignal.timeout(2000)))[0]
      .capabilities?.contextTokens,
    8192,
  );
  assert.deepEqual(
    (await read(p)).find((e) => e.type === "tool.complete")?.call.arguments,
    { path: "ok" },
  );
});
test(
  "A26 actual local Ollama nonce, requires externally blocked networking and cloud disabled",
  {
    skip:
      process.env.DOVETAIL_OFFLINE_MODEL && process.env.OLLAMA_NO_CLOUD === "1"
        ? false
        : "No confirmed isolated local Ollama",
  },
  async () => {
    const p = { ...presets.ollama, model: process.env.DOVETAIL_OFFLINE_MODEL! };
    const a = createAdapter(p);
    assert(
      (await a.listModels(AbortSignal.timeout(5000))).some(
        (m) => m.id === p.model,
      ),
    );
    assert.equal(
      (await a.probe(p.model, AbortSignal.timeout(120000))).tools,
      "yes",
    );
  },
);

test("Responses enforces closed empty argument sets without requiring optional fields", async () => {
  const { prepare } = await import("../src/providers/protocol.js");
  const { fileTools } = await import("../src/tools/schema.js");
  for (const provider of ["openai", "custom"]) {
    const { body } = prepare(
      { ...presets.openai, provider },
      { ...req, tools: fileTools, toolChoice: "required" },
    );
    const wire = JSON.parse(JSON.stringify(body));
    assert.equal(
      wire.tool_choice,
      provider === "openai" ? "required" : undefined,
    );
    assert.deepEqual(
      wire.tools
        .filter((t: { strict: boolean }) => t.strict)
        .map((t: { name: string }) => t.name),
      provider === "openai" ? ["git_status", "git_log"] : [],
    );
  }
});
