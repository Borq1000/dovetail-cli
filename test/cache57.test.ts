import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  createAdapter,
  type ModelRequest,
  type Profile,
  type Usage,
} from "../src/providers/index.js";
import {
  beforeDispatch,
  prepare,
  requestContract,
} from "../src/providers/protocol.js";
import { Store } from "../src/store/index.js";
const model = "exact-fixture";
const prefix = "A stable reference. ".repeat(310);
function profile(baseURL: string): Profile {
  return {
    provider: "custom",
    protocol: "responses",
    model,
    baseURL,
    capabilities: {
      promptCaching: "yes",
      streaming: "no",
      tools: "no",
      contextTokens: 65536,
    },
    promptCache: { model, format: "responses-explicit", mode: "system" },
  };
}
function question(content: string): ModelRequest {
  return {
    messages: [
      { role: "system", content: prefix },
      { role: "user", content },
    ],
  };
}
async function request(p: Profile, r: ModelRequest) {
  let usage: Usage | undefined;
  for await (const e of createAdapter(p).generate(
    r,
    AbortSignal.timeout(10000),
  )) {
    if (e.type === "usage") usage = e.usage;
    if (e.type === "error") throw Error(JSON.stringify(e));
  }
  assert.ok(usage);
  return usage;
}

test("F095 two common prefixes, disabled writes and missing counters settle from actual HTTP receipts", async (t) => {
  const packets: any[] = [];
  const stored = new Set<string>();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const packet = JSON.parse(body);
    packets.push(packet);
    const first = packet.input[0];
    const part = first.content[0];
    const key =
      part?.prompt_cache_breakpoint?.mode === "explicit"
        ? JSON.stringify(first)
        : undefined;
    const hit = key && stored.has(key);
    const details = key
      ? { cached_tokens: hit ? 1024 : 0, cache_write_tokens: hit ? 0 : 1024 }
      : { cached_tokens: 0, cache_write_tokens: 0 };
    if (key) stored.add(key);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        status: "completed",
        output: [
          {
            id: "answer",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "answer" }],
          },
        ],
        usage: {
          input_tokens: 1100,
          output_tokens: 10,
          ...(packets.length === 4 ? {} : { input_tokens_details: details }),
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const p = profile("http://127.0.0.1:" + addr.port);
  const db = new Store(process.cwd(), ":memory:");
  t.after(() => db.close());
  const id = db.create("local").id;
  const tariff = {
    currency: "USD",
    input: 2,
    output: 4,
    cacheWrite: 3,
    cached: 0.5,
  };
  for (const [i, cost] of [3264, 704, 2240, 3340].entries()) {
    if (i === 2) p.promptCache!.mode = "off";
    if (i === 3) delete p.promptCache;
    const hold = db.reserve(
      id,
      "fixture",
      { input: 10000, output: 1000 },
      tariff,
    );
    const usage = await request(p, question("question " + i));
    assert.equal(db.settle(hold, usage), cost);
  }
  assert.equal(packets.length, 4);
  const [write, read, off, legacy] = packets;
  assert.deepEqual(write.input[0], read.input[0]);
  assert.deepEqual(write.input[0], {
    role: "developer",
    content: [
      {
        type: "input_text",
        text: prefix,
        prompt_cache_breakpoint: { mode: "explicit" },
      },
    ],
  });
  for (const [i, packet] of packets.entries()) {
    if (i !== 3)
      assert.deepEqual(packet.prompt_cache_options, { mode: "explicit" });
    assert.deepEqual(packet.input[1], {
      role: "user",
      content: "question " + i,
    });
    assert.equal(packet.store, false);
  }
  assert.ok(!JSON.stringify(off).includes("prompt_cache_breakpoint"));
  assert.ok(!JSON.stringify(legacy).includes("prompt_cache"));
  const charges = db.charges(id).map((c) => c.actual);
  assert.deepEqual(
    charges.map((c) => [c?.cached, c?.cacheWrite]),
    [
      [0, 1024],
      [1024, 0],
      [0, 0],
      [undefined, undefined],
    ],
  );
  assert.equal(db.usage(id).pending, 0);
  assert.equal(db.usage(id).cacheWrite, null);
  // A queued request cannot gain a new breakpoint during reservation or permission review.
  const guarded = question("change");
  beforeDispatch(guarded, () => {}, undefined, requestContract(p));
  p.promptCache = profile(p.baseURL).promptCache;
  await assert.rejects(request(p, guarded), /changed/);
  assert.equal(packets.length, 4);
});
test("F095 explicit caching fails closed outside its exact model, API and declared support", () => {
  const p = profile("http://127.0.0.1:1");
  for (const bad of [
    { protocol: "chat-completions" },
    { protocol: "ollama" },
    { model: "other" },
    { capabilities: {} },
    { capabilities: { promptCaching: "unknown" as const } },
    { capabilities: { promptCaching: "no" as const } },
  ])
    assert.throws(
      () => prepare({ ...p, ...bad }, question("private")),
      /promptCache/,
    );
  const { body } = prepare(p, {
    messages: [{ role: "user", content: "private" }],
  });
  assert.ok(!JSON.stringify(body).includes("prompt_cache_breakpoint"));
});
