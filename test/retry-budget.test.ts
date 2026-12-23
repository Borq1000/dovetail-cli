import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.js";
import { run, meteredProbe } from "../src/runner.js";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import type { Profile } from "../src/providers/types.js";
for (const scenario of [
  "worker",
  "policy",
  "probe",
  "valid",
  "initial",
  "overrun",
  "estimate",
  "reviewed",
  "month",
  "day",
  "next-month",
] as const) {
  test("G08 enforce actual dispatch budget on " + scenario, async (t) => {
    const base = mkdtempSync(join(tmpdir(), "dt-retry-"));
    const home = join(base, "private"),
      root = join(base, "repo");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    const c = new Config(home, root);
    c.trust(true);
    const db = new Store(root, home);
    const child = new Store(root, ":memory:");
    const main = db.create("local", "ask");
    const session = child.create("local", "ask");
    const broker = new Broker(
      c,
      child,
      session.id,
      async () => true,
      "read-only",
    );
    const now = Date.parse(
      scenario === "next-month"
        ? "2033-01-31T23:59:01Z"
        : "2033-01-26T23:59:01Z",
    );
    let time = now;
    t.mock.method(Date, "now", () => time);
    const budget = {
      currency: "USD",
      maxCost: 0.02,
      strict: scenario !== "estimate",
      ...(scenario === "day" ? { day: 0.02 } : {}),
      ...(scenario === "month" || scenario === "next-month"
        ? { month: 0.02 }
        : {}),
    };
    db.append(main.id, "budget", budget);
    const peer = scenario === "reviewed" ? new Store(root, home) : undefined;
    const branch = peer?.fork(main.id);
    const counts: string[] = [];
    let second: string | undefined;
    const server = createServer(async (req, res) => {
      let input = "";
      for await (const part of req) input += part;
      counts.push(input);
      if (counts.length === 1) {
        time += scenario === "valid" ? 1 : 60000;
        if (scenario === "policy")
          db.append(main.id, "budget", { ...budget, maxCost: 0.001 });
        if (second) {
          db.settle(second, { input: 10000, output: 1 });
          if (peer && branch)
            peer.acknowledgeOverrun(branch.id, second, "local fixture charge");
        }
        res.writeHead(429, { "retry-after": "0" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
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
      peer?.close();
      child.close();
      db.close();
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    });
    const baseURL =
      "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const target = {
      baseURL,
      protocol: "chat-completions" as const,
      model: "local",
    };
    const profile: Profile = {
      ...target,
      provider: "custom",
      capabilities: {
        streaming: "no",
        tools: "yes",
        maxOutputTokens: 128,
        contextTokens: 32768,
      },
      tariff: {
        currency: "USD",
        input: 1,
        output: 1,
        version: "local",
        source: "unit",
        ceiling: {
          ...target,
          maxRequestMicros: 10000,
          expiresAt: new Date(
            now +
              ([
                "overrun",
                "policy",
                "day",
                "month",
                "next-month",
                "reviewed",
              ].includes(scenario)
                ? 600000
                : 60000),
          ).toISOString(),
        },
      },
    };
    if (scenario === "overrun" || scenario === "reviewed")
      second = db.reserve(
        main.id,
        "local",
        { input: 100, output: 128 },
        profile.tariff,
        budget,
        { ...target, agentId: "peer" },
      );
    const allowed =
      scenario === "valid" || scenario === "estimate" || scenario === "month";
    if (scenario === "probe") {
      await assert.rejects(
        meteredProbe(db, main.id, "local", profile, AbortSignal.timeout(8000)),
        /budget|ceiling/i,
      );
    } else {
      const out = await run({
        broker,
        profile,
        profileId: "local",
        mode: "ask",
        task: "short",
        context: "",
        send: "prompt",
        signal: AbortSignal.timeout(8000),
        limits: { maxSteps: 1, maxActions: 5, timeoutMs: 8000 },
        ledger: { db, id: main.id },
        accounting: { teamId: "board", agentId: "child" },
        quota: { maxCost: 0.01 },
        emit(type) {
          if (type === "request.reserved" && scenario === "initial")
            time += 60000;
        },
      });
      assert.equal(out.code === 0, allowed);
    }
    assert.equal(counts.length, allowed ? 2 : scenario === "initial" ? 0 : 1);
    const charges = db.charges(main.id).filter((r) => r.id !== second);
    assert.equal(charges.length, 1);
    assert.equal(charges[0].actual.input, allowed ? 120 : 0);
    assert.equal(charges[0].actual.output, allowed ? 10 : 0);
    assert.equal(db.usage(main.id).pending, 0);
  });
}
