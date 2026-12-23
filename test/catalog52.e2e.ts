import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Config } from "../src/config.js";
import { interactive } from "../src/interactive.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";

test("F077 F274 exact catalog selection, account rotation, expiry and ordinary handoff", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-catalog-")));
  const root = join(tmp, "root"),
    home = join(tmp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  const db = new Store(root, home);
  const token = "DT_CATALOG_52_TEST_KEY";
  const saved = process.env[token];
  process.env[token] = "token-before-rotation";
  const model = "org/Second-Case:2";
  const requests: string[] = [];
  const posts: any[] = [];
  let invalid = false;
  const server = createServer(async (req, res) => {
    requests.push(req.url!);
    res.setHeader("Content-Type", "application/json");
    if (req.url?.endsWith("/models")) {
      const data =
        req.url === "/first/models"
          ? [{ id: "first-only" }]
          : invalid
            ? [{ id: "bad" }, { id: "bad" }]
            : req.headers.authorization === "Bearer token-before-rotation"
              ? [{ id: "retired" }]
              : [
                  { id: "second-default" },
                  { id: "tiny", max_context_length: 12 },
                  {
                    id: model,
                    max_context_length: 8192,
                    max_output_tokens: 77,
                    capabilities: { reasoning_effort: ["low"] },
                    baseURL: "http://127.0.0.1:1",
                    tariff: { input: 0, output: 0 },
                  },
                ];
      return res.end(JSON.stringify({ data }));
    }
    let text = "";
    for await (const chunk of req) text += chunk;
    posts.push({ auth: req.headers.authorization, body: JSON.parse(text) });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 10 },
      }),
    );
  });
  t.after(() => {
    if (saved === undefined) delete process.env[token];
    else process.env[token] = saved;
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  const tariff = {
    currency: "EUR",
    input: 2,
    output: 5,
    source: "fixture",
    version: "v1",
  };
  config.save("second", {
    provider: "mistral",
    protocol: "chat-completions",
    model: "second-default",
    baseURL: url + "/second",
    apiKeyEnv: token,
    tariff,
    favorite: true,
    params: { temperature: 0.2 },
    effort: "high",
    capabilities: {
      tools: "yes",
      streaming: "yes",
      temperature: "yes",
      effort: ["high"],
      contextTokens: 65536,
    },
  });
  config.save("old", { ...config.profile("second")!, model: "retired" });
  config.save("first", {
    provider: "custom",
    protocol: "chat-completions",
    model: "first-only",
    baseURL: url + "/first",
    capabilities: { streaming: "no", tools: "no" },
  });
  const initial = structuredClone(config.profiles!);
  const session = db.create("first", "ask");
  for (const stream of [process.stdin, process.stdout]) {
    const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const lines: string[] = [];
  t.mock.method(Terminal.prototype, "write", (line: string) =>
    lines.push(line),
  );
  let delta = 0;
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + delta);
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      const enter = async (
        line: string,
        ...answers: (string | (() => string))[]
      ) => {
        lines.length = 0;
        this.ask = async (label: string) => {
          const answer = answers.shift();
          assert.ok(answer, label);
          return typeof answer === "string" ? answer : answer();
        };
        await dispatch(line, AbortSignal.timeout(15000));
        assert.equal(answers.length, 0, line + "\n" + lines.join("\n"));
        assert.doesNotMatch(lines.join("\n"), /token-(before|after)-rotation/);
        return lines.join("\n");
      };
      const list = async (cmd: string) => {
        await enter(cmd);
        return JSON.parse(lines.at(-1)!);
      };
      assert.deepEqual(
        (await list("/models first")).models.map((m: any) => m.id),
        ["first-only"],
      );
      assert.match(await enter("/models second"), /retired/);
      process.env[token] = "token-after-rotation";
      assert.match(
        await enter("/models select second next retired"),
        /catalog/i,
      );
      const fresh = await list("/models second");
      assert.doesNotMatch(
        JSON.stringify(fresh),
        /retired|first-only|127\.0\.0\.1:1"/,
      );
      assert.equal(fresh.source, "provider");
      assert.equal(fresh.stale, false);
      assert.deepEqual(
        fresh.registered.map((p: any) => p.id),
        ["second"],
      );
      assert.deepEqual(fresh.registered[0].tariff, tariff);
      assert.equal(fresh.models[2].id, model);
      assert.equal(fresh.models[2].capabilities.contextTokens, 8192);
      assert.equal(fresh.models[2].capabilities.maxOutputTokens, 77);
      assert.deepEqual(fresh.models[2].capabilities.effort, ["low"]);
      const cached = await list("/models second");
      assert.equal(cached.time, fresh.time);
      assert.equal(cached.source, "cache");
      assert.deepEqual(requests, [
        "/first/models",
        "/second/models",
        "/second/models",
      ]);
      const pick = "/models select second next ";
      for (const id of ["retired", model.toLowerCase(), "first-only"])
        assert.match(await enter(pick + id), /model ID/i);
      assert.match(
        await enter("/models select second first " + model),
        /new profile/i,
      );
      assert.match(await enter(pick + "tiny"), /window|fit|context/i);
      await enter("PRIVATE_ORIGINAL", "yes");
      await enter(pick + model, "cancel");
      await enter(pick + model, "empty", "no");
      assert.match(
        await enter(pick + model, "empty", () => {
          process.env[token] = "token-before-rotation";
          return "yes";
        }),
        /recipient changed/i,
      );
      process.env[token] = "token-after-rotation";
      assert.match(
        await enter(pick + model, "empty", () => {
          delta += 301000;
          return "yes";
        }),
        /catalog/i,
      );
      assert.deepEqual(config.profiles, initial);
      assert.deepEqual(new Config(home, root).profiles, initial);
      invalid = true;
      assert.match(await enter("/models second"), /"stale": true/);
      assert.match(await enter(pick + model), /catalog/i);
      invalid = false;
      await list("/models second");
      const previous = requests.length;
      assert.equal((await list("/models refresh second")).source, "provider");
      assert.equal(requests.length, previous + 1);
      invalid = true;
      assert.match(await enter("/models refresh second"), /ambiguous model ID/);
      assert.match(await enter(pick + model), /catalog/i);
      invalid = false;
      assert.equal((await list("/models second")).source, "provider");
      const preview = await enter(pick + model, "empty", "yes");
      assert.match(preview, /"permission": "ask"/);
      assert.equal(posts.length, 1);
      const persisted = new Config(home, root).profiles!;
      assert.equal(persisted.defaultProfile, "next");
      assert.deepEqual(persisted.profiles.second, initial.profiles.second);
      assert.deepEqual(persisted.profiles.next, {
        provider: "mistral",
        protocol: "chat-completions",
        baseURL: url + "/second",
        apiKeyEnv: token,
        model,
        capabilities: {
          tools: "unknown",
          streaming: "unknown",
          streamingTools: "unknown",
          parallelTools: "unknown",
        },
      });
      const current = (await list("/models")).registered.find(
        (p: any) => p.id === "next",
      );
      assert.equal(current.tariff, "unknown");
      assert.equal(current.effective.contextTokens, 8192);
      assert.equal(current.outputLimit, 77);
      assert.equal(current.policy.tools, false);
      await enter("new question", "yes");
      assert.equal(requests.at(-1), "/second/chat/completions");
      assert.equal(posts[1].auth, "Bearer token-after-rotation");
      assert.equal(posts[1].body.model, model);
      assert.equal(posts[1].body.max_tokens, 77);
      assert.equal(posts[1].body.stream, false);
      for (const key of ["tools", "reasoning_effort", "temperature"])
        assert.ok(!(key in posts[1].body));
      assert.doesNotMatch(JSON.stringify(posts[1].body), /PRIVATE_ORIGINAL/);
      await enter("/models use first", "empty", "yes");
      await enter("back", "yes");
      assert.equal(requests.at(-1), "/first/chat/completions");
      assert.equal(posts[2].body.model, "first-only");
      assert.equal(new Config(home, root).profiles?.defaultProfile, "next");
    },
  );
  await interactive({
    db,
    session,
    config,
    permission: "auto",
    plain: true,
    limits: { maxSteps: 3, maxActions: 3, timeoutMs: 15000 },
  });
});
