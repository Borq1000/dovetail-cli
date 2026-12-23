// Characterization of 4e0762f. Mock transport, no credentials or real charges.
import assert from "node:assert/strict";
import { createAdapter } from "../../dist/src/providers/index.js";
import { prepare } from "../../dist/src/providers/protocol.js";
import { outputOf, windowOf } from "../../dist/src/runner.js";
import { Store } from "../../dist/src/store/index.js";

const signal = AbortSignal.timeout(5000);
const profile = {
  provider: "mistral",
  protocol: "chat-completions",
  model: "fixture",
  baseURL: "http://127.0.0.1:1",
};
const input = {
  messages: [{ role: "user", content: "fixture" }],
  tools: [{ name: "sample", description: "sample", parameters: { type: "object" } }],
};
const previous = globalThis.fetch;
const posts = [];
globalThis.fetch = async (url, opts) => {
  assert.equal(new URL(url).origin, profile.baseURL);
  assert(!opts.headers.Authorization);
  if (url.endsWith("/models")) {
    return Response.json({ data: [{ id: "fixture", capabilities: { function_calling: false }, max_context_length: 2048 }] });
  }
  posts.push(JSON.parse(opts.body));
  return Response.json({
    choices: [{ message: { content: "ack" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cache_write_tokens: 30 } },
  });
};
const db = new Store(process.cwd(), ":memory:");
try {
  const adapter = createAdapter(profile);
  const [{ capabilities }] = await adapter.listModels(signal);
  assert.equal(capabilities.tools, "no");
  const events = [];
  for await (const event of adapter.generate(input, signal)) events.push(event);
  assert.equal(events.at(-1)?.type, "completed");
  const usage = events.find(e => e.type === "usage").usage;
  assert.equal(posts[0].tools.length, 1);
  assert.equal(windowOf(profile), 32768);
  assert.equal(outputOf(profile), 4096);
  const declared = {
    ...profile,
    provider: "ollama",
    protocol: "ollama",
    effort: "high",
    capabilities: { effort: ["high"], parallelTools: "no", images: "yes", structuredOutput: "yes" },
  };
  createAdapter(declared);
  const ollama = JSON.parse(JSON.stringify(prepare(declared, input).body));
  assert(!("think" in ollama));
  const arbitrary = {
    ...declared, protocol: "responses", provider: "openai",
    params: { tool_stream: true, top_p: 5, temperature: 7 },
  };
  createAdapter(arbitrary);
  const wire = JSON.parse(JSON.stringify(prepare(arbitrary, input).body));
  assert.equal(wire.tool_stream, true);
  assert(!("parallel_tool_calls" in wire));
  const {id} = db.create("fake");
  const limit = {currency:"USD",maxCost:0.000100};
  db.append(id, "budget", limit);
  const tariff = { currency: "USD", input: 1, output: 1 };
  const reservation = db.reserve(id, "fake", {input:80,output:20},tariff);
  db.settle(reservation,usage);
  const status = db.budgetStatus(id);
  assert.equal(status.spentMicros,120);
  assert.equal(status.remainingMicros,0);
  assert.throws(() => db.reserve(id, "fake", {input:1,output:1},tariff),/exhausted/i);
  console.log(JSON.stringify({
    catalog: capabilities,
    actualRequest: {tools: posts[0].tools.length,stream:posts[0].stream},
    configuredWindow: windowOf(profile), outputOf:outputOf(profile),
    normalizedUsage:usage,
    ollamaReceivedThink: "think" in ollama,
    responses: {top_p:wire.top_p,temperature:wire.temperature,tool_stream:wire.tool_stream,parallelControl:"parallel_tool_calls" in wire},
    simulatedBudget:status, nextReservationBlocked:true,
  },null,2));
} finally {
  globalThis.fetch = previous;
  db.close();
}
