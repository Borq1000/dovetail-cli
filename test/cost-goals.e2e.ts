import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { httpStats } from "../src/store/attempts.js";
import { GoalQueue } from "../src/queue.js";

test(
  "F257 F259 paused team, second team, solo and resumed goal reconcile across CLI restarts",
  { timeout: 100000 },
  async (t) => {
    const temp = realpathSync.native(
      mkdtempSync(join(tmpdir(), "dt-cost-goals-")),
    );
    const cwd = join(temp, "project"),
      home = join(temp, "state");
    mkdirSync(cwd);
    mkdirSync(home, { mode: 0o700 });
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      COMSPEC: process.env.COMSPEC,
      PATHEXT: process.env.PATHEXT,
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      HOME: temp,
      USERPROFILE: temp,
      DOVETAIL_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    };
    const options = { cwd, env, windowsHide: true, timeout: 30000 };
    const marker = join(temp, "pause");
    const errors: string[] = [];
    let lead = 0;
    let requestsReceived = 0;
    const server = createServer(async (req, res) => {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        assert.equal(req.url, "/chat/completions");
        assert.equal(req.headers.authorization, undefined);
        const { model, messages } = JSON.parse(body);
        requestsReceived++;
        let input: number;
        let tool: { name: string; arguments: string } | undefined;
        if (model === "lead") {
          lead++;
          if (lead === 1) {
            res.writeHead(429, { "retry-after": "0" }).end();
            return;
          }
          if (lead === 4 || lead === 7) {
            const reports = messages.at(-1).content;
            for (const worker of ["left", "right"])
              assert.match(reports, new RegExp("Checked " + worker));
          }
          if (lead === 4) {
            // Pause only after both workers have reported and the next
            // generation has actually reached the HTTP endpoint.
            writeFileSync(marker, "ready");
            return;
          }
          input = 100 * lead;
          if (lead === 2 || lead === 5) {
            const tag = lead === 2 ? "ALPHA_257" : "BETA_257";
            assert.match(messages.at(-1).content, new RegExp(tag));
            tool = {
              name: "team_plan",
              arguments: JSON.stringify({
                assignments: [
                  {
                    key: "a",
                    agent: "architect",
                    objective: "Trace imports " + tag,
                    profile: "left",
                    paths: [],
                    after: [],
                  },
                  {
                    key: "b",
                    agent: "researcher",
                    objective: "Compare modules " + tag,
                    profile: "right",
                    paths: [],
                    after: [],
                  },
                ],
              }),
            };
          } else if (lead === 3 || lead === 6) {
            tool = { name: "team_run", arguments: "{}" };
          } else if (lead === 8)
            assert.match(messages.at(-1).content, /SOLO_259/);
          else if (lead === 9)
            assert.match(messages.at(-1).content, /ALPHA_257/);
          else assert.equal(lead, 7);
        } else {
          assert.ok(model === "left" || model === "right");
          assert.ok(lead === 3 || lead === 6);
          assert.match(
            messages.at(-1).content,
            lead === 3 ? /ALPHA_257/ : /BETA_257/,
          );
          input = (model === "left" ? 300 : 400) + (lead === 3 ? 0 : 30);
        }
        const message = tool
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "call" + lead, type: "function", function: tool },
              ],
            }
          : { role: "assistant", content: "Checked " + model };
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            choices: [{ message, finish_reason: tool ? "tool_calls" : "stop" }],
            usage: { prompt_tokens: input, completion_tokens: 10 },
          }),
        );
      } catch (error) {
        errors.push(String(error));
        res.writeHead(400).end();
      }
    });
    let db: Store | undefined;
    t.after(() => {
      server.closeAllConnections();
      server.close();
      db?.close();
      rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
    });
    execFileSync("git", ["init", "--template=", "-q"], options);
    writeFileSync(join(cwd, "sample.txt"), "review me");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const config = new Config(home, cwd);
    config.trust(true);
    for (const model of ["lead", "left", "right"])
      config.save(model, {
        model,
        provider: "custom",
        protocol: "chat-completions",
        baseURL: "http://127.0.0.1:" + address.port,
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 512,
        },
        tariff: {
          currency: model === "right" ? "EUR" : "USD",
          input: 1,
          output: 2,
        },
      });

    // Script only terminal input and confirmations. The CLI owns its queue,
    // board, ledger, HTTP adapter and persistence across process exits.
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const tty = join(temp, "input.mjs");
    writeFileSync(
      tty,
      `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}"
    import {existsSync} from "node:fs"
    for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,"isTTY",{value:true})
    Terminal.prototype.ask = async label => label.startsWith("Источник") ? "synthetic usage" : "yes"
    Terminal.prototype.run = async function(dispatch) {
      for (const line of JSON.parse(process.env.DT_LINES)) {
        const ctl = new AbortController()
        const timer = line.includes("ALPHA_257") && setInterval(() => {
          if (existsSync(process.env.DT_MARKER)) ctl.abort("pause")
        }, 10)
        try { await dispatch(line,ctl.signal) } finally { clearInterval(timer) }
      }
    }
  `,
    );
    const resume = [cli, "resume", "--last", "--plain"];
    async function visit(args: string[], lines: string[]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--import", pathToFileURL(tty).href, ...args],
        {
          ...options,
          env: { ...env, DT_MARKER: marker, DT_LINES: JSON.stringify(lines) },
        },
      );
      assert.deepEqual(errors, []);
      return stdout;
    }
    const first = await visit(
      [cli, "--profile", "lead", "--plain"],
      [
        "/team team",
        "/build Inspect ALPHA_257",
        "/build Inspect BETA_257",
        "/team single",
        "/plan Inspect SOLO_259",
      ],
    );
    assert.equal(lead, 8, first.slice(-2400));
    // Observe the journal without acquiring the session's writer lease.
    db = new Store(cwd, home);
    const [{ id }] = db.list();
    const goals = new GoalQueue(db, id, () => true).list();
    assert.deepEqual(
      goals.map((g) => [g.objective, g.state]),
      [
        ["Inspect ALPHA_257", "paused"],
        ["Inspect BETA_257", "awaiting_confirmation"],
      ],
    );
    const [a, b] = goals.map((g) => g.id);
    const receipts = db.charges(id);
    assert.equal(receipts.length, 11);
    const lost = receipts.find((r) => r.finished === null)!;
    const hold = lost.estimate.input + 2 * lost.estimate.output;
    assert.ok(hold > 0);
    const second = await visit(resume, ["/build", "/goal resume " + a]);
    assert.equal(lead, 9, second.slice(-2400));
    // Query through the unmodified CLI with piped stdin after a second restart.
    const child = execFile(process.execPath, resume, options);
    let output = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.stdin!.end("/stats goalId\n/stats strategyRun\n/stats http\n/exit\n");
    assert.equal((await once(child, "close"))[0], 0);
    const http = httpStats(db, id);
    const byGoal = db.stats(id, "goalId");
    const byRun = db.stats(id, "strategyRun");
    for (const report of [byGoal, byRun, http])
      assert.ok(
        output.includes(JSON.stringify(report, null, 2)),
        output.slice(-1200),
      );
    const charges = db.charges(id);
    assert.deepEqual(charges.slice(0, 11), receipts);
    assert.equal(new Set(charges.map((r) => r.meta.accountId)).size, 1);
    assert.ok(charges[0].meta.accountId);
    assert.equal(http.httpAttempts, 13);
    assert.equal(http.httpAttempts, requestsReceived);
    assert.equal(http.logicalCalls, 12);
    assert.equal(http.retries, 1);
    const runs = db
      .events(id)
      .filter((e) => e.type === "runtime.strategy")
      .map((e) => e.data);
    assert.deepEqual(
      runs.map((r) => [r.chosen, r.task]),
      [
        ["team", a],
        ["team", b],
        ["single", undefined],
        ["single", a],
      ],
    );
    const [firstRun, secondRun, solo, resumed] = runs.map((r) => r.run);
    assert.equal(new Set(runs.map((r) => r.run)).size, 4);
    const boards = new Set();
    for (const [run, goal] of [
      [firstRun, a],
      [secondRun, b],
    ]) {
      const requests = http.latest.filter((row) => row.strategyRun === run);
      assert.ok(requests.every((row) => row.goalId === goal));
      const workers = requests.filter((row) => row.agentId !== "main");
      assert.equal(workers.length, 2);
      const board = workers[0].teamId;
      assert.ok(board);
      boards.add(board);
      assert.deepEqual(workers.map((w) => w.agentId).sort(), [
        board + "-a",
        board + "-b",
      ]);
      for (const worker of workers) {
        assert.equal(worker.teamId, board);
        assert.equal(worker.taskId, worker.agentId);
        const left = worker.model === "left";
        assert.equal(worker.agentId, board + (left ? "-a" : "-b"));
        assert.equal(worker.currency, left ? "USD" : "EUR");
        assert.equal(
          worker.costMicros,
          (left ? 320 : 420) + (run === firstRun ? 0 : 30),
        );
        assert.equal(worker.reservedMicros, null);
      }
      const coordinator = requests.filter((r) => r.agentId === "main");
      assert.ok(
        coordinator.every((row) => row.taskId === goal && row.teamId === null),
      );
      assert.deepEqual(
        coordinator.map((r) => r.costMicros),
        run === firstRun ? [0, 220, 320, null] : [520, 620, 720],
      );
    }
    assert.equal(boards.size, 2);
    const interrupted = http.latest.find((row) => row.charge === lost.id)!;
    assert.equal(interrupted.state, "aborted");
    assert.equal(interrupted.reservedMicros, hold);
    assert.equal(interrupted.strategyRun, firstRun);
    assert.equal(http.latest[0].charge, http.latest[1].charge);
    assert.equal(http.latest[0].status, 429);

    const totals = (report: typeof byGoal) =>
      Object.fromEntries(
        report.rows.map((row) => [
          row.label,
          [
            row.calls,
            row.retries,
            row.pending,
            row.byCurrency.USD.spentMicros,
            row.byCurrency.USD.reservedMicros,
            row.byCurrency.EUR?.spentMicros,
            row.byCurrency.EUR?.reservedMicros,
          ],
        ]),
      );
    const secondTeam = [5, 0, 0, 2210, 0, 450, 0];
    const independent = [1, 0, 0, 820, 0, undefined, undefined];
    assert.deepEqual(totals(byRun), {
      [firstRun]: [5, 1, 1, 860, hold, 420, 0],
      [secondRun]: secondTeam,
      [solo]: independent,
      [resumed]: [1, 0, 0, 920, 0, undefined, undefined],
    });
    assert.deepEqual(totals(byGoal), {
      [a]: [6, 1, 1, 1780, hold, 420, 0],
      [b]: secondTeam,
      "[unattributed]": independent,
    });

    // Late usage closes only the original hold, even though a different
    // strategy most recently worked on the same goal.
    await visit(resume, ["/cost reconcile " + lost.id + " 41 2"]);
    assert.equal(requestsReceived, 13);
    assert.deepEqual(totals(db.stats(id, "goalId")), {
      ...totals(byGoal),
      [a]: [6, 1, 0, 1825, 0, 420, 0],
    });
    assert.deepEqual(totals(db.stats(id, "strategyRun")), {
      ...totals(byRun),
      [firstRun]: [5, 1, 0, 905, 0, 420, 0],
    });
    assert.deepEqual(
      httpStats(db, id).latest.find((row) => row.charge === lost.id),
      {
        ...interrupted,
        costMicros: 45,
        reservedMicros: null,
      },
    );
  },
);
