import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";
import { registerAdapter } from "../src/providers/index.js";
import { strategies } from "../src/runtime/metrics.js";
import { Board } from "../src/runtime/board.js";
test("N02 coordinator delegates two distinct tasks concurrently and receives scoped reports", async (t) => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-board-")));
  const home = join(temp, "private"),
    root = join(temp, "project");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  execFileSync("git", ["init", "--template=", "-q"], {
    cwd: root,
    windowsHide: true,
  });
  writeFileSync(join(root, "source.txt"), "root");
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  const session = db.create("lead", "plan");
  let lead = 0,
    open = 0,
    overlap = 0;
  const children: string[] = [],
    last: string[] = [];
  registerAdapter("coordinator-fixture", (p) => ({
    async listModels() {
      throw Error("unexpected lookup");
    },
    async probe() {
      throw Error("unexpected probe");
    },
    estimate() {
      return { input: 500, output: 100 };
    },
    async *generate(req) {
      if (p.model === "lead") {
        lead++;
        if (lead === 1)
          yield {
            type: "tool.complete",
            call: {
              id: "plan",
              name: "team_plan",
              arguments: {
                assignments: [
                  {
                    key: "a",
                    agent: "architect",
                    objective: "Trace imports",
                    paths: [],
                    after: [],
                    profile: "left",
                  },
                  {
                    key: "b",
                    agent: "researcher",
                    objective: "Review stability",
                    paths: [],
                    after: [],
                    profile: "right",
                  },
                  {
                    key: "c",
                    agent: "reviewer",
                    objective: "Inspect both reports",
                    paths: [],
                    after: ["a", "b"],
                    profile: "review",
                  },
                ],
              },
            },
          };
        else if (lead === 2)
          yield {
            type: "tool.complete",
            call: { id: "run", name: "team_run", arguments: {} },
          };
        else {
          last.push(JSON.stringify(req.messages));
          yield { type: "text.delta", text: "Summary" };
        }
      } else {
        open++;
        overlap = Math.max(open, overlap);
        children.push(JSON.stringify(req));
        await new Promise((resolve) => setTimeout(resolve, 150));
        open--;
        yield { type: "text.delta", text: "Reviewed by " + p.model };
      }
      yield { type: "usage", usage: { input: 80, output: 10 } };
      yield { type: "completed" };
    },
  }));
  for (const model of ["lead", "left", "right", "review"])
    config.save(model, {
      provider: "custom",
      protocol: "coordinator-fixture",
      model,
      baseURL: "http://127.0.0.1:1",
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 512,
      },
      tariff: { currency: "USD", input: 1, output: 1 },
    });
  for (const stream of [process.stdin, process.stdout]) {
    const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const shown: string[] = [];
  t.mock.method(Terminal.prototype, "write", (line: string) =>
    shown.push(line),
  );
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      this.ask = async () => "yes";
      for (const line of [
        "/team team",
        "Assess both modules. COORDINATOR_ONLY_902",
      ])
        await dispatch(line, new AbortController().signal);
    },
  );
  await interactive({
    db,
    session,
    config,
    permission: "ask",
    plain: true,
    limits: { maxSteps: 6, maxActions: 5, timeoutMs: 60000 },
  });
  const reports = new Board(db, session.id).list();
  assert.equal(reports.length, 3, shown.join("\n").slice(-1800));
  assert.ok(
    reports.every((x) => x.state === "reported"),
    JSON.stringify(reports),
  );
  assert.equal(overlap, 2);
  assert.equal(children.length, 3);
  assert.match(children[2], /Reviewed by left/);
  assert.match(children[2], /Reviewed by right/);
  for (const child of children)
    assert.doesNotMatch(child, /COORDINATOR_ONLY_902|team_plan|team_run/);
  assert.match(last[0], /Reviewed by left/);
  assert.match(last[0], /Reviewed by right/);
  assert.equal(db.usage(session.id).calls, 6);
  const [stats] = strategies(db, session.id);
  assert.equal(stats.strategy, "team");
  assert.equal(stats.verifiedPerAttempt, null);
  assert.equal(stats.tokens, 540);
  assert.equal(stats.coordinatorTokens, 270);
});
