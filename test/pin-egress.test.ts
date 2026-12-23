import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { Store } from "../src/store/index.js";
import { memoryRecipient } from "../src/store/memory.js";
import { run } from "../src/runner.js";
for (const scenario of [
  "withdraw",
  "rotation",
  "dispatch",
  "429",
  "policy",
  "trust",
  "missing",
])
  test("I02 pinned memory blocked on " + scenario, async (t) => {
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-pin-"))),
      root = join(tmp, "workspace"),
      home = join(tmp, "state");
    mkdirSync(root);
    const db = new Store(root, home);
    const cfg = new Config(home, root);
    cfg.trust(true);
    const ref = "DOVETAIL_PIN_FIXTURE_KEY";
    process.env[ref] = "fixture-primary";
    const { id } = db.create("main", "ask");
    const fact = db.knowledge.add(id, "project", "private-marker");
    let count = 0;
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      count++;
      if (scenario === "429" && count === 1) {
        assert(raw.includes("private-marker"));
        db.knowledge.withdraw(id, fact);
        res.writeHead(429, { "retry-after": "0" });
        res.end();
        return;
      }
      res.writeHead(403);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => {
      delete process.env[ref];
      server.closeAllConnections();
      server.close();
      db.close();
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    });
    const p = {
      provider: "custom",
      protocol: "chat-completions",
      model: "model",
      baseURL:
        "http://127.0.0.1:" + (server.address() as { port: number }).port,
      apiKeyEnv: ref,
    };
    cfg.save("main", p);
    const recipient = memoryRecipient("main", p, cfg.trustVersion);
    db.knowledge.pin(id, fact, recipient);
    const pinned = db.knowledge.snapshot(id, { recipient });
    const broker = new Broker(
      cfg,
      db,
      id,
      async () => {
        if (scenario === "rotation") process.env[ref] = "fixture-secondary";
        if (scenario === "withdraw") db.knowledge.withdraw(id, fact);
        if (scenario === "policy") broker.permission = "custom";
        if (scenario === "trust") {
          cfg.trust(false);
          cfg.trust(true);
        }
        return true;
      },
      "workspace",
    );
    const out = await run({
      broker,
      pinned,
      profile: p,
      profileId: "main",
      mode: "ask",
      task: "private request",
      context: scenario === "missing" ? "changed" : pinned.lines.join("\n"),
      emit(type, data) {
        if (type === "request.reserved" && scenario === "dispatch")
          db.knowledge.unpin(id, fact);
        db.append(id, type, data);
      },
      signal: AbortSignal.timeout(8000),
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 8000 },
    });
    assert.notEqual(out.code, 0);
    assert.equal(count, scenario === "429" ? 1 : 0);
    assert.doesNotMatch(
      db.export(id),
      /private-marker|fixture-primary|fixture-secondary/,
    );
    const charges = db.charges(id);
    if (["dispatch", "429"].includes(scenario)) {
      assert.equal(charges.length, 1);
      assert.deepEqual(charges[0].actual, { input: 0, output: 0 });
    } else assert.equal(charges.length, 0);
    if (["trust", "rotation"].includes(scenario)) {
      const next = memoryRecipient("main", p, cfg.trustVersion);
      assert.notEqual(next, recipient);
      assert.deepEqual(db.knowledge.context(id, { recipient: next }), []);
    }
  });
