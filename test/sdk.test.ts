import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Config } from "../src/config.js";
import { DovetailClient, ExecProtocol } from "../src/sdk.js";

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "sdk-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(base, "state");
  const projects = {
    a: join(base, "A"),
    b: join(base, "Б"),
    denied: join(base, "denied"),
  };
  for (const dir of [home, ...Object.values(projects)])
    mkdirSync(dir, { mode: 0o700 });
  for (const root of [projects.a, projects.b])
    new Config(home, root).trust(true);
  return { home, projects, client: new DovetailClient({ home, projects }) };
}
test("SDK launches per-project isolated JSONL sessions. Untrusted roots remain denied", async (t) => {
  const { client, projects } = fixture(t);
  const prompt = "--permissions workspace\nпривет 漢🚀";
  const lines: string[] = [];
  const [a, b] = await Promise.all([
    client.exec({
      project: "a",
      task: prompt,
      onEvent: (e) => {
        if (e.type === "message.user") lines.push(String(e.data.content));
      },
    }),
    client.exec({ project: "b", task: "plan", mode: "plan" }),
  ]);
  assert.equal(a.code, 0);
  assert.equal(b.code, 0);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.deepEqual(lines, [prompt]);
  assert.equal(existsSync(join(projects.a, "dovetail-demo.json")), false);
  const denied = await client.exec({ project: "denied", task: "hello" });
  assert.equal(denied.code, 3);
  await assert.rejects(
    client.exec({ project: "unknown", task: "hi" }),
    /project/,
  );
});
test("SDK cancellation does not fabricate a verified result", async (t) => {
  const { client } = fixture(t);
  const signal = AbortSignal.abort();
  await assert.rejects(client.exec({ project: "a", task: "hello", signal }), {
    name: "AbortError",
  });
  const controller = new AbortController();
  const running = client.exec({
    project: "a",
    task: "hello",
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });
});
test("SDK refuses silent profile transfer, unpriced profiles, mismatches and injected arguments", async (t) => {
  const { client, home, projects } = fixture(t);
  const opts = { project: "a", task: "hello", profile: "cloud" };
  const consent = {
    baseURL: "https://example.invalid/v1",
    model: "m",
    scope: "prompt" as const,
    maxMicros: 10000,
  };
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "cloud",
      profiles: {
        cloud: {
          provider: "custom",
          protocol: "chat-completions",
          baseURL: consent.baseURL,
          model: "m",
        },
      },
    }),
  );
  await assert.rejects(client.exec(opts), /consent/);
  await assert.rejects(client.exec({ ...opts, consent }), /budget/);
  const enabled = new DovetailClient({
    home,
    projects,
    budget: { currency: "USD", maxMicros: 20000 },
  });
  await assert.rejects(
    enabled.exec({ ...opts, consent: { ...consent, model: "other" } }),
    /recipient/,
  );
  await assert.rejects(enabled.exec({ ...opts, consent }), /ceiling/);
  await assert.rejects(
    client.exec({ ...opts, permissions: "--send=workspace" as "workspace" }),
  );
  assert.equal(enabled.availableMicros, 20000);
  assert.equal((await client.exec({ project: "a", task: "hi" })).code, 0);
});
test("SDK rejects malformed, mixed, partial and duplicate event streams", () => {
  const id = randomUUID(),
    turnId = randomUUID();
  const event = (seq: number, type: string, data: object) =>
    JSON.stringify({
      v: 1,
      seq,
      type,
      time: new Date().toISOString(),
      sessionId: id,
      turnId,
      data,
    });
  const started = event(1, "run.started", {
    root: process.cwd(),
    mode: "plan",
    profile: "demo",
    permission: "read-only",
  });
  const complete = event(2, "run.finished", {
    code: 0,
    status: "completed",
    paths: [],
    checks: [],
    usage: { calls: 0 },
    next: "ok",
  });
  for (const batch of [
    [""],
    ["{"],
    [started, started],
    [started],
    [complete],
    [started, complete, complete],
    [started, complete.replace(turnId, randomUUID())],
    [started, complete.replace(id, randomUUID())],
    [started, event(2, "run.finished", { status: "completed" })],
    [started, event(2, "message.user", { content: 12 })],
    [
      started,
      event(2, "strategy.pivot", {
        stepId: "a",
        repeated: "read_file",
        alternatives: ["read_file"],
      }),
    ],
    [
      started,
      event(2, "strategy.pivot", {
        stepId: "a",
        repeated: "read_file",
        alternatives: [false],
      }),
    ],
    [started, event(2, "unknown", {})],
    [started, complete.replace('"code":0', '"code":6')],
    [started, complete.replace('"paths":[]', '"paths":[false]')],
    [started, complete.replace('"v":1', '"v":9')],
  ])
    assert.throws(() => {
      const decoder = new ExecProtocol();
      for (const line of batch) decoder.push(line);
      decoder.finish(0);
    });
  const decoder = new ExecProtocol();
  decoder.push(started);
  decoder.push(complete);
  assert.throws(() => decoder.finish(6));
  assert.equal(decoder.finish(0).code, 0);
});

test("SDK real tool events and read-only enforcement", async (t) => {
  const { client, projects } = fixture(t);
  const blocked = await client.exec({
    project: "a",
    mode: "build",
    task: "demo",
  });
  assert.equal(blocked.code, 3);
  const types: string[] = [];
  const verified = await client.exec({
    project: "a",
    mode: "build",
    permissions: "workspace",
    task: "demo",
    onEvent: (e) => {
      types.push(e.type);
    },
  });
  assert.equal(verified.code, 0);
  assert.ok(types.includes("tool.started") && types.includes("tool.result"));
  assert.equal(existsSync(join(projects.a, "dovetail-demo.json")), true);
  assert.equal(existsSync(join(projects.b, "dovetail-demo.json")), false);
});
test("SDK explicit keyless loopback consent binds one profile, caps concurrent allocations and never retries on cancellation", async (t) => {
  const { home, projects } = fixture(t);
  const client = new DovetailClient({
    projects,
    home,
    budget: { maxMicros: 20000, currency: "USD" },
  });
  let calls = 0;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    calls++;
    assert.equal(body.model, "sdk-local");
    assert.equal(body.messages.at(-1).content, "SDK-only");
    if (calls === 2) return;
    res.setHeader("content-type", "application/json");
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
  });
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
  const request = {
    project: "a",
    task: "SDK-only",
    profile: "local",
    consent: {
      baseURL,
      model: meta.model,
      scope: "prompt" as const,
      maxMicros: 10000,
    },
  };
  const first = client.exec(request);
  await assert.rejects(
    client.exec({
      ...request,
      project: "b",
      consent: { ...request.consent, maxMicros: 15000 },
    }),
    /budget/,
  );
  await assert.rejects(client.exec(request), /active/);
  const outcome = await first;
  assert.equal(outcome.code, 0, outcome.next);
  assert.equal(outcome.budget?.strict, true);
  assert.equal(calls, 1);
  const controller = new AbortController();
  const second = client.exec({ ...request, signal: controller.signal });
  const timeout = setTimeout(() => controller.abort(), 10000);
  server.once("request", () => setTimeout(() => controller.abort(), 50));
  try {
    await assert.rejects(second, { name: "AbortError" });
  } finally {
    clearTimeout(timeout);
  }
  assert.equal(calls, 2);
  assert.equal(client.availableMicros, 0);
  await assert.rejects(client.exec(request), /budget/);
});

test("SDK refuses nonexistent expiry dates before consuming client funds", async (t) => {
  const { home, projects } = fixture(t);
  const client = new DovetailClient({
    home,
    projects,
    budget: { currency: "USD", maxMicros: 10000 },
  });
  const target = {
    model: "local",
    baseURL: "http://127.0.0.1:1",
    protocol: "chat-completions",
  };
  const request = {
    project: "a",
    task: "short",
    profile: "local",
    consent: {
      scope: "prompt" as const,
      model: target.model,
      baseURL: target.baseURL,
      maxMicros: 10000,
    },
  };
  for (const expiresAt of [
    "2099-02-31T12:00:00Z",
    "2099-03-01T12:00:00",
    "2099-03-01T24:00:00Z",
  ]) {
    writeFileSync(
      join(home, "profiles.json"),
      JSON.stringify({
        version: 1,
        defaultProfile: "local",
        profiles: {
          local: {
            ...target,
            provider: "custom",
            tariff: {
              currency: "USD",
              input: 1,
              output: 1,
              version: "local",
              source: "fixture",
              ceiling: { ...target, maxRequestMicros: 10000, expiresAt },
            },
          },
        },
      }),
    );
    await assert.rejects(client.exec(request), /ceiling/);
    assert.equal(client.availableMicros, 10000);
  }
});
