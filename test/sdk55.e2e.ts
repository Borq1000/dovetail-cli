import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Config } from "../src/config.js";
import {
  BudgetError,
  DovetailClient,
  ExecProtocol,
  type ExecEvent,
} from "../src/sdk.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function fixture(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-sdk55-")));
  const home = join(dir, "home"),
    projects = { a: join(dir, "A"), b: join(dir, "B") };
  for (const root of [home, ...Object.values(projects)])
    mkdirSync(root, { mode: 0o700 });
  for (const root of Object.values(projects)) {
    execFileSync("git", ["init", "-q"], { cwd: root });
    new Config(home, root).trust(true);
  }
  const requests: any[] = [];
  let action: "read" | "ok" | "hold" | "reject" = "ok";
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    if (action === "hold") return;
    if (action === "reject") return res.writeHead(401).end("denied");
    const calls = action === "read";
    action = "ok";
    const message = calls
      ? {
          role: "assistant",
          tool_calls: ["a.txt", "b.txt"].map((path) => ({
            id: "read-" + path,
            type: "function",
            function: {
              name: "read_file",
              arguments: JSON.stringify({ path }),
            },
          })),
        }
      : { role: "assistant", content: "OK" };
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: calls ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 10 },
      }),
    );
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseURL = "http://127.0.0.1:" + addr.port + "/v1";
  const meta = { baseURL, protocol: "chat-completions", model: "offline" };
  const profile = {
    ...meta,
    provider: "custom",
    capabilities: {
      streaming: "no",
      tools: "yes",
      parallelTools: "yes",
      contextTokens: 65536,
      maxOutputTokens: 128,
    },
    tariff: {
      currency: "USD",
      input: 1,
      output: 1,
      source: "offline",
      version: "1",
      ceiling: {
        ...meta,
        maxRequestMicros: 10000,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    },
  };
  const save = () =>
    writeFileSync(
      join(home, "profiles.json"),
      JSON.stringify({
        version: 1,
        defaultProfile: "local",
        profiles: { local: profile },
      }),
    );
  save();
  const options = {
    project: "a",
    task: "Inspect both",
    mode: "plan" as const,
    profile: "local",
    consent: {
      baseURL,
      model: meta.model,
      scope: "workspace" as const,
      maxMicros: 20000,
    },
  };
  const client = new DovetailClient({
    projects,
    home,
    budget: { currency: "USD", maxMicros: 100000 },
  });
  const respond = (next: typeof action) => {
    action = next;
  };
  return {
    projects,
    home,
    client,
    options,
    respond,
    requests,
    server,
    save,
    profile,
  };
}

test("F298 stdin, stderr, JSONL framing and all documented exit codes without a TTY", async (t) => {
  const {
    home,
    projects: { a: root },
    respond,
    server,
  } = await fixture(t);
  const run = async (code: number, ...args: string[]) => {
    const child = spawn(
      process.execPath,
      [cli, "exec", "--json", "--profile", "demo", ...args],
      {
        cwd: root,
        env: { ...process.env, DOVETAIL_HOME: home },
        timeout: 20000,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (s) => (stdout += s));
    child.stderr!.setEncoding("utf8").on("data", (s) => (stderr += s));
    const closed = once(child, "close");
    if (code === 130) server.once("request", () => child.send("cancel"));
    child.stdin!.end("задача\n--send workspace");
    const [exit] = await closed;
    assert.equal(exit, code, stderr + stdout.slice(-700));
    assert.match(stdout, /\n$/);
    const protocol = new ExecProtocol();
    const events = stdout
      .trimEnd()
      .split("\n")
      .map((line) => protocol.push(line));
    assert.equal(events.filter((e) => e.type === "run.finished").length, 1);
    assert.equal(events.at(-1)?.type, "run.finished");
    assert.equal(protocol.finish(exit).code, code);
    if (code === 2) assert.match(stderr, /Invalid run limits/);
    if (code === 0)
      assert.equal(
        events.find((e) => e.type === "message.user")?.data.content,
        "задача\n--send workspace",
      );
    if (code === 130) assert.equal(events.at(-1)?.data.status, "cancelled");
  };
  const build = ["--mode", "build", "--permissions", "workspace"];
  await run(2, ...build, "--max-steps", "0");
  await run(3, "--mode", "build", "--permissions", "ask");
  await run(4, ...build, "--max-steps", "1");
  await run(0, ...build);
  const file = join(root, "dovetail-demo.json");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).rates.student, 10);
  writeFileSync(file, "{}");
  await run(1, ...build);
  assert.equal(readFileSync(file, "utf8"), "{}");
  const model = [...build, "--profile", "local", "--send", "workspace"];
  respond("reject");
  await run(5, ...model);
  respond("ok");
  await run(6, ...model);
  respond("hold");
  await run(130, ...model);
});

test("F300 paired reads from a real CLI are matched in order with the original call IDs", async (t) => {
  const { client, projects, options, respond, requests } = await fixture(t);
  for (const name of ["a.txt", "b.txt"])
    writeFileSync(join(projects.a, name), name);
  respond("read");
  const events: ExecEvent[] = [];
  const result = await client.exec({
    ...options,
    onEvent(e) {
      events.push(e);
    },
  });
  assert.equal(result.code, 0, result.next);
  const calls = events.filter((e) => e.type.startsWith("tool."));
  assert.deepEqual(
    calls.map((e) => e.type),
    ["tool.started", "tool.started", "tool.result", "tool.result"],
  );
  const [a, b] = calls.map((e) => e.data.callId);
  assert.notEqual(a, b);
  assert.deepEqual(
    calls.map((e) => e.data.callId),
    [a, b, a, b],
  );
  assert.equal(requests.length, 2);
  for (const invalid of [
    { name: "create_file" },
    { stepId: "other" },
    { callId: a },
  ]) {
    const decoder = new ExecProtocol();
    for (const e of events.slice(0, events.indexOf(calls[1])))
      decoder.push(JSON.stringify(e));
    assert.throws(() =>
      decoder.push(
        JSON.stringify({ ...calls[1], data: { ...calls[1].data, ...invalid } }),
      ),
    );
  }
  assert.deepEqual(
    requests[1].messages.slice(-2).map((m: any) => m.tool_call_id),
    ["read-a.txt", "read-b.txt"],
  );
  for (const invalid of [
    { callId: b },
    { name: "create_file" },
    { stepId: "other" },
  ]) {
    const decoder = new ExecProtocol();
    for (const e of events.slice(0, events.indexOf(calls[2])))
      decoder.push(JSON.stringify(e));
    assert.throws(() =>
      decoder.push(
        JSON.stringify({ ...calls[2], data: { ...calls[2].data, ...invalid } }),
      ),
    );
  }
});

test("F300 pinned continuation preserves the goal, refuses weaker criteria and stale or completed turns", async (t) => {
  const { client, projects, home } = await fixture(t);
  const spec = {
    project: "a",
    task: "Fix discounts",
    mode: "build" as const,
    permissions: "workspace" as const,
    constraints: ["Only discounts"],
  };
  const paused = await client.exec({ ...spec, limits: { steps: 2 } });
  assert.equal(paused.code, 4, paused.next);
  assert.equal(paused.status, "paused");
  assert.equal(
    JSON.parse(readFileSync(join(projects.a, "dovetail-demo.json"), "utf8"))
      .rates.student,
    15,
  );
  const resume = {
    ...spec,
    sessionId: paused.sessionId,
    turnId: paused.turnId,
  };
  await assert.rejects(
    client.resume({ ...resume, sessionId: paused.sessionId.slice(0, 8) }),
    /full/,
  );
  assert.equal((await client.resume({ ...resume, project: "b" })).code, 2);
  for (const change of [
    { task: "Different" },
    { constraints: [] },
    { permissions: "ask" as const },
  ]) {
    const refused = await client.resume({ ...resume, ...change });
    assert.equal(refused.code, 3, refused.next);
  }
  const events: ExecEvent[] = [];
  const next = await client.resume({
    ...resume,
    onEvent(e) {
      events.push(e);
    },
  });
  assert.equal(next.code, 0, next.next);
  assert.equal(next.sessionId, resume.sessionId);
  assert.notEqual(next.turnId, paused.turnId);
  assert.equal(events[0].data.resumedFrom, paused.turnId);
  assert.deepEqual(
    events.find((e) => e.type === "goal.updated")?.data.artifacts,
    paused.paths,
  );
  assert.equal(
    JSON.parse(readFileSync(join(projects.a, "dovetail-demo.json"), "utf8"))
      .rates.student,
    10,
  );
  assert.equal((await client.resume(resume)).code, 3);
  assert.equal(
    (await client.resume({ ...resume, turnId: next.turnId })).code,
    3,
  );
  const other = await client.exec({ ...spec, limits: { steps: 1 } });
  assert.equal(other.code, 4);
  const config = new Config(home, projects.a);
  config.trust(false);
  config.trust(true);
  assert.equal(
    (
      await client.resume({
        ...spec,
        sessionId: other.sessionId,
        turnId: other.turnId,
      })
    ).code,
    3,
  );
});

test("F300 interrupted loopback resumes only with unchanged consent and retains the prior reservation", async (t) => {
  const { client, options, respond, requests, server } = await fixture(t);
  const stop = new AbortController();
  let sessionId = "",
    turnId = "";
  respond("hold");
  server.once("request", () => stop.abort());
  const limit = setTimeout(() => stop.abort(), 15000);
  try {
    await assert.rejects(
      client.exec({
        ...options,
        signal: stop.signal,
        onEvent(e) {
          sessionId = e.sessionId;
          turnId = e.turnId;
        },
      }),
      { name: "AbortError" },
    );
  } finally {
    clearTimeout(limit);
  }
  assert.ok(sessionId && turnId);
  respond("ok");
  const resume = { ...options, sessionId, turnId };
  const mismatch = await client.resume({
    ...resume,
    consent: { ...options.consent, scope: "prompt" },
  });
  assert.equal(mismatch.code, 3);
  assert.equal(requests.length, 1);
  const result = await client.resume(resume);
  assert.equal(result.code, 0, result.next);
  assert.equal(requests.length, 2);
  assert.equal(result.budget?.reservedMicros, 10000);
  assert.equal(result.usage.pending, 1);
  assert.equal(result.usage.calls, 2);
  assert.equal(client.availableMicros, 40000);
  await assert.rejects(
    client.exec({
      ...options,
      consent: { ...options.consent, maxMicros: 40001 },
    }),
    BudgetError,
  );
  assert.equal(requests.length, 2);
});

test(
  "F300 cancellation releases a stalled observer and unlocks the project",
  { timeout: 20000 },
  async (t) => {
    const { client } = await fixture(t);
    const stop = new AbortController();
    const request = { project: "a", task: "inspect" };
    await assert.rejects(
      client.exec({
        ...request,
        signal: stop.signal,
        onEvent() {
          queueMicrotask(() => stop.abort());
          return new Promise<void>(() => {});
        },
      }),
      { name: "AbortError" },
    );
    assert.equal((await client.exec(request)).code, 0);
  },
);

test("F299 late job cancellation and changed profile invalidate handoff without another request", async (t) => {
  const { client, options, save, profile, requests } = await fixture(t);
  for (const revoke of [false, true]) {
    const stop = new AbortController();
    const events: string[] = [];
    const verify = ({ answer }: { answer: string }) => answer === "OK";
    const result = await client.runTeam({
      parallelism: 1,
      timeoutMs: 20000,
      maxMicros: 40000,
      jobs: [
        { ...options, id: "a", verify, signal: stop.signal },
        { project: "b", task: "Inspect", id: "b", verify: () => true },
        { ...options, id: "audit", task: "Review", after: ["a"], verify },
      ],
      onEvent(id, e) {
        if (e.type !== "run.started") return;
        events.push(id);
        if (id === "b") {
          if (revoke) {
            profile.tariff.version = "2";
            save();
          } else stop.abort();
        }
      },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(events, ["a", "b"]);
    assert.deepEqual(
      result.jobs.map((j) => j.state),
      [revoke ? "stale" : "cancelled", "verified", "skipped"],
    );
    assert.equal(result.jobs[0].reason, revoke ? "consent" : "cancelled");
    assert.equal(result.jobs[2].reason, "dependency");
  }
  assert.equal(requests.length, 2);
});
