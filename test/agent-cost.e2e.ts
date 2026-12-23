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
import { Board } from "../src/runtime/board.js";
import { Store } from "../src/store/index.js";
import { httpStats } from "../src/store/attempts.js";

test(
  "F258 two concurrent agents on one model retain paid and lost attempts through CLI restart and reassignment",
  { timeout: 120000 },
  async (t) => {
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
        const second = messages.at(-1).role === "tool";
        traffic.push(role);
        if (traffic.length === 2) release();
        if (traffic.length <= 2) await both;
        if (role === "critic" && second) {
          assert.match(messages.at(-1).content, /audit value 258/);
          req.socket.destroy();
          return;
        }
        const message =
          role === "critic"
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
                finish_reason: role === "critic" ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens:
                role === "qa" ? 100 : role === "critic" ? 200 : 300,
              completion_tokens: 10,
            },
          }),
        );
      } catch (e) {
        errors.push(String(e));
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
    for(const s of [process.stdin,process.stdout])Object.defineProperty(s,"isTTY",{value:true})
    Terminal.prototype.write=function(text){console.log(text)}
    Terminal.prototype.run=async function(dispatch){
      this.ask=async label=>label.startsWith("Источник")?"synthetic provider usage":"yes"
      for(const line of JSON.parse(process.env.DT_LINES))await dispatch(line,new AbortController().signal)
    }
  `,
    );
    async function visit(lines: string[]) {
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
          env: { ...env, DT_LINES: JSON.stringify([...lines, "/stats http"]) },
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
        return {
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
    const second = await visit([
      "/team team",
      "/board retry right reviewer RETRY_258",
      "/board run",
    ]);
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
