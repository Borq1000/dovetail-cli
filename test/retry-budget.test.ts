import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.js";
import { httpStats, observeHttp } from "../src/store/attempts.js";
import { request } from "../src/providers/transport.js";
import { run, meteredProbe } from "../src/runner.js";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import type { Profile } from "../src/providers/types.js";
for (const scenario of [
  "worker",
  "policy",
  "probe",
  "valid",
  "initial",
  "cancel-reserved",
  "expired-reserved",
  "expired-retry",
  "assignment",
  "ancestor",
  "ancestor-valid",
  "ancestor-money",
  "overrun",
  "estimate",
  "reviewed",
  "month",
  "day",
  "next-month",
] as const) {
  test("G08 enforce actual dispatch budget on " + scenario, async (t) => {
    const base = mkdtempSync(join(tmpdir(), "dt-retry-"));
    const home = join(base, "private"),
      root = join(base, "repo");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    const c = new Config(home, root);
    c.trust(true);
    const db = new Store(root, home);
    const child = new Store(root, ":memory:");
    const main = db.create("local", "ask");
    const session = child.create("local", "ask");
    const broker = new Broker(
      c,
      child,
      session.id,
      async () => true,
      "read-only",
    );
    const now = Date.parse(
      scenario === "next-month"
        ? "2033-01-31T23:59:01Z"
        : "2033-01-26T23:59:01Z",
    );
    let time = now;
    t.mock.method(Date, "now", () => time);
    let elapsed = 0;
    const deadline = scenario.startsWith("expired-");
    if (deadline) t.mock.method(performance, "now", () => elapsed);
    const sameAgent = scenario === "assignment";
    const shared = sameAgent || scenario.startsWith("ancestor");
    const money = scenario === "ancestor-money";
    const budget = {
      currency: "USD",
      maxCost: shared ? 0.1 : 0.02,
      strict: scenario !== "estimate",
      ...(scenario === "day" ? { day: 0.02 } : {}),
      ...(scenario === "month" || scenario === "next-month"
        ? { month: 0.02 }
        : {}),
    };
    db.append(main.id, "budget", budget);
    const peer =
      scenario === "reviewed" || money ? new Store(root, home) : undefined;
    const branch = peer?.fork(main.id);
    const counts: string[] = [];
    let second: string | undefined;
    const server = createServer(async (req, res) => {
      let input = "";
      for await (const part of req) input += part;
      counts.push(input);
      if (counts.length === 1) {
        time += scenario === "valid" || shared || deadline ? 1 : 60000;
        if (scenario === "expired-retry") elapsed = 8000;
        if (scenario === "policy")
          db.append(main.id, "budget", { ...budget, maxCost: 0.001 });
        if (second) {
          // A concurrent receipt can exceed the input estimate yet stay
          // within the strict price ceiling. Keep the account well funded
          // to isolate the assignment's quota from the shared budget.
          const input = scenario === "ancestor-valid" ? 100 : 10000;
          db.settle(
            second,
            { input, output: shared && !money ? 0 : 1 },
            { httpAttempts: 0 },
          );
          if (peer && branch)
            peer.acknowledgeOverrun(branch.id, second, "local fixture charge");
        }
        res.writeHead(429, { "retry-after": "0" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "OK" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 10 },
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
      peer?.close();
      child.close();
      db.close();
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    });
    const baseURL =
      "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const target = {
      baseURL,
      protocol: "chat-completions" as const,
      model: "local",
    };
    const profile: Profile = {
      ...target,
      provider: "custom",
      capabilities: {
        streaming: "no",
        tools: "yes",
        maxOutputTokens: 128,
        contextTokens: 32768,
      },
      tariff: {
        currency: "USD",
        input: 1,
        output: 1,
        version: "local",
        source: "unit",
        ceiling: {
          ...target,
          maxRequestMicros: 10000,
          expiresAt: new Date(
            now +
              ([
                "overrun",
                "policy",
                "day",
                "month",
                "next-month",
                "reviewed",
              ].includes(scenario)
                ? 600000
                : 60000),
          ).toISOString(),
        },
      },
    };
    const pool = money ? { maxCost: 0.02 } : { maxTokens: 10000 };
    const ancestors =
      shared && !sameAgent ? [{ agentId: "parent", ...pool }] : undefined;
    if (scenario === "overrun" || scenario === "reviewed" || shared)
      second = db.reserve(
        main.id,
        "local",
        { input: 100, output: 128 },
        profile.tariff,
        budget,
        { ...target, teamId: "board", agentId: sameAgent ? "child" : "peer" },
        { quota: sameAgent ? pool : undefined, ancestors },
      );
    const allowed = ["valid", "ancestor-valid", "estimate", "month"].includes(
      scenario,
    );
    if (scenario === "probe") {
      await assert.rejects(
        meteredProbe(db, main.id, "local", profile, AbortSignal.timeout(8000)),
        /budget|ceiling/i,
      );
    } else {
      const cancel = new AbortController();
      const out = await run({
        broker,
        profile,
        profileId: "local",
        mode: "ask",
        task: "short",
        context: "",
        send: "prompt",
        signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(8000)]),
        limits: { maxSteps: 1, maxActions: 5, timeoutMs: 8000 },
        ledger: { db, id: main.id },
        accounting: { teamId: "board", agentId: "child" },
        quota: sameAgent ? pool : { maxCost: 0.01 },
        ancestors,
        emit(type) {
          if (type === "request.reserved" && scenario === "initial")
            time += 60000;
          if (type === "request.reserved" && scenario === "cancel-reserved")
            cancel.abort();
          if (type === "request.reserved" && scenario === "expired-reserved")
            elapsed = 8000;
        },
      });
      assert.equal(out.code === 0, allowed);
      if (deadline) assert.equal(out.next, "Time limit");
    }
    const unsent = ["initial", "cancel-reserved", "expired-reserved"].includes(
      scenario,
    );
    assert.equal(counts.length, allowed ? 2 : unsent ? 0 : 1);
    assert.equal(httpStats(db, main.id).httpAttempts, counts.length);
    if (unsent) assert.equal(db.usage(main.id).latencyMs.elapsed.samples, 0);
    assert.equal(db.usage(main.id).pending, 0);
    const local = db
      .stats(main.id, "agentId")
      .rows.find((r) => r.label === "child");
    if (scenario !== "probe") {
      assert.equal(local?.calls, sameAgent ? 2 : 1);
      assert.equal(local?.httpAttempts, counts.length);
    }
    const charges = db.charges(main.id).filter((r) => r.id !== second);
    assert.equal(charges.length, 1);
    assert.equal(charges[0].actual.input, allowed ? 120 : 0);
    assert.equal(charges[0].actual.output, allowed ? 10 : 0);
  });
}

test("F264 F270 interrupted settlement retains retry counts without copying adapter details", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "dt-interrupted-retry-"));
  const root = join(base, "repo"),
    home = join(base, "state");
  mkdirSync(root);
  let db = new Store(root, home);
  const { id } = db.create("local");
  let hits = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    if (++hits === 1) res.writeHead(429, { "retry-after": "0" });
    res.end("{}");
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const p: Profile = {
    baseURL: "http://127.0.0.1:" + (server.address() as { port: number }).port,
    provider: "custom",
    protocol: "chat-completions",
    model: "fixture",
    tariff: { currency: "USD", input: 1, output: 1 },
  };
  const key = db.reserve(id, "local", { input: 100, output: 25 }, p.tariff);
  const observe = observeHttp(db, id, "generation", p.model, key);
  const response = await request(
    p,
    "/chat/completions",
    AbortSignal.timeout(8000),
    { prompt: "private-prompt" },
    undefined,
    true,
    () => db.assertDispatch(id, key),
    (event) => {
      const extended = { ...event, detail: "private-adapter-detail" };
      observe(extended);
    },
  );
  await response.body?.cancel();
  assert.equal(hits, 2);
  // Simulate exit before the caller can pass timing or usage to settle().
  db.close();
  db = new Store(root, home);
  db.resume(id);
  assert.doesNotMatch(JSON.stringify(db.transportEvents(id)), /private-/);
  assert.equal(db.usage(id).pending, 1);
  assert.equal(db.usage(id).httpAttempts, hits);
  assert.equal(db.usage(id).retries, 1);
  const stats = httpStats(db, id);
  assert.equal(stats.httpAttempts, hits);
  assert.deepEqual(
    stats.latest.map((x) => x.reservedMicros),
    [null, 125],
  );
  db.reconcileCharge(id, key, { input: 30, output: 5 }, "fixture receipt");
  assert.equal(db.usage(id).httpAttempts, hits);
  assert.deepEqual(
    httpStats(db, id).latest.map((x) => x.costMicros),
    [0, 35],
  );
});
