import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Team } from "../src/runtime/team.js";
import { Board } from "../src/runtime/board.js";
import { Store } from "../src/store/index.js";
import { httpStats } from "../src/store/attempts.js";

async function fixture(t: test.TestContext, scenario: "disconnect" | "stop") {
  const temp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-agent-cost-")),
  );
  const root = join(temp, "repo"),
    home = join(temp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    DOVETAIL_HOME: home,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "PATHEXT",
    "ComSpec",
  ])
    if (process.env[key]) env[key] = process.env[key];
  const options = { cwd: root, env, windowsHide: true };
  execFileSync("git", ["init", "--template=", "-q"], options);
  writeFileSync(join(root, "sample.txt"), "audit value 258");
  const errors: string[] = [],
    traffic: string[] = [];
  let release!: () => void;
  const both = new Promise<void>((ready) => {
    release = ready;
  });
  const marker = join(temp, "waiting");
  let releasePeer!: () => void;
  const stopped = new Promise<void>((ready) => {
    releasePeer = ready;
  });
  let snapshot: DatabaseSync | undefined;
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const part of req) body += part;
      const { model, messages } = JSON.parse(body);
      assert.equal(model, "same");
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.url, "/chat/completions");
      assert.notEqual(body.includes("LEFT_258"), body.includes("RIGHT_258"));
      const role = body.includes("LEFT_258")
        ? "qa"
        : body.includes("RETRY_258")
          ? "reviewer"
          : "critic";
      const retry = body.includes("RETRY_014");
      assert.equal(body.match(/MAIL_014/g)?.length ?? 0, retry ? 1 : 0);
      if (retry) assert.equal(role, "critic");
      const second = messages.at(-1).role === "tool";
      traffic.push(role);
      if (traffic.length === 2) release();
      if (traffic.length <= 2) await both;
      // A reported left job proves the stop did not cancel its sibling.
      // Keep that request open until the CLI aborts the right-hand socket.
      if (scenario === "stop" && role === "qa") await stopped;
      if (role === "critic" && second) {
        assert.match(messages.at(-1).content, /audit value 258/);
        if (scenario === "stop") {
          res.once("close", releasePeer);
          writeFileSync(marker, "ready");
        } else req.socket.destroy();
        return;
      }
      const tool = role === "critic" && !retry;
      const message = tool
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "inspect",
                type: "function",
                function: {
                  name: "read_file",
                  arguments: JSON.stringify({ path: "sample.txt" }),
                },
              },
            ],
          }
        : { role: "assistant", content: "Checked " + role };
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message,
              finish_reason: tool ? "tool_calls" : "stop",
            },
          ],
          usage: {
            prompt_tokens: role === "qa" ? 100 : role === "critic" ? 200 : 300,
            completion_tokens: 10,
          },
        }),
      );
    } catch (e) {
      errors.push(String(e));
      releasePeer();
      release();
      res.writeHead(400).end();
    }
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    snapshot?.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const config = new Config(home, root);
  config.trust(true);
  const target = {
    model: "same",
    protocol: "chat-completions" as const,
    baseURL: "http://127.0.0.1:" + addr.port,
  };
  const hold = 100000;
  config.save("local", {
    ...target,
    provider: "custom",
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 512,
    },
    tariff: {
      currency: "USD",
      input: 1,
      output: 2,
      source: "fixture",
      version: "1",
      ceiling: {
        ...target,
        expiresAt: "2099-01-01T00:00:00Z",
        maxRequestMicros: hold,
      },
    },
  });
  const seed = new Store(root, home);
  const { id } = seed.create("local", "plan");
  const board = new Board(seed, id);
  try {
    seed.append(id, "budget", { maxCost: 1, currency: "USD", strict: true });
    board.plan(
      ["left", "right"].map((key, i) => ({
        key,
        agent: i ? "critic" : "qa",
        objective: "Review " + key.toUpperCase() + "_258",
        after: [],
        paths: [],
      })),
    );
  } finally {
    seed.close();
  }
  const team = board.list()[0].board,
    left = team + "-left",
    right = team + "-right";
  // Snapshot each reservation inside the pre-dispatch intent transaction.
  // Joining the preceding runtime event checks the actual worker identity.
  snapshot = new DatabaseSync(join(home, "history.sqlite"));
  snapshot.exec(`
    CREATE TABLE before_send(charge TEXT, role TEXT, agent TEXT, attempt TEXT, held INTEGER);
    CREATE TRIGGER capture_intent AFTER INSERT ON events
      WHEN NEW.type='provider.http' AND json_extract(NEW.data,'$.result')='intent'
    BEGIN
      INSERT INTO before_send
      SELECT l.id,json_extract(l.meta,'$.role'),json_extract(l.meta,'$.agentId'),json_extract(l.meta,'$.attemptId'),l.reserved
      FROM ledger l JOIN events e ON e.session=l.session
      WHERE l.session=NEW.session AND l.finished IS NULL AND l.id=json_extract(NEW.data,'$.charge')
        AND e.type='runtime.member' AND e.seq<NEW.seq
        AND json_extract(e.data,'$.id')=json_extract(l.meta,'$.agentId')
        AND json_extract(e.data,'$.role')=json_extract(l.meta,'$.role')
        AND json_extract(e.data,'$.attempt')=json_extract(l.meta,'$.attemptId');
    END;
  `);
  const tty = join(temp, "tty.mjs");
  writeFileSync(
    tty,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}"
    import {existsSync} from "node:fs"
    import {setTimeout as delay} from "node:timers/promises"
    import assert from "node:assert/strict"
    for(const s of [process.stdin,process.stdout])Object.defineProperty(s,"isTTY",{value:true})
    Terminal.prototype.write=function(text){console.log(text)}
    Terminal.prototype.run=async function(dispatch){
      this.ask=async label=>{
        if(label.startsWith("Источник")) return "synthetic provider usage"
        if(label.startsWith("Проверенный результат")) return "fixture checked once"
        return "yes"
      }
      for(const line of JSON.parse(process.env.DT_LINES)){
        const run=dispatch(line,new AbortController().signal)
        if(process.env.DT_STOP && line==="/board run"){
          const end=Date.now()+20000
          while(!existsSync(process.env.DT_STOP)){
            assert.ok(Date.now()<end,"second request never reached provider")
            await delay(20)
          }
          const live=this.options.dashboard().members.filter(m=>m.active)
          assert.equal(live.length,2)
          const right=live.find(m=>m.role==="critic").id
          assert.ok(this.options.control("/tell "+right+" MAIL_014"))
          assert.ok(this.options.control("/agent "+right+" stop"))
        }
        await run
      }
    }
  `,
  );
  async function visit(lines: string[], stop = false) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(tty).href,
        fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "resume",
        id,
        "--plain",
      ],
      {
        ...options,
        env: {
          ...env,
          DT_STOP: stop ? marker : "",
          DT_LINES: JSON.stringify([...lines, "/stats http"]),
        },
        timeout: 35000,
      },
    );
    assert.deepEqual(errors, []);
    const db = new Store(root, home);
    try {
      const http = httpStats(db, id);
      assert.ok(
        stdout.includes(JSON.stringify(http, null, 2)),
        stdout.slice(-2200),
      );
      const charges = db.charges(id);
      const captured = snapshot!.prepare("SELECT * FROM before_send").all();
      assert.equal(captured.length, traffic.length);
      assert.equal(charges.length, traffic.length);
      for (const { id: charge, meta } of charges) {
        const row = captured.find((c) => c.charge === charge)!;
        assert.ok(row);
        assert.equal(row.held, hold);
        assert.equal(row.agent, row.role === "qa" ? left : right);
        assert.equal(meta.teamId, team);
        assert.equal(meta.model, "same");
        assert.deepEqual(
          [meta.role, meta.agentId, meta.attemptId],
          [row.role, row.agent, row.attempt],
        );
        const hit = http.latest.find((a) => a.charge === charge)!;
        assert.deepEqual(
          [hit.role, hit.agentId, hit.attemptId],
          [row.role, row.agent, row.attempt],
        );
      }
      const workers = new Team(db, id);
      assert.deepEqual(db.budget(id), {
        maxCost: 1,
        currency: "USD",
        strict: true,
      });
      return {
        stdout,
        members: workers.list(),
        mail: workers.inbox(),
        history: workers.history(right),
        jobs: new Board(db, id).list(),
        charges,
        http: http.latest,
        usage: db.usage(id),
        agents: db.stats(id, "agentId").rows,
        attempts: db.stats(id, "attemptId").rows,
      };
    } finally {
      db.close();
    }
  }
  return { visit, traffic, hold, left, right, id, root, home };
}

test(
  "F258 two concurrent agents on one model retain paid and lost attempts through CLI restart and reassignment",
  { timeout: 120000 },
  async (t) => {
    const { visit, traffic, hold, left, right } = await fixture(
      t,
      "disconnect",
    );
    const first = await visit(["/team team", "/board run"]);
    assert.deepEqual(traffic.slice(0, 2).sort(), ["critic", "qa"]);
    assert.deepEqual(traffic.slice(2), ["critic"]);
    assert.deepEqual(
      first.jobs.map((j) => j.state),
      ["reported", "blocked"],
    );
    const lost = first.http.find((a) => a.state === "network")!;
    assert.equal(lost.agentId, right);
    assert.equal(lost.role, "critic");
    assert.equal(lost.reservedMicros, hold);
    assert.equal(lost.costMicros, null);
    assert.deepEqual(first.usage.byCurrency.USD, {
      spentMicros: 340,
      reservedMicros: hold,
    });
    // Reassignment takes effect when the board is saved. The old discussion
    // and log must already be inaccessible before the next worker starts.
    const waiting = await visit([
      "/team team",
      "/board retry right reviewer RETRY_258",
      "/agent " + right + " log",
      "/agent " + right + " open",
      "/agent main",
    ]);
    assert.match(waiting.stdout, /Agent session unavailable/);
    assert.doesNotMatch(waiting.stdout, /audit value 258/);
    assert.deepEqual(waiting.history, []);
    assert.ok(!waiting.members.some((m) => m.id === right));
    assert.deepEqual(waiting.jobs.map((j) => j.state), ["reported", "waiting"]);
    assert.equal(traffic.length, 3);
    const second = await visit(["/team team", "/board run"]);
    assert.deepEqual(traffic.slice(3), ["reviewer"]);
    assert.deepEqual(second.jobs[0], first.jobs[0]);
    assert.equal(second.jobs[1].state, "reported");
    assert.deepEqual(second.charges.slice(0, 3), first.charges);
    const next = second.http.at(-1)!;
    assert.equal(next.agentId, right);
    assert.equal(next.role, "reviewer");
    assert.notEqual(next.attemptId, lost.attemptId);
    assert.equal(second.attempts.length, 3);
    assert.deepEqual(
      second.attempts.find((a) => a.label === lost.attemptId)!.byCurrency.USD,
      { spentMicros: 220, reservedMicros: hold },
    );
    assert.deepEqual(
      second.attempts.find((a) => a.label === next.attemptId)!.byCurrency.USD,
      { spentMicros: 320, reservedMicros: 0 },
    );
    assert.deepEqual(
      second.agents.find((a) => a.label === left)!.byCurrency.USD,
      { spentMicros: 120, reservedMicros: 0 },
    );
    assert.deepEqual(
      second.agents.find((a) => a.label === right)!.byCurrency.USD,
      { spentMicros: 540, reservedMicros: hold },
    );
    const final = await visit(["/cost reconcile " + lost.charge + " 41 2"]);
    assert.equal(traffic.length, 4);
    assert.equal(final.usage.pending, 0);
    assert.deepEqual(final.usage.byCurrency.USD, {
      spentMicros: 705,
      reservedMicros: 0,
    });
    assert.deepEqual(
      final.attempts.find((a) => a.label === lost.attemptId)!.byCurrency.USD,
      { spentMicros: 265, reservedMicros: 0 },
    );
    assert.deepEqual(
      final.http.find((a) => a.charge === lost.charge),
      { ...lost, costMicros: 45, reservedMicros: null },
    );
  },
);

test(
  "F007 F014 rejected delivery across a role change preserves retry capacity, old mail and the history boundary",
  { timeout: 120000 },
  async (t) => {
    const { visit, traffic, right } = await fixture(t, "stop");
    const first = await visit(["/team team", "/board run"], true);
    assert.equal(first.mail.length, 1);
    for (let i = 0; i < 2; i++) {
      const refused = await visit([
        "/team team",
        ...(i ? [] : [
          "/board retry right reviewer RETRY_258",
          "/board retry left qa Verify independently",
        ]),
        "/board run",
      ]);
      assert.deepEqual(traffic.slice(3), ["qa"]);
      assert.equal(refused.jobs[0].state, "reported");
      assert.equal(refused.jobs[0].tries, 2);
      assert.deepEqual(refused.mail, first.mail);
      assert.equal(refused.jobs[1].tries, 1);
      assert.equal(refused.jobs[1].state, "waiting");
      assert.match(refused.stdout, /different role/);
      assert.deepEqual(refused.history, []);
    }
    const recovered = await visit([
      "/team team",
      "/board retry right critic RETRY_014",
      "/board run",
    ]);
    assert.deepEqual(traffic.slice(3), ["qa", "critic"]);
    assert.deepEqual(recovered.mail, []);
    assert.equal(recovered.jobs[1].tries, 2);
    assert.equal(recovered.jobs[1].state, "reported");
    assert.ok(recovered.members.some((m) => m.id === right));
    assert.doesNotMatch(JSON.stringify(recovered.history), /audit value 258/);
  },
);

test(
  "F014 selective stop, durable inbox and safe retry across CLI restarts",
  { timeout: 120000 },
  async (t) => {
    const { visit, traffic, hold, left, right, id, root, home } = await fixture(
      t,
      "stop",
    );
    const first = await visit(["/team team", "/board run"], true);
    assert.deepEqual(traffic.slice(0, 2).sort(), ["critic", "qa"]);
    assert.deepEqual(traffic.slice(2), ["critic"]);
    assert.deepEqual(
      first.jobs.map((j) => j.state),
      ["reported", "blocked"],
      first.stdout.slice(-3000),
    );
    const worker = first.members.find((m) => m.id === right)!;
    assert.equal(worker.state, "cancelled");
    assert.equal(worker.task, first.jobs[1].objective);
    assert.ok(
      first.history.some(
        (e) => e.type === "runtime.activity" && e.data.type === "tool.result",
      ),
    );
    assert.doesNotMatch(JSON.stringify(first.history), /LEFT_258/);
    assert.equal(worker.requests, 2);
    assert.equal(worker.costMicros, 220);
    assert.equal(worker.pending, 1);
    assert.deepEqual(
      first.mail.map((m) => [m.to, m.text, m.state]),
      [[right, "MAIL_014", "queued"]],
    );
    const pending = first.http.find((h) => h.state === "aborted")!;
    assert.equal(pending.attemptId, worker.attempt);
    assert.equal(pending.reservedMicros, hold);
    // Simulate an interrupted external operation via the durable journal.
    // The provider reservation has its own independent reconciliation path.
    const db = new Store(root, home);
    try {
      db.resume(id);
      db.begin(id, "effect-014", {
        name: "fixture",
        agentId: right,
        attemptId: worker.attempt,
      });
    } finally {
      db.close();
    }
    const blocked = await visit([
      "/agents",
      "/agent " + right + " log",
      "/mail",
      "/team team",
      "/board retry right critic RETRY_014",
      "/board run",
    ]);
    assert.match(blocked.stdout, /effect is unknown \(effect-014\)/);
    assert.ok(
      blocked.stdout.includes(JSON.stringify(first.history, null, 2)),
      blocked.stdout.slice(0, 2000),
    );
    assert.ok(blocked.stdout.includes(JSON.stringify(first.mail, null, 2)));
    assert.deepEqual(blocked.members, first.members);
    assert.deepEqual(blocked.mail, first.mail);
    assert.deepEqual(blocked.charges, first.charges);
    assert.equal(blocked.jobs[1].tries, 1);
    assert.equal(traffic.length, 3);
    const retried = await visit(["/continue", "/team team", "/board run"]);
    assert.deepEqual(traffic.slice(3), ["critic"], retried.stdout.slice(-3000));
    const check = new Store(root, home);
    try {
      assert.deepEqual(check.unknown(id), []);
      assert.deepEqual(
        check
          .events(id)
          .filter(
            (e) =>
              e.type === "operation.finished" &&
              e.data.operationId === "effect-014",
          )
          .map((e) => e.data.result.reconciliation),
        ["fixture checked once"],
      );
    } finally {
      check.close();
    }
    assert.deepEqual(retried.jobs[0], first.jobs[0]);
    assert.equal(
      retried.jobs[1].state,
      "reported",
      retried.stdout.slice(-3000),
    );
    assert.equal(retried.jobs[1].tries, 2);
    assert.notEqual(retried.jobs[1].attempt, first.jobs[1].attempt);
    assert.deepEqual(retried.mail, []);
    assert.deepEqual(
      retried.history
        .filter((e) => e.type === "runtime.receipt")
        .map((e) => [e.data.ids, e.data.state]),
      ["delivered", "dispatched", "accepted"].map((state) => [
        [first.mail[0].id],
        state,
      ]),
    );
    const next = retried.members.find((m) => m.id === right)!;
    assert.notEqual(next.attempt, worker.attempt);
    assert.deepEqual(
      retried.members.find((m) => m.id === left),
      first.members.find((m) => m.id === left),
    );
    assert.deepEqual(retried.charges.slice(0, 3), first.charges);
    assert.deepEqual(
      retried.attempts.find((a) => a.label === worker.attempt)!.byCurrency.USD,
      { spentMicros: 220, reservedMicros: hold },
    );
    assert.deepEqual(
      retried.attempts.find((a) => a.label === next.attempt)!.byCurrency.USD,
      { spentMicros: 220, reservedMicros: 0 },
    );
    assert.deepEqual(
      retried.agents.find((a) => a.label === right)!.byCurrency.USD,
      { spentMicros: 440, reservedMicros: hold },
    );
  },
);
