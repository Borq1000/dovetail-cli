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
for (const interrupt of [false, true])
  test(
    interrupt
      ? "G04 superseding a coordinator during delegation consent stops the whole stale launch"
      : "N02 coordinator delegates two distinct tasks concurrently and receives scoped reports",
    (t) => runCoordinator(t, interrupt),
  );
test("F003 a coordinator returns a finding to its owner and reruns only the dependent review", (t) =>
  runCoordinator(t, false, true));
async function runCoordinator(
  t: test.TestContext,
  interrupt: boolean,
  rework = false,
) {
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
  const protocol = interrupt
    ? "coordinator-fence-fixture"
    : rework
      ? "coordinator-rework-fixture"
      : "coordinator-fixture";
  let reviewer = 0;
  let revision = 0;
  const beforeRetry: string[] = [];
  const afterRetry: string[] = [];
  registerAdapter(protocol, (p) => ({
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
        else if (rework && lead === 3) {
          const note = req.messages.at(-1)!.content;
          assert.match(note, /NEED_IMPORT_EDGE/);
          beforeRetry.push(
            ...new Board(db, session.id).list().map((j) => j.attempt),
          );
          yield {
            type: "tool.complete",
            call: {
              id: "return",
              name: "team_retry",
              arguments: {
                key: "a",
                agent: "architect",
                feedback: "Trace the missing import edge on line 21",
              },
            },
          };
        } else if (rework && lead === 4) {
          const state = new Board(db, session.id).list();
          assert.deepEqual(
            state.map((j) => j.state),
            ["waiting", "reported", "waiting"],
          );
          assert.ok(!state[0].report && !state[2].report);
          afterRetry.push(req.messages.at(-1)!.content);
          yield {
            type: "tool.complete",
            call: { id: "rerun", name: "team_run", arguments: {} },
          };
        } else {
          last.push(JSON.stringify(req.messages));
          yield { type: "text.delta", text: "Summary" };
        }
      } else {
        open++;
        overlap = Math.max(open, overlap);
        children.push(JSON.stringify(req));
        await new Promise((resolve) => setTimeout(resolve, 150));
        open--;
        let text = "Reviewed by " + p.model;
        if (rework && p.model === "left")
          text += ++revision === 1 ? " INITIAL_TRACE" : " REVISED_TRACE";
        if (rework && p.model === "review")
          text += ++reviewer === 1 ? " NEED_IMPORT_EDGE" : " EDGE_VALIDATED";
        yield { type: "text.delta", text };
      }
      yield { type: "usage", usage: { input: 80, output: 10 } };
      yield { type: "completed" };
    },
  }));
  for (const model of ["lead", "left", "right", "review"])
    config.save(model, {
      provider: "custom",
      protocol,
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
    Object.defineProperty(stream, "isTTY", {
      value: true,
      configurable: true,
    });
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
      let queued = false;
      this.ask = async () => {
        if (interrupt && !queued && lead === 2) {
          queued = true;
          assert(
            this["options"].control?.(
              "/tell main Do not delegate. Wait for revision.",
            ),
          );
        }
        return "yes";
      };
      for (const line of [
        interrupt ? "/team team" : "/team auto",
        "Assess independent frontend and backend modules in parallel. COORDINATOR_ONLY_902",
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
  if (interrupt) {
    assert.equal(children.length, 0);
    assert.equal(overlap, 0);
    assert.match(last[0], /Do not delegate/);
    assert.ok(reports.every((j) => j.state !== "reported"));
    return;
  }
  assert.ok(
    reports.every((x) => x.state === "reported"),
    JSON.stringify(reports),
  );
  assert.equal(overlap, 2);
  if (rework) {
    assert.equal(children.length, 5);
    assert.deepEqual(
      reports.map((j) => j.tries),
      [2, 1, 2],
    );
    assert.deepEqual(
      reports.map((j, i) => j.attempt === beforeRetry[i]),
      [false, true, false],
    );
    assert.doesNotMatch(afterRetry[0], /INITIAL_TRACE|NEED_IMPORT_EDGE/);
    assert.match(children[3], /Trace the missing import edge on line 21/);
    assert.match(children[4], /REVISED_TRACE/);
    assert.match(children[4], /Reviewed by right/);
    assert.doesNotMatch(children[4], /INITIAL_TRACE|NEED_IMPORT_EDGE/);
    assert.equal(reviewer, 2);
    assert.match(last[0], /EDGE_VALIDATED/);
    assert.equal(db.usage(session.id).calls, 10);
    const [stats] = strategies(db, session.id);
    const grouped = db.stats(session.id,"strategyRun").rows;
    assert.equal(grouped.length,1);
    assert.equal(grouped[0].calls,10);
    assert.equal(grouped[0].byCurrency.USD.spentMicros,900);
    assert.equal(stats.reworkRate, 1);
    assert.equal(stats.completedGoals, 0);
    return;
  }
  assert.equal(children.length, 3);
  assert.match(children[2], /Reviewed by left/);
  assert.match(children[2], /Reviewed by right/);
  for (const child of children)
    assert.doesNotMatch(child, /COORDINATOR_ONLY_902|team_plan|team_run/);
  assert.match(last[0], /Reviewed by left/);
  assert.match(last[0], /Reviewed by right/);
  assert.equal(db.usage(session.id).calls, 6);
  const forecast = db
    .events(session.id)
    .find((e) => e.type === "runtime.strategy")!.data;
  assert.equal(forecast.requested, "auto");
  assert.equal(forecast.chosen, "team");
  assert.ok(forecast.assessment.room > 4096);
  assert.ok(forecast.assessment.coordinationBytes > 0);
  assert.equal(forecast.assessment.modules, 2);
  assert.doesNotMatch(JSON.stringify(forecast), /COORDINATOR_ONLY_902/);
  const [stats] = strategies(db, session.id);
  assert.equal(stats.strategy, "team");
  assert.equal(stats.verifiedPerAttempt, null);
  assert.equal(stats.tokens, 540);
  assert.equal(stats.coordinatorTokens, 270);
}
