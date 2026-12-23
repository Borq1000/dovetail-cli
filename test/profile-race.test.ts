import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Broker } from "../src/broker.js";
import { run } from "../src/runner.js";
import { cacheModels } from "../src/providers/capabilities.js";
import type { Profile } from "../src/providers/types.js";

test("N08 smaller recipient, incompatible effort, shared quota race and no usage on the only accepted POST", async (t) => {
  const dir = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-profile-race-")),
  );
  const home = join(dir, "state"),
    root = join(dir, "project");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const id = db.create("wide", "ask").id;
  const posts: string[] = [];
  let release!: () => void;
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    posts.push(body);
    await waiting;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: { role: "assistant", content: "done" },
            finish_reason: "stop",
          },
        ],
      }),
    );
  });
  t.after(() => {
    release();
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const target = {
    protocol: "chat-completions",
    baseURL: "http://127.0.0.1:" + address.port,
    model: "narrow",
  };
  const profile: Profile = {
    ...target,
    provider: "custom",
    capabilities: {
      streaming: "no",
      tools: "no",
      contextTokens: 65536,
      maxOutputTokens: 256,
      effort: ["low", "high"],
    },
    tariff: {
      input: 1,
      output: 2,
      source: "offline contract",
      version: "1",
      currency: "USD",
      ceiling: {
        ...target,
        maxRequestMicros: 100000,
        expiresAt: "2099-01-01T00:00:00Z",
      },
    },
  };
  cacheModels(profile, [
    {
      id: "narrow",
      capabilities: { contextTokens: 4096, effort: ["low", "fictional"] },
    },
  ]);
  db.append(id, "message.user", { content: "preserve objective" });
  db.transfer(id, "narrow", "preserve objective");
  const budget = { strict: true, maxCost: 0.1, currency: "USD" };
  db.append(id, "budget", budget);
  const peer = db.fork(id).id;
  const invoke = (session: string, task: string, effort?: string) =>
    run({
      profile: { ...profile, effort },
      profileId: "narrow",
      task,
      broker: new Broker(config, db, session, async () => true, "read-only"),
      signal: AbortSignal.timeout(30000),
      mode: "ask",
      context: db.context(session),
      send: "context",
      budget,
      emit: (kind, d) => {
        db.append(session, kind, d);
      },
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 20000 },
    });
  for (const [task, effort] of [
    ["x".repeat(9000), "low"],
    ["conflict", "high"],
    ["unsupported", "fictional"],
  ]) {
    const rejected = await invoke(id, task, effort).then(
      (out) => out.next,
      (e) => String(e),
    );
    assert.match(
      rejected,
      task.length > 100 ? /context|window|large|fit/i : /effort/i,
    );
    assert.equal(posts.length, 0);
    assert.equal(db.charges(id).length, 0);
  }
  const both = [invoke(id, "left", "low"), invoke(peer, "right", "low")];
  const rejected = await Promise.race(both);
  assert.equal(rejected.code, 4, rejected.next);
  assert.equal(db.budgetStatus(id)?.remainingMicros, 0);
  release();
  const results = await Promise.all(both);
  assert.deepEqual(results.map((r) => r.code).sort(), [0, 4]);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /preserve objective/);
  assert.equal(JSON.parse(posts[0]).reasoning_effort, "low");
  const usage = db.usage(id);
  assert.equal(usage.byCurrency.USD.reservedMicros, 100000);
  assert.equal(db.budgetStatus(peer)?.remainingMicros, 0);
  const missing = [id, peer]
    .flatMap((k) => db.events(k))
    .filter((e) => e.type === "usage.unknown");
  assert.equal(missing.length, 1);
});
