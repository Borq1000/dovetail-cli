import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/runner.js";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Profile } from "../src/providers/types.js";
const target = {
  model: "review",
  protocol: "chat-completions" as const,
  baseURL: "http://127.0.0.1:1",
};
const tariff = {
  currency: "USD",
  input: 1,
  output: 1,
  version: "local",
  source: "unit",
  ceiling: {
    ...target,
    maxRequestMicros: 200,
    expiresAt: "2099-01-01T00:00:00Z",
  },
};
const usage = { input: 70, output: 30 };
const parent = { ...target, agentId: "coordinator", attemptId: "main" };
const worker = {
  ...target,
  teamId: "board",
  taskId: "board-task",
  agentId: "child",
  attemptId: "one",
};

test("G08 daily and monthly remaining funds reflect held requests before the next charge", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const id = db.create("local").id;
    db.append(id, "budget", {
      currency: "USD",
      maxCost: 1,
      day: 0.00015,
      month: 0.0002,
    });
    db.reserve(id, "local", usage, tariff);
    assert.equal(db.budgetStatus(id)?.remainingMicros, 50);
  } finally {
    db.close();
  }
});

test("I05 G08 a persisted strict ceiling also binds each worker's allowance before dispatch", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dt-budget-"));
  const home = join(root, "home"),
    repo = join(root, "project");
  mkdirSync(repo);
  mkdirSync(home, { mode: 0o700 });
  const c = new Config(home, repo);
  c.trust(true);
  const db = new Store(repo, home);
  const main = db.create("local", "ask");
  const child = new Store(repo, ":memory:");
  const session = child.create("local", "ask");
  const broker = new Broker(
    c,
    child,
    session.id,
    async () => true,
    "read-only",
  );
  let n = 0;
  const server = createServer((req, res) => {
    n++;
    req.resume();
    res.setHeader("Content-Type", "application/json");
    res.end(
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
    db.close();
    child.close();
    rmSync(root, { recursive: true, force: true });
  });
  const baseURL =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const p: Profile = {
    ...target,
    baseURL,
    provider: "custom",
    capabilities: {
      streaming: "no",
      tools: "no",
      maxOutputTokens: 128,
      contextTokens: 32768,
    },
    tariff: {
      ...tariff,
      ceiling: { ...tariff.ceiling, baseURL, maxRequestMicros: 10000 },
    },
  };
  db.append(main.id, "budget", { currency: "USD", maxCost: 1, strict: true });
  const attempt = (attemptId: string, maxCost: number) =>
    run({
      broker,
      profile: p,
      profileId: "local",
      mode: "ask",
      task: "short",
      context: "",
      send: "prompt",
      signal: AbortSignal.timeout(6000),
      limits: { maxSteps: 1, maxActions: 5, timeoutMs: 5000 },
      accounting: { ...worker, attemptId },
      ledger: { db, id: main.id },
      quota: { maxCost },
      emit() {},
    });
  const blocked = await attempt("A", 0.009);
  assert.equal(n, 0);
  assert.notEqual(blocked.code, 0);
  assert.equal((await attempt("B", 0.01)).code, 0);
  assert.equal(n, 1);
  assert.equal(db.usage(main.id).byCurrency.USD.spentMicros, 130);
  assert.notEqual((await attempt("C", 0.01)).code, 0);
  assert.equal(n, 1);
  assert.equal(db.charges(main.id)[0].meta.attemptId, "B");
});

test("I05 temporary completion reserve excludes a second writer, drawings are atomic, and only dispatched attempts are charges", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dt-hold-"));
  const home = join(root, "home"),
    repo = join(root, "project");
  mkdirSync(repo);
  const a = new Store(repo, home);
  const main = a.create("local", "ask");
  const b = new Store(repo, home);
  const branch = b.fork(main.id);
  t.after(() => {
    b.close();
    a.close();
    rmSync(root, { recursive: true, force: true });
  });
  a.append(main.id, "budget", {
    currency: "USD",
    maxCost: 1,
    month: 0.0007,
    strict: true,
  });
  const key = a.reserve(main.id, "local", usage, tariff, undefined, parent, {
    completion: { key: "verification", start: true },
  });
  assert.equal(a.usage(main.id).calls, 0);
  assert.equal(b.budgetStatus(branch.id)?.remainingMicros, 300);
  assert.equal(a.budgetStatus(main.id)?.completionMicros, 400);
  const one = b.reserve(branch.id, "local", usage, tariff, undefined, worker);
  assert.throws(
    () =>
      b.reserve(branch.id, "local", usage, tariff, undefined, {
        ...worker,
        agentId: "other",
      }),
    /month/,
  );
  assert.throws(
    () =>
      b.reserve(branch.id, "local", usage, tariff, undefined, worker, {
        completion: { key },
      }),
    /owner/,
  );
  b.settle(one, usage);
  const two = b.reserve(branch.id, "local", usage, tariff, undefined, {
    ...worker,
    agentId: "other",
  });
  b.markChargeUnknown(branch.id, two);
  assert.equal(a.budgetStatus(main.id)?.remainingMicros, 0);
  assert.throws(
    () =>
      a.reserve(
        main.id,
        "local",
        usage,
        { ...tariff, ceiling: { ...tariff.ceiling, maxRequestMicros: 450 } },
        undefined,
        parent,
        { completion: { key } },
      ),
    /month/,
  );
  assert.equal(a.budgetStatus(main.id)?.completionMicros, 400);
  const review = a.reserve(main.id, "local", usage, tariff, undefined, parent, {
    completion: { key },
  });
  assert.equal(a.budgetStatus(main.id)?.completionMicros, 200);
  const final = a.reserve(main.id, "local", usage, tariff, undefined, parent, {
    completion: { key },
  });
  assert.equal(a.budgetStatus(main.id)?.completionMicros, undefined);
  assert.equal(a.usage(main.id).calls, 4);
  assert.equal(a.usage(main.id).byCurrency.USD.reservedMicros, 600);
  a.settle(review, usage);
  a.settle(final, usage);
  a.releaseCompletion(main.id, key);
  assert.equal(b.budgetStatus(branch.id)?.remainingMicros, 200);
});

test("I05 verified amounts, concurrent token reservations and unknown outcomes survive reassignment of an attempt", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const id = db.create("local").id;
    const charge = (attemptId: string, agentId = "child") =>
      db.reserve(
        id,
        "local",
        usage,
        tariff,
        undefined,
        { ...worker, attemptId, agentId },
        { quota: { maxTokens: 199 } },
      );
    const a = charge("one");
    assert.throws(() => charge("two"), /token allowance/);
    db.markChargeUnknown(id, a);
    assert.throws(() => charge("two"), /pending worker/);
    const independent = charge("two", "different");
    db.settle(independent, usage);
    db.reconcileCharge(id, a, { input: 98, output: 1 }, "local receipt");
    const b = charge("two");
    db.settle(b, usage);
    assert.throws(() => charge("three"), /token allowance/);
    assert.equal(db.charges(id).length, 3);
  } finally {
    db.close();
  }
});

test("I05 actual coordinator protects follow-up only during team_run and blocks dispatch before insufficient budget", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dt-coord-"));
  const home = join(root, "home"),
    repo = join(root, "project");
  mkdirSync(repo);
  const db = new Store(repo, home);
  const c = new Config(home, repo);
  c.trust(true);
  let n = 0,
    dispatch = 0;
  const server = createServer((req, res) => {
    n++;
    req.resume();
    res.setHeader("Content-Type", "application/json");
    const msg =
      n % 2 === 1
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call",
                type: "function",
                function: { name: "team_run", arguments: "{}" },
              },
            ],
          }
        : { role: "assistant", content: "OK" };
    res.end(
      JSON.stringify({
        choices: [
          { message: msg, finish_reason: n % 2 === 1 ? "tool_calls" : "stop" },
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
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const baseURL =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const p: Profile = {
    ...target,
    baseURL,
    provider: "custom",
    capabilities: {
      streaming: "no",
      tools: "yes",
      maxOutputTokens: 128,
      contextTokens: 32768,
    },
    tariff: {
      ...tariff,
      ceiling: { ...tariff.ceiling, baseURL, maxRequestMicros: 10000 },
    },
  };
  for (const [maxCost, expected] of [
    [0.02, 0],
    [0.021, 1],
  ]) {
    const { id } = db.create("local", "plan");
    const broker = new Broker(c, db, id, async () => true, "read-only");
    db.append(id, "budget", { currency: "USD", maxCost, strict: true });
    const result = await run({
      broker,
      profile: p,
      profileId: "local",
      mode: "plan",
      only: [],
      task: "short",
      context: "",
      send: "workspace",
      signal: AbortSignal.timeout(6000),
      limits: { maxSteps: 3, maxActions: 5, timeoutMs: 5000 },
      control: {
        tools: [
          {
            name: "team_run",
            description: "work",
            parameters: { type: "object", properties: {} },
          },
        ],
        async call() {
          dispatch++;
          const available = db.budgetStatus(id);
          return JSON.stringify(available);
        },
      },
      emit() {},
    });
    assert.equal(result.code, 0, result.next);
    assert.equal(dispatch, expected);
    assert.equal(db.budgetStatus(id)?.completionMicros, undefined);
    assert.equal(db.usage(id).calls, 2);
  }
});
