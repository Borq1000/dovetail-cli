import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { meteredProbe } from "../src/runner.js";
import { lastLimits, request } from "../src/providers/transport.js";
import type { Profile } from "../src/providers/types.js";

function fixture(t: TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "dt-report-")));
  const home = join(temp, "state"),
    cwd = join(temp, "workspace");
  mkdirSync(cwd);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 4 }));
  function start(args: string[]) {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    return spawn(process.execPath, [cli, ...args], {
      cwd,
      windowsHide: true,
      timeout: 30000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: temp,
        TMP: temp,
        TMPDIR: temp,
        HOME: temp,
        USERPROFILE: temp,
        DOVETAIL_HOME: home,
        NO_COLOR: "1",
        QUOTA_KEY: "fixture-original",
      },
    });
  }
  async function ui(lines: string[], id?: string) {
    const child = start([...(id ? ["resume", id] : []), "--plain"]);
    let text = "",
      errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (text += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
    const done = once(child, "close");
    child.stdin.end([...lines, "/exit", ""].join("\n"));
    assert.equal((await done)[0], 0, errors + text);
    // Only top-level JSON objects emitted by the actual command renderer.
    return Array.from(text.matchAll(/\{\r?\n  "[\s\S]*?\r?\n\}/g), (m) =>
      JSON.parse(m[0]),
    );
  }
  function ledger() {
    const db = new DatabaseSync(join(home, "history.sqlite"), {
      readOnly: true,
    });
    try {
      return db
        .prepare("SELECT * FROM ledger ORDER BY rowid")
        .all()
        .map((row) => ({
          ...row,
          session: String(row.session),
          currency: row.currency,
          started: Number(row.started),
          reserved: row.reserved === null ? null : Number(row.reserved),
          cost: row.cost === null ? null : Number(row.cost),
          pending: row.finished === null,
          meta: JSON.parse(String(row.meta)),
          actual: JSON.parse(String(row.actual)),
          estimate: JSON.parse(String(row.estimate)),
        }));
    } finally {
      db.close();
    }
  }
  return { home, cwd, start, ui, ledger };
}

async function loopback(
  t: TestContext,
  serve: RequestListener,
): Promise<Profile> {
  const server = createServer(serve);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    baseURL: "http://127.0.0.1:" + addr.port,
    provider: "custom",
    protocol: "chat-completions",
    model: "fixture",
    capabilities: { streaming: "yes", tools: "yes" },
  };
}

test("F267 /limits tracks source and age, rejects malformed fields and isolates credentials", async (t) => {
  const { home, ui } = fixture(t);
  const counters = {
    "x-ratelimit-limit-requests": "12",
    "x-ratelimit-remaining-requests": "0",
    "x-ratelimit-reset-requests": "1m3.5s",
    "x-ratelimit-limit-tokens": "9000",
    "x-ratelimit-remaining-tokens": "8001",
    "x-ratelimit-reset-tokens": "420ms",
  };
  let requests = 0;
  const profile = await loopback(t, (req, res) => {
    requests++;
    const headers =
      requests === 2
        ? {
            ...counters,
            "x-ratelimit-remaining-requests": "-2",
            "x-ratelimit-remaining-tokens": "99999999999999999999999999999",
            "x-ratelimit-reset-tokens": "1ms2m",
            "x-ratelimit-reset-requests": "1s2s",
          }
        : requests === 3
          ? { "x-ratelimit-reset-requests": "DO_NOT_SHOW" }
          : counters;
    res.writeHead(200, {
      "content-type": "application/json",
      "x-private": "DO_NOT_SHOW",
      ...headers,
    });
    res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
  });
  const apiKeyEnv = "QUOTA_KEY";
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "test",
      profiles: { test: { ...profile, apiKeyEnv }, anonymous: profile },
    }),
    { mode: 0o600 },
  );
  const before = Date.now();
  const observations = (
    await ui([
      "/limits",
      "/models",
      "/limits",
      "/models refresh",
      "/limits",
      "/models refresh",
      "/limits",
      "/models anonymous",
      "/limits",
    ])
  ).filter((x) => "lastProviderRateLimits" in x);
  assert.equal(requests, 4);
  assert.equal(observations.length, 5);
  const [none, ok, partial, invalid, otherAccount] = observations.map(
    (x) => x.lastProviderRateLimits,
  );
  assert.equal(none, "unknown");
  assert.deepEqual(ok.headers, counters);
  assert.equal(ok.source, "HTTP response headers");
  assert.equal(ok.httpStatus, 200);
  assert.ok(Date.parse(ok.time) >= before && Date.parse(ok.time) <= Date.now());
  assert.ok(
    Number.isInteger(ok.ageMs) &&
      ok.ageMs >= 0 &&
      ok.ageMs <= Date.now() - before,
  );
  assert.deepEqual(partial.headers, {
    "x-ratelimit-limit-requests": "12",
    "x-ratelimit-limit-tokens": "9000",
  });
  assert.equal(invalid, "unknown");
  assert.equal(otherAccount, "unknown");
  assert.ok(observations.every((x) => x.providerBalance === "unknown"));
  assert.doesNotMatch(
    JSON.stringify(observations),
    /DO_NOT_SHOW|fixture-original/,
  );

  const prior = process.env[apiKeyEnv];
  try {
    process.env[apiKeyEnv] = "fixture-original";
    const p = { ...profile, apiKeyEnv };
    const loading = request(p, "/models", AbortSignal.timeout(5000));
    const changed = { ...p, model: "replacement" };
    p.model = changed.model;
    const response = await loading;
    await response.text();
    assert.equal(lastLimits(changed), undefined);
    p.model = profile.model;
    assert.deepEqual(lastLimits(p)?.headers, counters);
    process.env[apiKeyEnv] = "fixture-other";
    assert.equal(lastLimits(p), undefined);
    delete process.env[apiKeyEnv];
    assert.equal(lastLimits(p), undefined);
  } finally {
    if (prior === undefined) delete process.env[apiKeyEnv];
    else process.env[apiKeyEnv] = prior;
  }
});

test("F269 /usage preserves known token subtotals across a parallel retry, interrupted response and restart", async (t) => {
  const { home, cwd, ui, ledger } = fixture(t);
  let release!: () => void;
  const together = new Promise<void>((resolve) => (release = resolve));
  let attempts = 0;
  const p = await loopback(t, async (req, res) => {
    let bytes = "";
    for await (const chunk of req) bytes += chunk;
    const { model } = JSON.parse(bytes);
    const index = ++attempts;
    if (index === 2) release();
    await together;
    if (model === "complete" && index <= 2) {
      res.writeHead(429, { "retry-after": "0" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n');
    if (model === "lost") {
      res.end();
      return;
    }
    const usage =
      model === "complete"
        ? {
            prompt_tokens: 100,
            completion_tokens: 10,
            prompt_tokens_details: {
              cached_tokens: 20,
              cache_write_tokens: 30,
            },
            completion_tokens_details: { reasoning_tokens: 3 },
          }
        : {
            prompt_tokens: 8,
            completion_tokens: 1,
            prompt_tokens_details: { cached_tokens: 0 },
          };
    res.end(
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: ' +
        JSON.stringify({ choices: [], usage }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  p.tariff = { currency: "USD", input: 2, cached: 1, cacheWrite: 5, output: 4 };
  const a = new Store(cwd, home),
    b = new Store(cwd, home);
  const primary = a.create("demo").id,
    branch = a.fork(primary).id;
  a.close();
  const writer = new Store(cwd, home);
  try {
    writer.resume(primary);
    b.resume(branch);
    const probe = (db: Store, id: string, model: string) =>
      meteredProbe(db, id, "same", { ...p, model }, AbortSignal.timeout(10000));
    await Promise.all([
      probe(writer, primary, "complete"),
      assert.rejects(probe(b, branch, "lost")),
    ]);
    await probe(writer, primary, "partial");
  } finally {
    release();
    writer.close();
    b.close();
  }
  const original = ledger();
  assert.equal(attempts, 4);
  assert.equal(original.length, 3);
  const hold = original.find((x) => x.pending)!;
  assert.equal(hold.meta.model, "lost");
  assert.equal(hold.actual, null);
  assert.equal(hold.cost, null);
  assert.equal(
    hold.reserved,
    5 * hold.estimate.input + 4 * hold.estimate.output,
  );
  const costs = original.filter((x) => !x.pending).map((x) => x.cost);
  assert.deepEqual(costs, [50 * 2 + 20 * 1 + 30 * 5 + 10 * 4, 8 * 5 + 4]);
  const reports = (await ui(["/usage", "/usage"], branch)).filter(
    (x) => "tokenReports" in x,
  );
  assert.equal(reports.length, 2);
  const [usage, again] = reports;
  assert.deepEqual(again, usage);
  assert.deepEqual(ledger(), original);
  assert.equal(usage.calls, 3);
  assert.equal(usage.httpAttempts, attempts);
  assert.equal(usage.retries, 1);
  assert.equal(usage.pending, 1);
  assert.equal(usage.errors, 1);
  assert.equal(usage.tokenReports, 2);
  assert.equal(usage.input, null);
  assert.equal(usage.reasoning, null);
  assert.deepEqual(usage.byCurrency, {
    USD: { spentMicros: 354, reservedMicros: hold.reserved },
  });
  assert.deepEqual(usage.knownTokens, {
    input: 108,
    output: 11,
    cached: 20,
    cacheWrite: 30,
    reasoning: 3,
  });
  assert.deepEqual(usage.missingTokenReports, {
    input: 1,
    output: 1,
    cached: 1,
    cacheWrite: 2,
    reasoning: 2,
  });
  assert.deepEqual(usage.pendingEstimate, hold.estimate);
  assert.equal(usage.conservativeCharges, 1);
  assert.equal(usage.unclassifiedInput, 8);
  assert.match(usage.costSource, /estimate/);
  assert.equal(attempts, 4);
});

test("F269 F273 hard exit during an accepted retry leaves one unresolved receipt on restart", async (t) => {
  const { home, cwd, start, ui, ledger } = fixture(t);
  let posts = 0;
  const p = await loopback(t, async (req, res) => {
    for await (const _ of req) {
    }
    if (++posts === 1) {
      res.writeHead(429, { "retry-after": "0" });
      res.end();
      return;
    }
    // Keep the accepted stream open without sending a final receipt.
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',
    );
  });
  const config = new Config(home, cwd);
  config.trust(true);
  config.save("fixture", {
    ...p,
    tariff: { currency: "USD", input: 1, output: 2 },
  });
  const child = start([
    "exec",
    "--json",
    "--profile",
    "fixture",
    "--mode",
    "ask",
    "--permissions",
    "read-only",
    "--send",
    "prompt",
    "ping",
  ]);
  const closed = once(child, "close");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text) => (errors += text));
  child.stdout.resume();
  child.stdin.end();
  try {
    const deadline = AbortSignal.timeout(15000);
    // Kill only after the actual HTTP 200 has reached the ledger projection.
    while (posts < 2 || ledger()[0].meta.httpAttempts !== 2) {
      assert.equal(child.exitCode, null, errors);
      await delay(30, undefined, { signal: deadline });
    }
    assert.ok(child.kill("SIGKILL"));
  } finally {
    if (!child.killed) child.kill();
    await closed;
  }
  const raw = ledger();
  assert.equal(raw.length, 1);
  const [lost] = raw;
  assert.equal(lost.meta.completed, undefined);
  assert.equal(lost.actual, null);
  assert.equal(lost.cost, null);
  assert.ok(lost.pending && lost.reserved !== null && lost.reserved > 0);
  const reports = await ui(
    ["/usage", "/stats model", "/stats http"],
    lost.session,
  );
  const http = reports.find((r) => "logicalCalls" in r);
  assert.deepEqual(
    http.latest.map((x: any) => [x.status, x.state, x.costMicros]),
    [
      [429, "http-error", 0],
      [200, "unconfirmed", null],
    ],
  );
  for (const row of [
    reports.find((r) => "tokenReports" in r),
    reports.find((r) => r.group === "model").rows[0],
  ]) {
    assert.equal(row.calls, 1);
    assert.equal(row.httpAttempts, 2);
    assert.equal(row.inferredHttpAttempts, 0);
    assert.equal(row.pending, 1);
    assert.equal(row.unknownOutcomes, 1);
    assert.equal(row.errors, 0);
    assert.equal(row.retries, 1);
    assert.equal(row.knownTokens.input, null);
    assert.deepEqual(row.byCurrency.USD, {
      spentMicros: 0,
      reservedMicros: lost.reserved,
    });
  }
  assert.deepEqual(ledger(), raw);
  assert.equal(posts, 2);
});

test("F273 /stats matches SQLite receipts across UTC months, sessions, workers, models and currencies", async (t) => {
  const { home, cwd, ui, ledger } = fixture(t);
  const db = new Store(cwd, home);
  const primary = db.create("demo").id,
    linked = db.fork(primary).id,
    independent = db.create("demo").id;
  const timestamp = t.mock.method(Date, "now", () =>
    Date.parse("2026-04-30T23:59:59Z"),
  );
  const estimate = { input: 100, output: 20 },
    tariff = { currency: "USD", input: 2, output: 3 };
  const original = {
    taskId: "a",
    teamId: "red",
    agentId: "worker",
    role: "review",
    model: "first",
  };
  const other = {
    taskId: "b",
    teamId: "blue",
    agentId: "lead",
    role: "plan",
    model: "second",
  };
  try {
    db.settle(
      db.reserve(primary, "demo", estimate, tariff, undefined, original),
      { input: 40, output: 5, cached: 0, reasoning: 2 },
      { completed: true, httpAttempts: 2 },
    );
    const lost = db.reserve(
      linked,
      "demo",
      estimate,
      { ...tariff, currency: "EUR" },
      undefined,
      original,
    );
    db.markChargeUnknown(linked, lost, { completed: false, httpAttempts: 2 });
    timestamp.mock.mockImplementation(() => Date.parse("2026-05-01T00:00:01Z"));
    db.settle(
      db.reserve(independent, "demo", estimate, undefined, undefined, other),
      { input: 8, output: 1 },
      { completed: true, retries: 1 }, // Legacy adapter without the HTTP projection.
    );
    // A surviving reservation without even a transport intent.
    db.reserve(independent, "demo", estimate, undefined, undefined, other);
    db.settle(
      db.reserve(independent, "demo", estimate, undefined, undefined, other),
      { input: 0, output: 0 },
      { completed: false, rejected: true, httpAttempts: 0 },
    );
    const manual = db.reserve(
      linked,
      "demo",
      estimate,
      { ...tariff, currency: "EUR" },
      undefined,
      { ...other, model: "first" },
    );
    db.markChargeUnknown(linked, manual, { completed: false, httpAttempts: 1 });
    db.reconcileCharge(
      linked,
      manual,
      { input: 10, output: 2, cacheWrite: 3 },
      "PRIVATE_RECEIPT",
    );
    // Simulate exit after a retry intent. No confirmation of a second dispatch.
    const interrupted = db.reserve(
      primary,
      "demo",
      estimate,
      tariff,
      undefined,
      { ...original, model: "second" },
    );
    const intent = {
      request: "in-flight",
      charge: interrupted,
      kind: "generation" as const,
      model: "second",
      started: Date.now(),
    };
    db.recordHttp(primary, {
      ...intent,
      number: 1,
      result: "headers",
      status: 429,
      time: Date.now(),
    });
    db.recordHttp(primary, { ...intent, number: 2, result: "intent" });
    // An erased, unrelated account retains only the project-level amount.
    const erased = db.create("demo").id;
    db.settle(db.reserve(erased, "demo", estimate, tariff, undefined, other), {
      input: 3,
      output: 2,
    });
    db.forget(erased);
  } finally {
    timestamp.mock.restore();
    db.close();
  }
  const raw = ledger();
  assert.equal(raw.length, 7);
  const groups = [
    "project",
    "month",
    "session",
    "taskId",
    "teamId",
    "agentId",
    "role",
    "model",
  ];
  const reports = await ui(
    [...groups.map((key) => "/stats " + key), "/usage"],
    primary,
  );
  assert.doesNotMatch(JSON.stringify(reports), /PRIVATE_RECEIPT/);
  assert.deepEqual(ledger(), raw);
  function check(report: any, rows: typeof raw) {
    const observed = (r: (typeof raw)[number]) => r.meta.httpAttempts ?? 0;
    const inferred = (r: (typeof raw)[number]) =>
      r.meta.retries === 1 ? 2 : 0;
    const retries = (r: (typeof raw)[number]) =>
      observed(r) === 2 || inferred(r) === 2;
    assert.equal(report.calls, rows.length);
    assert.equal(report.rejected, rows.filter((r) => r.meta.rejected).length);
    assert.equal(report.pending, rows.filter((r) => r.pending).length);
    assert.equal(
      report.errors,
      rows.filter((r) => r.meta.completed === false).length,
    );
    assert.equal(
      report.unknownOutcomes,
      rows.filter((r) => r.meta.completed === undefined).length,
    );
    assert.equal(
      report.manualReports,
      rows.filter((r) => r.meta.manual).length,
    );
    assert.equal(
      report.httpAttempts,
      rows.reduce((n, r) => n + observed(r) + inferred(r), 0),
    );
    assert.equal(
      report.inferredHttpAttempts,
      rows.reduce((n, r) => n + inferred(r), 0),
    );
    assert.equal(report.retries, rows.filter(retries).length);
    assert.equal(
      report.unpriced,
      rows.filter((r) => r.currency === null).length,
    );
    const money: Record<
      string,
      { spentMicros: number; reservedMicros: number }
    > = {};
    for (const r of rows) {
      if (!r.currency) continue;
      const m = (money[String(r.currency)] ??= {
        spentMicros: 0,
        reservedMicros: 0,
      });
      if (r.pending) {
        assert.equal(r.cost, null);
        assert.notEqual(r.reserved, null);
        m.reservedMicros += r.reserved!;
      } else {
        assert.notEqual(r.cost, null);
        m.spentMicros += r.cost!;
      }
    }
    assert.deepEqual(report.byCurrency, money);
    const currencies = new Set(rows.map((r) => r.currency ?? "[unpriced]"));
    if (currencies.size > 1)
      for (const key of currencies) {
        const subset = rows.filter((r) => (r.currency ?? "[unpriced]") === key);
        const group = report.activityByCurrency[String(key)];
        assert.equal(group.calls, subset.length);
        assert.equal(group.retries, subset.filter(retries).length);
        assert.equal(
          group.errors,
          subset.filter((r) => r.meta.completed === false).length,
        );
        assert.equal(group.pending, subset.filter((r) => r.pending).length);
        assert.equal(
          group.unknownOutcomes,
          subset.filter((r) => r.meta.completed === undefined).length,
        );
      }
    for (const field of [
      "input",
      "output",
      "cached",
      "cacheWrite",
      "reasoning",
    ]) {
      const values = rows.flatMap((r) =>
        r.actual?.[field] === undefined ? [] : [r.actual[field]],
      );
      const sum = values.reduce((a, b) => a + b, 0);
      assert.equal(report[field], values.length === rows.length ? sum : null);
      assert.equal(report.knownTokens[field], values.length ? sum : null);
      assert.equal(
        report.missingTokenReports[field],
        rows.length - values.length,
      );
    }
  }
  const usage = reports.find((r) => "tokenReports" in r);
  check(
    usage,
    raw.filter((r) => r.session !== independent),
  );
  for (const key of groups) {
    const result = reports.find((r) => r.group === key);
    assert.ok(result, key);
    if (key === "project") {
      check(result.receiptTotals, raw);
      assert.deepEqual(
        result.rows.map((r: any) => [
          r.currency,
          r.spentMicros,
          r.reservedMicros,
          r.anonymizedCalls,
        ]),
        [
          [null, null, null, 0],
          ["EUR", 26, 260, 0],
          ["USD", 107, 260, 1],
        ],
      );
      continue;
    }
    const byLabel = new Map<string, typeof raw>();
    for (const r of raw) {
      const label =
        key === "session"
          ? r.session
          : key === "month"
            ? new Date(r.started).toISOString().slice(0, 7)
            : r.meta[key];
      byLabel.set(label, [...(byLabel.get(label) ?? []), r]);
    }
    assert.equal(result.rows.length, byLabel.size);
    for (const [label, items] of byLabel)
      check(
        result.rows.find((r: any) => r.label === label),
        items,
      );
  }
});
