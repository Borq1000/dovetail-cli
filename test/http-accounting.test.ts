import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { Store } from "../src/store/index.js";
import { httpStats, observeHttp } from "../src/store/attempts.js";
import { meteredProbe } from "../src/runner.js";
import { createAdapter, type Profile } from "../src/providers/index.js";
import { request, RequestRefused } from "../src/providers/transport.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";

test("F264 F266 catalogue, probe and retry have distinct observations, not duplicated on fork", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dt-attempts-"));
  const home = join(dir, "state"),
    root = join(dir, "project");
  mkdirSync(root);
  let db = new Store(root, home);
  const { id } = db.create("test");
  const hits: { method: string; at: number }[] = [];
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    hits.push({ method: req.method!, at: Date.now() });
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Private", "NOT_FOR_LOGS");
    if (req.method === "GET")
      return res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
    if (hits.length === 3) {
      res.writeHead(429, { "retry-after": "1" });
      return res.end("NOT_FOR_LOGS");
    }
    res.end(
      JSON.stringify({
        choices: [
          { message: { content: "No tool call" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 25, completion_tokens: 10 },
      }),
    );
  });
  t.after(() => {
    db.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const p: Profile = {
    baseURL: "http://127.0.0.1:" + addr.port,
    provider: "custom",
    protocol: "chat-completions",
    model: "fixture",
    capabilities: { streaming: "no", tools: "yes" },
    tariff: { input: 1, output: 2, currency: "USD" },
  };
  const signal = new AbortController().signal;
  const observe = observeHttp(db, id, "catalogue", p.model);
  const adapter = createAdapter(p);
  for (let i = 0; i < 2; ++i)
    assert.equal((await adapter.listModels(signal, observe))[0].id, "fixture");
  await meteredProbe(db, id, "test", p, signal);
  const owner = {
    goalId: "goal-257",
    strategyRun: "run-259",
    taskId: "board-left",
    teamId: "board",
  };
  const charge = db.reserve(
    id,
    "test",
    { input: 100, output: 100 },
    p.tariff,
    undefined,
    owner,
  );
  const response = await request(
    p,
    "/chat/completions",
    signal,
    { prompt: "NOT_FOR_LOGS" },
    undefined,
    true,
    () => db.assertDispatch(id, charge),
    observeHttp(db, id, "generation", p.model, charge),
  );
  await response.json();
  db.settle(
    charge,
    { input: 25, output: 10 },
    {
      retries: 1,
      completed: true,
      goalId: null,
      strategyRun: "wrong-run",
    },
  );
  await assert.rejects(
    request(
      p,
      "/models",
      signal,
      undefined,
      undefined,
      true,
      () => {
        throw Error("denied");
      },
      observe,
    ),
    RequestRefused,
  );
  assert.deepEqual(
    hits.map((h) => h.method),
    ["GET", "POST", "POST", "POST"],
  );
  assert.ok(hits[3].at - hits[2].at >= 950);
  db.close();
  db = new Store(root, home);
  const stats = httpStats(db, id);
  assert.deepEqual(
    [
      stats.logicalCalls,
      stats.httpAttempts,
      stats.retries,
      stats.catalogue,
      stats.probe,
      stats.generation,
      stats.withheld,
    ],
    [3, 4, 1, 1, 1, 2, 1],
  );
  const [get, probe, refusal, retry, withheld] = stats.latest;
  for (const field of ["goalId", "strategyRun", "taskId", "teamId"] as const) {
    for (const row of [refusal, retry]) assert.equal(row[field], owner[field]);
    for (const row of [get, probe, withheld]) assert.equal(row[field], null);
  }
  assert.equal(get.state, "headers");
  assert.equal(probe.costMicros, 45);
  assert.equal(refusal.status, 429);
  assert.equal(refusal.retryAfterMs, 1000);
  assert.equal(refusal.costMicros, 0);
  assert.equal(refusal.request, retry.request);
  assert.equal(retry.state, "completed");
  assert.equal(retry.costMicros, 45);
  assert.equal(withheld.result, "withheld");
  assert.doesNotMatch(
    JSON.stringify(db.transportEvents(id)),
    /NOT_FOR_LOGS|127\.0\.0\.1|No tool call/,
  );
  assert.equal(httpStats(db, db.fork(id).id).latest.length, 0);
});

test("F265 distinguish a timeout after HTTP 200 from a truncated body and retain the original holds", async (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("test");
  const p: Profile = {
    baseURL: "http://127.0.0.1:1",
    provider: "custom",
    protocol: "chat-completions",
    model: "fixture",
    capabilities: { streaming: "yes", tools: "yes" },
    tariff: { input: 1, output: 2, currency: "USD" },
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response('data: {"choices":[{"delta":{"content":"PRIVATE"}}]}\n\n'),
  );
  const late = new AbortController();
  const record = db.recordHttp.bind(db);
  t.mock.method(db, "recordHttp", (...args: Parameters<typeof record>) => {
    record(...args);
    if (args[1].result === "headers")
      late.abort(new DOMException("PRIVATE", "TimeoutError"));
  });
  for (const signal of [late.signal, new AbortController().signal])
    await assert.rejects(meteredProbe(db, id, "fixture", p, signal));
  const stats = httpStats(db, id);
  assert.equal(stats.httpAttempts, 2);
  assert.equal(db.usage(id).pending, 2);
  assert.deepEqual(
    stats.latest.map((r) => r.bodyError),
    ["timeout", "incomplete"],
  );
  for (const row of stats.latest) {
    assert.equal(row.status, 200);
    assert.equal(row.state, "incomplete");
    assert.ok(
      row.failedAt !== undefined &&
        row.time !== undefined &&
        row.failedAt >= row.time,
    );
    assert.ok(Number(row.reservedMicros) > 0);
    assert.equal(row.costMicros, null);
  }
  assert.doesNotMatch(JSON.stringify(db.transportEvents(id)), /PRIVATE/);
});

test("F264 interrupted preflight is neither a response nor a proven HTTP dispatch", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  observeHttp(
    db,
    id,
    "catalogue",
    "demo",
  )({ request: "lost", number: 1, started: Date.now(), result: "intent" });
  const stats = httpStats(db, id);
  assert.equal(stats.httpAttempts, 0);
  assert.equal(stats.unconfirmed, 1);
  assert.equal(stats.latest[0].costMicros, null);
});

test("I02 a loopback model replacing its worker after each reply never receives POST on the retired socket", async (t) => {
  const sockets = new Set();
  let posts = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    posts++;
    // A local backend has retired its worker after finishing a request.
    // The TCP half-close has not reached the peer before the next dispatch.
    if (sockets.has(req.socket)) {
      req.socket.destroy();
      return;
    }
    sockets.add(req.socket);
    res.end("ok");
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const p: Profile = {
    baseURL: "http://127.0.0.1:" + addr.port,
    provider: "custom",
    protocol: "chat-completions",
    model: "fixture",
  };
  for (let turn = 0; turn < 5; turn++) {
    const response = await request(
      p,
      "/chat/completions",
      AbortSignal.timeout(10000),
      { turn },
    );
    assert.equal(await response.text(), "ok");
  }
  assert.equal(posts, 5);
  assert.equal(sockets.size, 5);
});
