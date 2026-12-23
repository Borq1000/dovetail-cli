import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { RequestClock } from "../src/providers/timing.js";
import {
  createAdapter,
  type ModelRequest,
  type Profile,
  type Usage,
} from "../src/providers/index.js";
import { Store } from "../src/store/index.js";
import { price } from "../src/store/ledger.js";

const prompt = (): ModelRequest => ({
  messages: [{ role: "user", content: "fixture" }],
});
async function fixture(t: test.TestContext, series: unknown[]) {
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    const usage = series.shift();
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = (delta: object, finish = false) =>
      res.write(
        "data: " +
          JSON.stringify({
            choices: [
              { index: 0, delta, finish_reason: finish ? "stop" : null },
            ],
            ...(finish ? { usage } : {}),
          }) +
          "\n\n",
      );
    frame({ role: "assistant" });
    await wait(6);
    frame({ content: " " });
    frame({ content: "first" });
    await wait(6);
    frame({ content: "last" });
    frame({}, true);
    res.end("data: [DONE]\n\n");
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const profile: Profile = {
    baseURL: "http://127.0.0.1:" + addr.port,
    provider: "custom",
    protocol: "chat-completions",
    model: "timing",
    capabilities: { streaming: "yes" },
  };
  const adapter = createAdapter(profile);
  return async () => {
    const req = prompt();
    const clock = new RequestClock(req);
    let usage: Usage | undefined,
      done = false,
      failed = false;
    for await (const event of adapter.generate(
      req,
      AbortSignal.timeout(20000),
    )) {
      clock.event(event);
      if (event.type === "usage") usage = event.usage;
      if (event.type === "completed") done = true;
      if (event.type === "error") failed = true;
    }
    return { timing: clock.report(), usage, done, failed };
  };
}
test("F262 F263 measured SSE service frame, first visible delta and completion distributions over 20 turns", async (t) => {
  const series = Array.from({ length: 20 }, () => ({
    prompt_tokens: 100,
    completion_tokens: 20,
  }));
  const next = await fixture(t, series);
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("test");
  const times = [];
  for (let i = 0; i < 20; i++) {
    const { timing, usage, done } = await next();
    assert.ok(
      done &&
        usage &&
        timing.firstMs !== undefined &&
        timing.firstTextMs !== undefined &&
        timing.lastTextMs !== undefined,
    );
    assert.ok(
      timing.firstMs < timing.firstTextMs &&
        timing.firstTextMs < timing.lastTextMs &&
        timing.lastTextMs <= timing.durationMs,
    );
    times.push(timing);
    const hold = db.reserve(id, "test", { input: 100, output: 20 });
    db.settle(hold, usage, { ...timing, completed: true });
  }
  assert.equal(series.length, 0);
  const stats = db.usage(id);
  for (const [name, field] of [
    ["firstEvent", "firstMs"],
    ["firstVisibleText", "firstTextMs"],
    ["elapsed", "durationMs"],
  ] as const) {
    const sorted = times.map((sample) => sample[field]!).sort((a, b) => a - b);
    assert.deepEqual(stats.latencyMs[name], {
      samples: 20,
      p50: sorted[9],
      p95: sorted[18],
    });
  }
  assert.equal(stats.textSpanSamples, 20);
  assert.ok(stats.estimatedOutputPerTextSecond! > stats.outputPerWallSecond!);
});

test("F262 F263 cancelled or unknown streams never insert zero latency or invented speed", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("test");
  let ms = 0;
  const c = new RequestClock(prompt(), () => ms);
  ms = 20;
  c.frame();
  ms = 55;
  c.event({ type: "text.delta", text: "   " });
  ms = 90;
  c.event({ type: "cancelled" });
  const rejected = db.reserve(id, "test", { input: 100, output: 20 });
  db.markChargeUnknown(id, rejected, { ...c.report(), completed: false });
  const before = db.usage(id);
  assert.equal(before.latencyMs.firstVisibleText.samples, 0);
  assert.equal(before.latencyMs.firstVisibleText.p50, null);
  assert.equal(before.outputPerWallSecond, null);
  const stream = new RequestClock(prompt(), () => ms);
  ms = 190;
  stream.event({ type: "text.delta", text: "a" });
  ms = 440;
  stream.event({ type: "text.delta", text: "b" });
  ms = 590;
  db.settle(
    db.reserve(id, "test", { input: 100, output: 20 }),
    { input: 100, output: 20 },
    { ...stream.report(), completed: true },
  );
  const after = db.usage(id);
  assert.equal(after.outputPerWallSecond, 40);
  assert.equal(after.estimatedOutputPerTextSecond, 80);
  assert.deepEqual(after.latencyMs.firstVisibleText, {
    samples: 1,
    p50: 100,
    p95: 100,
  });
});

test("F263 invisible control and formatting deltas cannot start or extend the visible text span", () => {
  let ms = 0;
  const c = new RequestClock(prompt(), () => ms);
  ms = 5;
  c.event({ type: "text.delta", text: "\u200b\u2060\u0000\x1b[31m" });
  ms = 20;
  c.event({ type: "text.delta", text: "📂" });
  ms = 30;
  c.event({ type: "text.delta", text: "ответ" });
  ms = 50;
  c.event({ type: "text.delta", text: "\x1b[0m\u200d" });
  assert.deepEqual(c.report(), {
    firstMs: 5,
    firstTextMs: 20,
    lastTextMs: 30,
    durationMs: 50,
  });
});

test("F253 F254 F255 real SSE counters distinguish zero, missing, impossible breakdowns and cache writes", async (t) => {
  const base = { prompt_tokens: 100, completion_tokens: 10 };
  const series: unknown[] = [3, 0, undefined, 11].map((reasoning_tokens) => ({
    ...base,
    completion_tokens_details: { reasoning_tokens },
  }));
  for (const [cached_tokens, cache_write_tokens] of [
    [20, 30],
    [0, 0],
    [undefined, undefined],
    [71, 30],
  ]) {
    series.push({
      ...base,
      prompt_tokens_details: { cached_tokens, cache_write_tokens },
    });
  }
  const next = await fixture(t, series);
  const tariff = { currency: "USD", input: 1, output: 3 };
  for (const value of [3, 0, undefined, 11]) {
    const { usage, done, failed } = await next();
    if (value === 11) {
      assert.ok(failed && !done && !usage);
      continue;
    }
    assert.ok(done && usage);
    assert.equal(usage.reasoning, value);
    assert.equal(usage.output, 10);
    assert.equal(price(usage, tariff), 130);
  }
  const first = await next();
  assert.deepEqual(first.usage, {
    input: 100,
    output: 10,
    cached: 20,
    cacheWrite: 30,
  });
  assert.equal(
    price(first.usage!, { ...tariff, cached: 0.5, cacheWrite: 2 }),
    50 + 10 + 60 + 30,
  );
  assert.deepEqual((await next()).usage, {
    input: 100,
    output: 10,
    cached: 0,
    cacheWrite: 0,
  });
  assert.deepEqual((await next()).usage, { input: 100, output: 10 });
  const final = await next();
  assert.ok(final.failed && !final.done && !final.usage);
});
