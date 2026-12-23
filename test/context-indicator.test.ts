import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { run } from "../src/runner.js";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";
import { Dashboard } from "../src/tui/dashboard.js";
import { statusLine } from "../src/tui/menu.js";
import width from "string-width";

test("F208 status keeps the selected request percentage and byte units together", () => {
  const status = {
    model: "long-model-name",
    mode: "build",
    step: "executing",
    isolation: "no sandbox",
    warning: "trust",
    context: "~12% 123456B→C",
    usage: "1000↑ 30↓",
    background: "2 workers",
  };
  for (const columns of [40, 60, 70, 80, 120]) {
    const line = statusLine(status, columns);
    assert.ok(width(line) <= columns);
    assert.ok(line.includes(columns >= 70 ? status.context : "~12%"));
    assert.ok(line.includes("trust"));
  }
  assert.equal(
    statusLine(status, 32, ["context"]),
    "trust · " + status.context,
  );
});

function panel(team: Team, target: string) {
  return new Dashboard()
    .rows({ ...team.board(), target }, 140, 24, "en")
    .join("\n");
}

test("F025 F026 missing, zero and superseded responses stay local to each request", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("main");
  const team = new Team(db, id);
  const signal = new AbortController().signal;
  const a = team.start("main", "main", "main", "Inspect", signal);
  const b = team.start("qa", "worker", "tester", "Inspect", signal);
  for (const channel of [a, b]) {
    channel.event("ui.model", {
      model: "test",
      window: 10000,
      threshold: 7000,
    });
    channel.event("request.reserved", { size: 4000, turnBytes: 3000 });
  }
  assert.match(panel(team, "main"), /~40%.*4000 B → compact/);
  a.event("ui.usage", { input: 1000, output: 100 });
  b.event("ui.usage", { input: 2000, output: 400 });
  assert.match(panel(team, "main"), /11%.*1100 \/ 10000 tok.*4000 B → compact/);
  assert.match(panel(team, "qa"), /24%.*2400 \/ 10000 tok/);
  b.event("request.reserved", { size: 5000, turnBytes: 7100 });
  assert.match(panel(team, "qa"), /~50%.* 0 B → compact/);
  b.event("usage.unknown", {});
  assert.match(panel(new Team(db, id), "qa"), /~50%.* 0 B → compact/);
  b.event("request.reserved", { size: 1200, turnBytes: 900 });
  b.event("ui.usage", { input: 0, output: 0 });
  b.finish("completed");
  a.finish("completed");
  const restored = new Team(db, id);
  assert.match(panel(restored, "qa"), / 0%.* 0 \/ 10000 tok.*6100 B → compact/);
  assert.match(panel(restored, "main"), /11%.*1100 \/ 10000 tok/);
});

test("F208 F025 F026 loopback requests show measured usage and post-fold bytes for their own profile", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "dt-indicator-"));
  const home = join(temp, "home"),
    root = join(temp, "repo");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const { id } = db.create("main", "plan");
  const team = new Team(db, id);
  const signal = AbortSignal.timeout(30000);
  const counts = new Map<string, number>();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    const n = (counts.get(model) ?? 0) + 1;
    counts.set(model, n);
    const path = "trace-" + n + ".txt";
    const tool = model === "qa" && n <= 6;
    const message = tool
      ? {
          role: "assistant",
          tool_calls: [
            {
              id: "c" + n,
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path }),
              },
            },
          ],
        }
      : { role: "assistant", content: "Reviewed." };
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: tool ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: n * 1000, completion_tokens: n * 10 },
      }),
    );
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  for (let n = 1; n <= 6; n++)
    writeFileSync(join(root, "trace-" + n + ".txt"), n + "y".repeat(30000));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const baseURL = "http://127.0.0.1:" + address.port;
  for (const model of ["main", "qa"]) {
    const window = model === "main" ? 16000 : 36000;
    const channel = team.start(model, model, "reviewer", "Read logs", signal);
    const observations: string[] = [],
      reservations: string[] = [];
    const folds: number[] = [];
    const result = await run({
      channel,
      signal,
      mode: "plan",
      task: "Read logs",
      context: "",
      broker: new Broker(config, db, id, async () => true, "read-only"),
      profileId: model,
      send: "workspace",
      only: ["read_file"],
      profile: {
        model,
        provider: "custom",
        protocol: "chat-completions",
        baseURL,
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: window,
          maxOutputTokens: 1000,
        },
      },
      limits: { maxSteps: 10, maxActions: 10, timeoutMs: 20000 },
      emit(type, data) {
        if (type === "context.pressure" && data.folded)
          folds.push(Number(data.target) - Number(data.after));
        if (type === "request.reserved") reservations.push(panel(team, model));
        if (type === "state.changed" && data.state === "validating")
          observations.push(panel(team, model));
      },
    });
    assert.equal(result.code, 0, result.next);
    const total = model === "main" ? 1 : 7;
    assert.equal(counts.get(model), total);
    assert.equal(folds.length, total - 1);
    assert.equal(observations.length, total);
    for (let n = 1; n <= total; n++) {
      assert.match(reservations[n - 1], /~\d+%/);
      assert.ok(
        observations[n - 1].includes(n * 1010 + " / " + window + " tok"),
      );
      if (n > 1)
        assert.ok(observations[n - 1].includes(folds[n - 2] + " B → compact"));
    }
  }
  const restored = new Team(db, id);
  assert.match(panel(restored, "main"), /1010 \/ 16000 tok/);
  assert.match(panel(restored, "qa"), /7070 \/ 36000 tok/);
});
