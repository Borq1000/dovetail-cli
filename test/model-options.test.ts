import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import {
  capabilityReport,
  createAdapter,
  type Profile,
  type ProbeHooks,
} from "../src/providers/index.js";
import { cacheModels } from "../src/providers/capabilities.js";
import { prepare } from "../src/providers/protocol.js";
import { run } from "../src/runner.js";
import { Store } from "../src/store/index.js";

const request = {
  messages: [{ role: "user" as const, content: "short" }],
  maxOutputTokens: 100,
};
const local = (
  baseURL: string,
  provider: string,
  protocol: string,
): Profile => ({
  provider,
  protocol,
  model: provider === "zai" ? "glm-4.6" : "fixture",
  baseURL,
  capabilities: {
    tools: "no",
    streaming: "no",
    thinking: "yes",
    maxOutputTokens: 100,
  },
  tariff: { currency: "USD", input: 0, output: 1 },
});

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "dt-model-options-"));
  const home = join(root, "home"),
    project = join(root, "project");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(project);
  const config = new Config(home, project);
  const db = new Store(project, ":memory:");
  const id = db.create("local", "ask").id;
  const approvals: string[] = [];
  const broker = new Broker(
    config,
    db,
    id,
    async (text) => {
      approvals.push(text);
      return true;
    },
    "read-only",
  );
  const posts: {
    path: string;
    body: any;
    hold: ReturnType<Store["charges"]>[number];
  }[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/models")
      return res.end(
        JSON.stringify({
          data: [
            { id: "fixture", max_output_tokens: 37 },
            { id: "glm-4.6", capabilities: { thinking: false } },
          ],
        }),
      );
    let raw = "";
    for await (const part of req) raw += part;
    posts.push({
      path: req.url!,
      body: JSON.parse(raw),
      hold: db.charges(id).at(-1)!,
    });
    const message = { role: "assistant", content: "ok" };
    const usage = { prompt_tokens: 10, completion_tokens: 2 };
    res.end(
      JSON.stringify(
        req.url === "/api/chat"
          ? { message, done: true, prompt_eval_count: 10, eval_count: 2 }
          : req.url === "/responses"
            ? {
                status: "completed",
                output: [{ type: "message", content: [{ text: "ok" }] }],
                usage: { input_tokens: 10, output_tokens: 2 },
              }
            : { choices: [{ message, finish_reason: "stop" }], usage },
      ),
    );
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseURL = "http://127.0.0.1:" + addr.port;
  const signal = AbortSignal.timeout(15000);
  const events: Record<string, unknown>[] = [];
  const send = (
    profile: Profile,
    hooks: { planning?(): void; reserved?(): void } = {},
  ) =>
    run({
      broker,
      profile,
      profileId: "local",
      mode: "ask",
      task: "short",
      context: "",
      signal,
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 5000 },
      budget: { currency: "USD", maxCost: 0.0002 },
      emit(type, data) {
        if (type === "state.changed" && data.state === "planning")
          hooks.planning?.();
        if (type === "request.reserved") {
          events.push(data);
          hooks.reserved?.();
        }
      },
    });
  return {
    baseURL,
    config,
    send,
    posts,
    approvals,
    events,
    signal,
    charges: () => db.charges(id),
  };
}

test("F086 persisted Ollama and Z.ai booleans survive serialization without leaking an effort or cross-protocol field", async (t) => {
  const { baseURL, config, send, posts } = await fixture(t);
  for (const thinking of [false, true, undefined]) {
    config.save("local", { ...local(baseURL, "ollama", "ollama"), thinking });
    config.save("remote", {
      ...local(baseURL, "zai", "chat-completions"),
      thinking,
    });
    const restored = new Config(config.home, config.root);
    for (const id of ["local", "remote"]) {
      const p = restored.profile(id)!;
      assert.equal(p.thinking, thinking);
      assert.equal((await send(p)).code, 0);
      const { body, path } = posts.at(-1)!;
      const ollama = p.protocol === "ollama";
      assert.equal(path, ollama ? "/api/chat" : "/chat/completions");
      assert.equal(body.model, p.model);
      assert.equal("reasoning_effort" in body, false);
      assert.equal(body.think, ollama ? thinking : undefined);
      assert.deepEqual(
        body.thinking,
        ollama || thinking === undefined
          ? undefined
          : { type: thinking ? "enabled" : "disabled" },
      );
    }
  }
  assert.equal(posts.length, 6);
});

test("F086 thinking invalid types, conflicts and unsupported controls are refused before approval, reservation and HTTP", async (t) => {
  const { baseURL, config, approvals, charges, posts, signal, send } =
    await fixture(t);
  const z = local(baseURL, "zai", "chat-completions");
  const o = local(baseURL, "ollama", "ollama");
  for (const p of [o, z]) {
    for (const bad of ["false", 1, null, { type: "disabled" }]) {
      const malformed = { ...p, thinking: bad } as unknown as Profile;
      assert.throws(() => config.save("bad", malformed), /thinking.*boolean/);
      assert.throws(() => createAdapter(malformed), /thinking.*boolean/);
      assert.throws(() => prepare(malformed, request), /thinking.*boolean/);
    }
    for (const thinking of [false, true]) {
      const conflict = {
        ...p,
        thinking,
        effort: "high",
        capabilities: { ...p.capabilities, effort: ["high"] },
      };
      assert.throws(() => createAdapter(conflict), /thinking.*effort/);
      assert.throws(() => config.save("bad", conflict), /thinking.*effort/);
      assert.throws(() => prepare(conflict, request), /thinking.*effort/);
      for (const unsupported of [
        { ...p, capabilities: { thinking: "unknown" as const } },
        { ...p, capabilities: { thinking: "no" as const } },
        { ...z, protocol: "responses" },
        { ...z, provider: "custom" },
        { ...z, model: "GLM-5.3" },
        { ...z, model: "glm-5.4" },
      ])
        assert.throws(
          () => createAdapter({ ...unsupported, thinking }),
          /thinking unsupported/,
        );
    }
  }
  await createAdapter(z).listModels(signal);
  assert.deepEqual(capabilityReport(z).restrictedBy.thinking, ["catalog"]);
  const result = await send({ ...z, thinking: false });
  assert.notEqual(result.code, 0);
  assert.equal(approvals.length, 0);
  assert.equal(charges().length, 0);
  assert.equal(posts.length, 0);
});

test("F087 configured response ceiling matches each wire field, live ledger hold, approval, and event", async (t) => {
  const { baseURL, send, posts, charges, approvals, events, signal } =
    await fixture(t);
  const fields = [
    "max_tokens",
    "max_completion_tokens",
    "max_output_tokens",
    "num_predict",
  ];
  for (const [provider, protocol, field, limit] of [
    ["custom", "chat-completions", "max_tokens", 100],
    ["openai", "chat-completions", "max_completion_tokens", 100],
    ["openai", "responses", "max_output_tokens", 100],
    ["ollama", "ollama", "num_predict", 100],
    ["custom", "chat-completions", "max_tokens", 37],
  ] as const) {
    const p = local(baseURL, provider, protocol);
    const adapter = createAdapter(p);
    if (limit === 37) await adapter.listModels(signal);
    assert.equal(adapter.estimate(request).output, limit);
    assert.equal((await send(p)).code, 0);
    const { body, hold } = posts.at(-1)!;
    const wire = { ...body, ...body.options };
    assert.deepEqual(
      fields.filter((name) => name in wire),
      [field],
    );
    assert.equal((field === "num_predict" ? body.options : body)[field], limit);
    assert.equal(hold.finished, null);
    assert.equal(hold.estimate.output, limit);
    assert.equal(hold.meta.localEstimateMicros, limit);
    assert.equal(charges().at(-1)!.actual.output, 2);
    assert.equal(events.at(-1)!.maxOutputTokens, limit);
    assert.match(
      approvals.at(-1)!,
      new RegExp("max output " + limit + " tokens"),
    );
  }
  assert.equal(posts.length, 5);
});

test("F087 invalid explicit output cannot become a valid request through coercion or clamping", async (t) => {
  const { baseURL, posts, signal } = await fixture(t);
  const adapter = createAdapter(local(baseURL, "openai", "responses"));
  for (const maxOutputTokens of [
    0,
    -1,
    100.5,
    Infinity,
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
    "100",
    null,
  ]) {
    const r = { ...request, maxOutputTokens: maxOutputTokens as number };
    assert.throws(() => adapter.estimate(r), /maxOutputTokens/);
    const events = [];
    for await (const event of adapter.generate(r, signal)) events.push(event);
    assert.equal(events.at(-1)?.type, "error");
  }
  assert.equal(posts.length, 0);
});

test("F087 a catalogue refresh before preparation cannot raise the original ceiling or inflate the hold", async (t) => {
  const { baseURL, send, posts, events } = await fixture(t);
  const p = local(baseURL, "custom", "chat-completions");
  cacheModels(p, [{ id: p.model, capabilities: { maxOutputTokens: 37 } }]);
  const result = await send(p, {
    planning: () =>
      cacheModels(p, [{ id: p.model, capabilities: { maxOutputTokens: 90 } }]),
  });
  assert.equal(result.code, 0);
  assert.equal(capabilityReport(p).outputLimit, 90);
  assert.equal(posts[0].hold.estimate.output, 37);
  assert.equal(posts[0].body.max_tokens, 37);
  assert.equal(events[0].maxOutputTokens, 37);
});

test("F087 a catalogue change after reservation cannot dispatch a different output cap", async (t) => {
  const { baseURL, send, posts, charges } = await fixture(t);
  const p = local(baseURL, "custom", "chat-completions");
  const result = await send(p, {
    reserved: () =>
      cacheModels(p, [{ id: p.model, capabilities: { maxOutputTokens: 17 } }]),
  });
  assert.notEqual(result.code, 0);
  assert.equal(posts.length, 0);
  assert.equal(charges().length, 1);
  assert.equal(charges()[0].estimate.output, 100);
  assert.equal(charges()[0].actual.output, 0);
});

test("F087 probe cannot dispatch against a wider catalogue than the one used for its hold", async (t) => {
  const { baseURL, posts, signal } = await fixture(t);
  const p = local(baseURL, "custom", "chat-completions");
  p.capabilities!.tools = "yes";
  cacheModels(p, [{ id: p.model, capabilities: { maxOutputTokens: 37 } }]);
  const settled: Parameters<ProbeHooks["settle"]>[] = [];
  await assert.rejects(
    createAdapter(p).probe(p.model, signal, {
      reserve(estimate) {
        assert.equal(estimate.output, 37);
        cacheModels(p, [
          { id: p.model, capabilities: { maxOutputTokens: 100 } },
        ]);
        return "held";
      },
      settle(...args) {
        settled.push(args);
      },
    }),
    /capabilities changed after reservation/,
  );
  assert.equal(posts.length, 0);
  assert.equal(settled.length, 1);
  assert.equal(settled[0][0], "held");
  assert.deepEqual(settled[0][1], { input: 0, output: 0 });
  assert.equal(settled[0][2].rejected, true);
});
