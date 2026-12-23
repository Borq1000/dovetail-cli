import { test } from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import {
  createAdapter,
  capabilities,
  type Profile,
  presets,
  type ModelRequest,
} from "../src/providers/index.js";
import { prepare } from "../src/providers/protocol.js";
import { windowOf, outputOf } from "../src/runner.js";
import { Store } from "../src/store/index.js";

const sample: ModelRequest = {
  messages: [{ role: "user", content: "x" }],
  tools: [
    { name: "sample", description: "test", parameters: { type: "object" } },
  ],
};
const base: Profile = {
  ...presets.mistral,
  apiKeyEnv: undefined,
  model: "fixture",
};
test("G07 discovered capabilities affect transport, menu and reservation, isolated by credential, model and endpoint", async (t) => {
  const received: any[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("Content-type", "application/json");
    if (req.url === "/models")
      return res.end(
        JSON.stringify({
          data: [
            {
              id: "fixture",
              capabilities: { function_calling: false, vision: true },
              max_context_length: 2048,
            },
            {
              id: "other",
              capabilities: { function_calling: true },
              max_context_length: 8192,
            },
          ],
        }),
      );
    let body = "";
    for await (const part of req) body += part;
    received.push(JSON.parse(body));
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cache_write_tokens: 30 },
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const p: Profile = {
    ...base,
    baseURL: "http://127.0.0.1:" + addr.port,
    capabilities: { tools: "yes", contextTokens: 65536 },
  };
  const signal = AbortSignal.timeout(5000),
    a = createAdapter(p);
  await a.listModels(signal);
  assert.equal(windowOf(p), 2048);
  assert.equal(outputOf(p), 512);
  assert.equal(capabilities(p).tools, "no");
  assert.equal(capabilities(p).images, "yes");
  assert.equal(windowOf({ ...p, model: "other" }), 8192);
  assert.equal(windowOf({ ...p, baseURL: p.baseURL + "/v2" }), 65536);
  process.env.DOVETAIL_CONTRACT_KEY = "test";
  t.after(() => {
    delete process.env.DOVETAIL_CONTRACT_KEY;
  });
  assert.equal(windowOf({ ...p, apiKeyEnv: "DOVETAIL_CONTRACT_KEY" }), 65536);
  assert.equal(a.estimate(sample).output, 512);
  const events = [];
  for await (const e of a.generate(sample, signal)) events.push(e);
  assert.equal(events.at(-1)?.type, "completed");
  assert.equal(received[0].tools, undefined);
  assert.equal(received[0].max_tokens, 512);
  assert.deepEqual(events.find((e) => e.type === "usage")?.usage, {
    input: 100,
    output: 20,
    cacheWrite: 30,
  });
  const required = [];
  for await (const e of a.generate(
    { ...sample, toolChoice: "required" },
    signal,
  ))
    required.push(e);
  assert.equal(required.at(-1)?.type, "error");
  assert.equal(received.length, 1);
});
test("G07 effort and sampling parameters must match model and wire protocol", () => {
  const ollama: Profile = {
    ...presets.ollama,
    capabilities: { effort: ["high"] },
    effort: "high",
  };
  assert.equal((prepare(ollama, sample).body as any).think, "high");
  assert.throws(
    () => prepare({ ...presets.hetzner, model: "unknown" }, sample),
    /effort/,
  );
  assert.throws(() =>
    createAdapter({ ...presets.openai, params: { top_p: 5 } }),
  );
  assert.throws(() =>
    createAdapter({ ...presets.openai, params: { tool_stream: true } }),
  );
  assert.throws(() =>
    createAdapter({ ...presets.openai, params: { temperature: 7 } }),
  );
  assert.equal(
    (
      prepare(
        { ...presets.openai, capabilities: { parallelTools: "no" } },
        sample,
      ).body as any
    ).parallel_tool_calls,
    false,
  );
});
test("G08 settlement must keep overage visible and freeze subsequent charges until explicit acknowledgement", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const id = db.create("mock").id,
      tariff = { currency: "USD", input: 1, output: 1 };
    db.append(id, "budget", { currency: "USD", maxCost: 0.0001 });
    const k = db.reserve(id, "mock", { input: 80, output: 20 }, tariff);
    db.settle(k, { input: 100, output: 20 });
    assert.equal((db.budgetStatus(id) as any).overrunMicros, 20);
    assert.equal(db.usage(id).reasoning, null);
    assert.equal(db.usage(id).cached, null);
    db.append(id, "budget", { currency: "USD", maxCost: 1 });
    assert.throws(
      () => db.reserve(id, "mock", { input: 1, output: 1 }, tariff),
      /reconcile/,
    );
    const fork = db.fork(id);
    assert.throws(
      () => db.reserve(fork.id, "mock", { input: 1, output: 1 }, tariff),
      /reconcile/,
    );
    assert.throws(() => db.acknowledgeOverrun(id, k, " "), /evidence/);
    db.acknowledgeOverrun(id, k, "invoice attestation");
    assert.throws(() => db.acknowledgeOverrun(id, k, "invoice attestation"));
    assert.equal(db.usage(id).byCurrency.USD.spentMicros, 120);
    const next = db.reserve(fork.id, "mock", { input: 1, output: 1 }, tariff);
    db.settle(next, { input: 1, output: 1 });
    assert.equal(db.usage(id).byCurrency.USD.spentMicros, 122);
  } finally {
    db.close();
  }
});
test("G08 strict reservations reject missing, stale, misbound and insufficient ceilings before transport, even on probes", async (t) => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const { meteredProbe } = await import("../src/runner.js");
    const id = db.create("mock").id;
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      Response.json({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }),
    );
    const p: Profile = {
      ...presets.custom,
      tariff: {
        currency: "USD",
        input: 1,
        output: 1,
        source: "contract",
        version: "1",
      },
    };
    db.append(id, "budget", { currency: "USD", maxCost: 0.01, strict: true });
    const run = () =>
      meteredProbe(db, id, "mock", p, AbortSignal.timeout(1000), {
        currency: "USD",
        maxCost: 0.01,
      });
    await assert.rejects(run, /ceiling/);
    const cap = {
      maxRequestMicros: 10000,
      expiresAt: "2099-01-01T00:00:00Z",
      model: p.model,
      baseURL: p.baseURL,
      protocol: p.protocol,
    };
    for (const override of [
      { expiresAt: "2000-01-01T00:00:00Z" },
      { baseURL: "http://localhost:3001" },
      { maxRequestMicros: 1 },
      { model: "wrong" },
      { maxRequestMicros: 10001 },
    ]) {
      p.tariff!.ceiling = { ...cap, ...override };
      await assert.rejects(run, /ceiling|exhausted/);
    }
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(db.usage(id).calls, 0);
    p.tariff!.ceiling = cap;
    await run();
    const [charge] = db.charges(id);
    assert.equal((charge as any).reserved, 10000);
    assert.equal(charge.meta.role, "probe");
    assert.equal(charge.meta.strict, true);
    assert.equal(db.usage(id).byCurrency.USD.spentMicros, 6);
    await assert.rejects(run, /exhausted/);
    assert.equal(fetch.mock.callCount(), 1);
  } finally {
    db.close();
  }
});
test("G08 pending reservations retain attribution, statistics isolate currencies and missing details, and cache writes are priced once", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const { id } = db.create("mock");
    const another = db.create("other").id;
    const tariff = {
      currency: "USD",
      input: 1,
      output: 1,
      cacheWrite: 2,
      cached: 0.5,
    };
    const usage = { input: 100, output: 20 };
    const a = db.reserve(id, "mock", usage, tariff, undefined, {
      agentId: "A",
      taskId: "T",
      teamId: "M",
      attemptId: "A1",
    });
    const b = db.reserve(
      another,
      "other",
      usage,
      { ...tariff, currency: "EUR" },
      undefined,
      { agentId: "B", taskId: "T", teamId: "M" },
    );
    db.markChargeUnknown(another, b, { completed: false, retries: 1 });
    db.settle(
      a,
      { ...usage, cached: 50, cacheWrite: 20, reasoning: 0 },
      { completed: true, durationMs: 500, firstMs: 20 },
    );
    const summary = db.stats(id, "teamId");
    assert.equal(summary.rows.length, 1);
    const group = summary.rows[0];
    assert.equal(group.label, "M");
    assert.equal(group.calls, 2);
    assert.equal(group.retries, 1);
    assert.equal(group.errors, 1);
    assert.equal(group.input, null);
    assert.equal(group.byCurrency.USD.spentMicros, 115);
    assert.equal(group.byCurrency.EUR.reservedMicros, 220);
    assert.equal(group.outputPerWallSecond, 40);
    assert.equal(db.charges(another)[0].meta.agentId, "B");
    assert.equal(db.usage(id).reasoning, 0);
    assert.equal(
      db.stats(id, "day").rows[0].label,
      new Date().toISOString().slice(0, 10),
    );
  } finally {
    db.close();
  }
});

test("G07 rate limits retain only recognized counters and never claim balance or cross endpoints", async (t) => {
  const { lastLimits } = await import("../src/providers/index.js");
  const p = { ...presets.custom, model: "counter" };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
      {
        headers: {
          "x-ratelimit-remaining-tokens": "41",
          "x-ratelimit-limit-requests": "private",
          authorization: "secret",
          "x-ratelimit-reset-requests": "1m6s",
        },
      },
    ),
  );
  for await (const e of createAdapter(p).generate(
    sample,
    AbortSignal.timeout(1000),
  ))
    assert.notEqual(e.type, "error");
  assert.deepEqual(lastLimits(p)?.headers, {
    "x-ratelimit-remaining-tokens": "41",
    "x-ratelimit-reset-requests": "1m6s",
  });
  assert.equal(lastLimits({ ...p, model: "other" }), undefined);
  assert.equal(lastLimits({ ...p, baseURL: p.baseURL + "/v2" }), undefined);
});
test("G08 strict activation blocks optimistic reuse of pre-existing unknown estimates", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const { id } = db.create("mock");
    const charge = db.reserve(
      id,
      "mock",
      { input: 1, output: 1 },
      { currency: "USD", input: 1, output: 1 },
    );
    db.markChargeUnknown(id, charge);
    const ceiling = {
      maxRequestMicros: 10000,
      expiresAt: "2099-01-01T00:00:00Z",
      model: "m",
      baseURL: "http://localhost:3001",
      protocol: "chat-completions",
    };
    const tariff = {
      currency: "USD",
      input: 1,
      output: 1,
      source: "contract",
      version: "1",
      ceiling,
    };
    db.append(id, "budget", { currency: "USD", maxCost: 1, strict: true });
    const run = () =>
      db.reserve(
        id,
        "mock",
        { input: 1, output: 1 },
        tariff,
        undefined,
        ceiling,
      );
    assert.throws(run, /pending estimates/);
    db.reconcileCharge(id, charge, { input: 1, output: 1 }, "receipt");
    assert.ok(run());
  } finally {
    db.close();
  }
});

test("G08 linked daily/monthly caps include held funds across UTC rollover", (t) => {
  const db = new Store(process.cwd(), ":memory:");
  const now = Date.parse("2026-03-30T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  try {
    const id = db.create("x").id;
    const fork = db.fork(id);
    const tariff = { currency: "USD", input: 1, output: 1 };
    const charge = (s: string) =>
      db.reserve(s, "x", { input: 70, output: 30 }, tariff);
    db.append(id, "budget", {
      currency: "USD",
      maxCost: 1,
      day: 0.0001,
      month: 0.00015,
    });
    const k = charge(id);
    assert.throws(() => charge(fork.id), /UTC day/);
    t.mock.method(Date, "now", () => now + 86_400_000);
    assert.throws(() => charge(fork.id), /UTC day/);
    db.settle(k, { input: 70, output: 30 });
    assert.throws(() => charge(fork.id), /UTC month/);
    t.mock.method(Date, "now", () => now + 2 * 86_400_000);
    assert.ok(charge(fork.id));
  } finally {
    db.close();
  }
});
