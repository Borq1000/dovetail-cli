import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";
import { DovetailClient, type TeamJob, type TeamPlan } from "../src/sdk.js";

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-team-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(base, "state"),
    projects = {
      a: join(base, "A"),
      b: join(base, "Б"),
      nested: join(base, "A", "nested"),
      untrusted: join(base, "locked"),
    };
  for (const dir of [home, ...Object.values(projects)])
    mkdirSync(dir, { mode: 0o700 });
  for (const dir of [projects.a, projects.b, projects.nested])
    new Config(home, dir).trust(true);
  const client = new DovetailClient({
    projects,
    home,
    budget: { currency: "USD", maxMicros: 2000 },
  });
  const demo = (project: "a" | "b"): TeamJob => ({
    id: project,
    project,
    task: "demo",
    mode: "build",
    permissions: "workspace",
    verify: ({ result }) => {
      const rates = JSON.parse(
        readFileSync(join(projects[project], "dovetail-demo.json"), "utf8"),
      ).rates;
      return (
        rates.student === 10 &&
        rates.standard === 15 &&
        result.checks.some((c) => c.exitCode === 0)
      );
    },
  });
  const audit: TeamJob = {
    id: "audit",
    project: "a",
    task: "Inspect",
    mode: "review",
    after: ["a", "b"],
    verify: ({ answer }) => answer.includes("Демо без модели"),
  };
  const plan: TeamPlan = {
    parallelism: 2,
    maxMicros: 0,
    timeoutMs: 30000,
    jobs: [demo("a"), demo("b"), audit],
  };
  return { projects, home, client, plan, demo, audit };
}

test("F299 two real CLI workers, ordered verification, no model data forwarded, project lock", async (t) => {
  const { client, plan } = fixture(t);
  const started: string[] = [],
    finished: string[] = [];
  const running = client.runTeam({
    ...plan,
    onEvent(id, e) {
      if (e.type === "run.started") started.push(id);
      if (e.type === "run.finished") finished.push(id);
      if (e.type === "message.user" && id === "audit")
        assert.equal(e.data.content, "Inspect");
    },
  });
  await assert.rejects(client.exec({ project: "b", task: "hi" }), /active/);
  const outcome = await running;
  assert.equal(
    outcome.ok,
    true,
    JSON.stringify(outcome.jobs.map((x) => [x.id, x.state, x.result?.code])),
  );
  assert.deepEqual(started.slice(0, 2).sort(), ["a", "b"]);
  assert.equal(started.at(-1), "audit");
  assert.equal(finished.at(-1), "audit");
  assert.equal(new Set(outcome.jobs.map((j) => j.result?.sessionId)).size, 3);
  assert.equal(client.availableMicros, 2000);
});

test("F299 failing external verification blocks dependents, independent jobs survive, cancellation scopes", async (t) => {
  const { client, plan, demo, audit } = fixture(t);
  const go = {
    ...plan,
    jobs: [{ ...demo("a"), verify: () => false }, demo("b"), audit],
  };
  const report = await client.runTeam(go);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.jobs.map((x) => x.state),
    ["unverified", "verified", "skipped"],
  );
  assert.equal(report.jobs[0].result?.code, 0);
  const stop = new AbortController();
  const second = await client.runTeam({
    ...plan,
    jobs: [{ ...demo("a"), signal: stop.signal }, demo("b"), audit],
    onEvent(id) {
      if (id === "a") stop.abort();
    },
  });
  assert.deepEqual(
    second.jobs.map((x) => x.state),
    ["cancelled", "verified", "skipped"],
  );
});

test("F299 preflight refuses invalid dependencies, unauthorized transmission, overlap and oversized resources before any writes", async (t) => {
  const { client, plan, projects, demo, audit } = fixture(t);
  for (const mutation of [
    { jobs: [demo("a"), { ...audit, after: ["audit"] }] },
    { jobs: [demo("a"), { ...audit, project: "nested", after: [] }] },
    { jobs: [demo("a"), { ...audit, project: "untrusted", after: [] }] },
    { jobs: [demo("a"), { ...demo("b"), profile: "nonlocal" }] },
    { jobs: [demo("a"), { ...demo("b"), verify: undefined }] },
    { jobs: [demo("a"), { ...demo("b"), task: "" }] },
    { jobs: [demo("a"), { ...audit, after: [], permissions: "workspace" }] },
    { jobs: [demo("a"), demo("a")] },
    { jobs: [demo("a"), { ...demo("b"), limits: { actions: 0 } }] },
    { parallelism: 8 },
    { timeoutMs: 0 },
    { maxMicros: 10000 },
  ])
    await assert.rejects(client.runTeam({ ...plan, ...mutation } as TeamPlan));
  assert.equal(client.availableMicros, 2000);
  assert.equal(existsSync(join(projects.a, "dovetail-demo.json")), false);
});

test("F299 stale proof invalidates dependent releases and verifier exceptions never report success", async (t) => {
  const { client, projects, plan, demo, audit } = fixture(t);
  const out = await client.runTeam({
    ...plan,
    parallelism: 1,
    onEvent(id, e) {
      if (id === "b" && e.type === "run.started")
        writeFileSync(join(projects.a, "dovetail-demo.json"), "{}");
    },
  });
  assert.equal(out.ok, false);
  assert.deepEqual(
    out.jobs.map((x) => x.state),
    ["stale", "verified", "skipped"],
  );
  const failed = await client.runTeam({
    ...plan,
    jobs: [
      {
        ...audit,
        after: [],
        verify() {
          throw Error("hidden marker");
        },
      },
    ],
  });
  assert.equal(failed.jobs[0].state, "unverified");
  assert.doesNotMatch(JSON.stringify(failed), /hidden marker/);
  const aborted = await client.runTeam({
    ...plan,
    signal: AbortSignal.abort(),
    jobs: [demo("b")],
  });
  assert.equal(aborted.jobs[0].state, "cancelled");
});

import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";

test("F299 independent loopback requests overlap, respect the total cap, and never retry", async (t) => {
  const { home, projects } = fixture(t);
  const client = new DovetailClient({
    projects,
    home,
    budget: { currency: "USD", maxMicros: 20000 },
  });
  let calls = 0;
  const pending: ServerResponse[] = [];
  const server = createServer((req, res) => {
    req.resume();
    calls++;
    pending.push(res);
    if (pending.length === 2)
      for (const item of pending) {
        item.writeHead(200, { "content-type": "application/json" });
        item.end(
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
      }
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseURL =
    "http://127.0.0.1:" + (server.address() as { port: number }).port + "/v1";
  const meta = { baseURL, protocol: "chat-completions", model: "sdk-local" };
  const profile = {
    ...meta,
    provider: "custom",
    capabilities: {
      streaming: "no",
      tools: "no",
      maxOutputTokens: 128,
      contextTokens: 32768,
    },
    tariff: {
      currency: "USD",
      input: 1,
      output: 1,
      source: "offline contract",
      version: "1",
      ceiling: {
        ...meta,
        maxRequestMicros: 10000,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      },
    },
  };
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "local",
      profiles: { local: profile },
    }),
  );
  const jobs: TeamJob[] = ["a", "b"].map((project) => ({
    project,
    id: project,
    task: "Return OK",
    profile: "local",
    consent: { baseURL, model: meta.model, scope: "prompt", maxMicros: 10000 },
    verify: ({ answer }) => answer === "OK",
  }));
  const plan: TeamPlan = {
    jobs,
    maxMicros: 19999,
    timeoutMs: 10000,
    parallelism: 2,
  };
  await assert.rejects(client.runTeam(plan), /budget/);
  assert.equal(calls, 0);
  assert.equal(client.availableMicros, 20000);
  const out = await client.runTeam({ ...plan, maxMicros: 20000 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(calls, 2);
  assert.equal(client.availableMicros, 0);
});

test("F299 no revived trust after regrant, observer timeout and rejected observer stop only the affected scope", async (t) => {
  const { client, projects, home, demo, plan } = fixture(t);
  const policy = new Config(home, projects.b);
  const report = await client.runTeam({
    ...plan,
    parallelism: 1,
    onEvent(id, e) {
      if (id === "a" && e.type === "run.started") {
        policy.trust(false);
        policy.trust(true);
      }
    },
  });
  assert.deepEqual(
    report.jobs.map((x) => x.state),
    ["verified", "blocked", "skipped"],
  );
  assert.equal(existsSync(join(projects.b, "dovetail-demo.json")), false);
  const interrupted = await client.runTeam({
    ...plan,
    jobs: [demo("b")],
    timeoutMs: 800,
    onEvent: () => new Promise<void>(() => {}),
  });
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.jobs[0].state, "cancelled");
  const failed = await client.runTeam({
    ...plan,
    jobs: [demo("a")],
    onEvent: async () => {
      throw Error("private marker");
    },
  });
  assert.equal(failed.jobs[0].state, "unknown");
  assert.doesNotMatch(JSON.stringify(failed), /private marker/);
});
