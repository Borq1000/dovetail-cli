import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

async function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), "dt-cost-"));
  const home = join(temp, "state");
  const cwd = join(temp, "project");
  mkdirSync(cwd);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    COMSPEC: process.env.COMSPEC,
    PATHEXT: process.env.PATHEXT,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    HOME: temp,
    USERPROFILE: temp,
    DOVETAIL_HOME: home,
    NO_COLOR: "1",
  };
  function start(args: string[]) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env,
      windowsHide: true,
      timeout: 45000,
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const closed = once(child, "close");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await closed;
      }
    });
    return {
      async ready() {
        while (!stdout.includes("/doctor --probe")) {
          const done = await Promise.race([
            once(child.stdout, "data").then(() => false),
            closed.then(() => true),
          ]);
          assert.ok(!done, stderr + stdout);
        }
      },
      async finish(input = "", code = 0) {
        child.stdin.end(input);
        assert.equal((await closed)[0], code, stderr + stdout);
        return stdout;
      },
    };
  }
  const posts: Record<string, unknown>[] = [];
  let releasePair!: () => void;
  const pairReady = new Promise<void>((resolve) => (releasePair = resolve));
  const server = createServer(async (req, res) => {
    let bytes = "";
    for await (const chunk of req) bytes += chunk;
    const body = JSON.parse(bytes);
    posts.push(body);
    const model = body.model;
    if (model === "unavailable") {
      res.writeHead(401);
      res.end("DO_NOT_CAPTURE");
      return;
    }
    if (model === "stalled") return;
    if (model === "truncated") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',
      );
      return;
    }
    if (posts.filter((p) => p.model === model).length === 1) {
      // Neither process may finish its first request before both arrive.
      if (model === "alpha" || model === "beta") {
        if (posts.length === 2) releasePair();
        await pairReady;
      }
      res.writeHead(429, {
        "retry-after": model === "slow" ? "2" : "0",
        "x-ratelimit-remaining-requests": "0",
      });
      res.end();
      return;
    }
    if (model === "broken") {
      res.writeHead(503);
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.setHeader("x-ratelimit-remaining-requests", "7");
    res.end(
      JSON.stringify({
        choices: [
          { message: { content: "reply-" + model }, finish_reason: "stop" },
        ],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 30 },
          completion_tokens_details: { reasoning_tokens: 3 },
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    releasePair();
    server.closeAllConnections();
    server.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseURL = "http://127.0.0.1:" + addr.port;
  await start(["trust", "--root", "."]).finish();
  function profile(model: string) {
    const target = {
      protocol: "chat-completions",
      model,
      baseURL,
    };
    return {
      ...target,
      provider: "custom",
      timeoutMs: model === "slow" || model === "stalled" ? 1500 : 15000,
      capabilities: {
        tools: "no",
        streaming: model === "truncated" ? "yes" : "no",
        ...(model === "alpha" ? { effort: ["low", "medium"] } : {}),
      },
      tariff: {
        currency: "USD",
        input: 2,
        cached: 1,
        output: 4,
        source: "fixture",
        version: "1",
        ceiling: {
          ...target,
          maxRequestMicros: 100000,
          expiresAt: "2099-01-01T00:00:00Z",
        },
      },
    };
  }
  const path = join(home, "profiles.json");
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      defaultProfile: "alpha",
      profiles: Object.fromEntries(
        [
          "alpha",
          "beta",
          "slow",
          "broken",
          "unavailable",
          "stalled",
          "truncated",
        ].map((id) => [id, profile(id)]),
      ),
    }),
    { mode: 0o600 },
  );
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const ui = (id: string) => start(["--plain", "--profile", id]);
  async function exec(id: string, code = 0) {
    const out = await start([
      "exec",
      "--json",
      "--profile",
      id,
      "--mode",
      "ask",
      "--permissions",
      "read-only",
      "--send",
      "prompt",
      "--strict-budget",
      "--max-cost",
      "0.1",
      "--currency",
      "USD",
      "ping-" + id,
    ]).finish("", code);
    return out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  return { start, ui, read, exec, posts };
}

test("F079 concurrent CLI favorite edits preserve both profiles, request options and default", async (t) => {
  const { ui, read, exec, posts } = await fixture(t);
  const a = ui("alpha"),
    b = ui("beta");
  await Promise.all([a.ready(), b.ready()]);
  await a.finish("/profile favorite on\n/effort medium\n/exit\n");
  await b.finish("/profile favorite on\n/exit\n");
  assert.equal(read().profiles.alpha.favorite, true);
  assert.equal(read().profiles.beta.favorite, true);
  assert.equal(read().defaultProfile, "alpha");
  const listing = await ui("beta").finish("/models favorites\n/exit\n");
  for (const id of ["alpha", "beta"])
    assert.ok(listing.includes('"id": "' + id + '"'), listing);
  assert.equal(posts.length, 0);
  const replies = await Promise.all([exec("alpha"), exec("beta")]);
  for (const [i, id] of ["alpha", "beta"].entries()) {
    const pair = posts.filter((p) => p.model === id);
    assert.equal(pair.length, 2);
    assert.deepEqual(pair[0], pair[1]);
    assert.equal(
      pair[0].reasoning_effort,
      id === "alpha" ? "medium" : undefined,
    );
    assert.ok(!("favorite" in pair[0]));
    assert.equal(
      replies[i].find((e) => e.type === "message.assistant")?.data.content,
      "reply-" + id,
    );
    const { budget, usage } = replies[i].at(-1).data;
    assert.equal(budget.spentMicros, 250);
    assert.equal(budget.remainingMicros, 99750);
    assert.equal(usage.input, 120);
    assert.equal(usage.output, 10);
    assert.equal(usage.cached, 30);
    assert.equal(usage.reasoning, 3);
    assert.equal(usage.cacheWrite, null);
    assert.equal(usage.retries, 1);
    assert.equal(usage.httpAttempts, 2);
  }
  await ui("alpha").finish("/profile favorite off\n/exit\n");
  const after = await ui("beta").finish("/models favorites\n/exit\n");
  assert.doesNotMatch(after, /"id": "alpha"/);
  assert.match(after, /"id": "beta"/);
  assert.equal(posts.length, 4);
});

test("F079 stale CLI cannot silently revert a newer change to the same profile", async (t) => {
  const { ui, read, posts } = await fixture(t);
  const stale = ui("alpha");
  await stale.ready();
  await ui("alpha").finish("/effort medium\n/exit\n");
  const out = await stale.finish("/profile favorite on\n/exit\n");
  assert.equal(read().profiles.alpha.effort, "medium");
  assert.match(out, /Profile changed/);
  assert.equal(posts.length, 0);
});

test("F270 F271 HTTP 429 timeout before retry leaves no phantom hold", async (t) => {
  const { exec, posts } = await fixture(t);
  const events = await exec("slow", 5);
  assert.equal(posts.length, 1);
  const { budget, usage } = events.at(-1).data;
  assert.equal(usage.pending, 0);
  assert.equal(usage.httpAttempts, 1);
  assert.equal(usage.retries, 0);
  assert.equal(budget.spentMicros, 0);
  assert.equal(budget.reservedMicros, 0);
  assert.equal(budget.remainingMicros, 100000);
});

test("F270 F271 429 then uncertain POST keeps exactly one hold and two HTTP attempts after restart", async (t) => {
  const { exec, posts, start } = await fixture(t);
  const events = await exec("broken", 5);
  assert.equal(posts.length, 2);
  const { budget, usage } = events.at(-1).data;
  assert.equal(usage.pending, 1);
  assert.equal(usage.httpAttempts, 2);
  assert.equal(usage.retries, 1);
  assert.equal(usage.input, null);
  assert.equal(usage.output, null);
  assert.equal(budget.reservedMicros, 100000);
  assert.equal(budget.remainingMicros, 0);
  const id = events.find((e) => e.type === "usage.unknown")?.data.chargeId;
  assert.ok(id);
  const resume = () => start(["resume", events[0].sessionId, "--plain"]);
  const out = await resume().finish(
    "/cost\n/cost reconcile " + id + " 120 10 30 3 -\n/limits 2 3 4\n/exit\n",
  );
  assert.ok(out.includes(id));
  assert.match(out, /Reconciliation requires interactive confirmation/);
  const again = await resume().finish(
    "/limits\n/usage\n/cost\n/stats http\n/exit\n",
  );
  for (const field of [
    '"logicalCalls": 1',
    '"generation": 2',
    '"status": 429',
    '"costMicros": 0',
    '"status": 503',
    '"costMicros": null',
    '"state": "http-error"',
    '"maxSteps": 2',
    '"maxActions": 3',
    '"timeoutMs": 240000',
    '"lastProviderRateLimits": "unknown"',
    '"providerBalance": "unknown"',
    '"retries": 1',
    '"pending": 1',
    '"reservedMicros": 100000',
    '"actual": null',
  ])
    assert.ok(again.includes(field), field + " " + again);
  assert.equal(posts.length, 2);
});

test("F265 per-model refusal, timeout and missing stream terminator survive real CLI restart", async (t) => {
  const { exec, posts, start } = await fixture(t);
  for (const [model, state, status] of [
    ["unavailable", "http-error", 401],
    ["stalled", "timeout", undefined],
    ["truncated", "incomplete", 200],
  ] as const) {
    const events = await exec(model, 5);
    const { budget } = events.at(-1).data;
    assert.equal(budget.reservedMicros, model === "unavailable" ? 0 : 100000);
    const report = await start([
      "resume",
      events[0].sessionId,
      "--plain",
    ]).finish("/stats http\n/exit\n");
    for (const text of [
      '"logicalCalls": 1',
      '"generation": 1',
      '"request": "',
      '"started": ',
      '"time": ',
      '"model": "' + model + '"',
      '"state": "' + state + '"',
      model === "unavailable" ? '"costMicros": 0' : '"reservedMicros": 100000',
    ]) {
      assert.ok(report.includes(text), text + " missing in " + report);
    }
    if (status) assert.ok(report.includes('"status": ' + status));
    assert.doesNotMatch(report, /DO_NOT_CAPTURE/);
  }
  assert.equal(posts.length, 3);
});
