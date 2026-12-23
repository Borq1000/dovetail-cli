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
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Board } from "../src/runtime/board.js";
import { Store } from "../src/store/index.js";

test(
  "F005 F083 two authors keep distinct routes, effort and strict allowances on a shared account",
  { timeout: 90000 },
  async (t) => {
    const temp = realpathSync.native(
      mkdtempSync(join(tmpdir(), "dt-authors-")),
    );
    const root = join(temp, "project"),
      home = join(temp, "state");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    t.after(() =>
      rmSync(temp, { force: true, recursive: true, maxRetries: 4 }),
    );
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      DOVETAIL_HOME: home,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    execFileSync("git", ["init", "--template=", "-q"], {
      cwd: root,
      env,
      windowsHide: true,
    });
    writeFileSync(join(root, "sample.txt"), "shared sample");
    const config = new Config(home, root);
    config.trust(true);
    const routes = [
      {
        role: "violet",
        profile: "west",
        model: "first-v1",
        effort: "low",
        window: 32768,
        maxCost: 0.1,
        output: 512,
      },
      {
        role: "quartz",
        profile: "east",
        model: "second-v3",
        effort: "high",
        window: 65536,
        maxCost: 0.3,
        output: 1024,
      },
    ];
    const traffic: string[] = [],
      errors: string[] = [];
    let release!: () => void;
    const started = new Promise<void>((ready) => {
      release = ready;
    });
    const timer = setTimeout(release, 30000);
    t.after(() => clearTimeout(timer));
    for (const route of routes) {
      const server = createServer(async (req, res) => {
        try {
          let raw = "";
          for await (const part of req) raw += part;
          const body = JSON.parse(raw);
          assert.equal(req.url, "/" + route.profile + "/chat/completions");
          assert.equal(body.model, route.model);
          assert.equal(body.reasoning_effort, route.effort);
          assert.equal(body.max_tokens, route.output);
          assert.ok(
            body.tools.some((x: any) => x.function.name === "replace_text"),
          );
          assert.ok(raw.includes("PRIVATE_" + route.role));
          assert.ok(
            !raw.includes("PRIVATE_" + routes.find((r) => r !== route)!.role),
          );
          const first = !traffic.includes(route.profile);
          traffic.push(route.profile);
          if (traffic.length === 2) release();
          await started;
          assert.equal(
            new Set(traffic).size,
            2,
            "expected overlapping requests",
          );
          if (!first) {
            assert.equal(route.profile, "east");
            assert.match(body.messages.at(-1).content, /shared sample/);
          }
          const message = first
            ? {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "sample",
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: JSON.stringify({ path: "sample.txt" }),
                    },
                  },
                ],
              }
            : { role: "assistant", content: "inspected input" };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                { message, finish_reason: first ? "tool_calls" : "stop" },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            }),
          );
        } catch (e) {
          errors.push(String(e));
          res.writeHead(400).end();
          release();
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      const target = {
        protocol: "chat-completions" as const,
        model: route.model,
        baseURL: "http://127.0.0.1:" + addr.port + "/" + route.profile,
      };
      config.save(route.profile, {
        ...target,
        provider: "custom",
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: route.window,
          maxOutputTokens: route.output,
          effort: ["low", "high"],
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
            maxRequestMicros: 100000,
          },
        },
      });
    }
    const keyboard = join(temp, "terminal.mjs");
    writeFileSync(
      keyboard,
      `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    for(const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,"isTTY",{value:true});
    Terminal.prototype.run=async function(dispatch){
      this.ask=async label=>label.includes("draft N")?"":"yes";
      for(const line of JSON.parse(process.env.DT_LINES)) await dispatch(line,new AbortController().signal);
    };
  `,
    );
    async function visit(wrong: boolean) {
      const db = new Store(root, home);
      const { id } = db.create("east", "build");
      db.append(id, "budget", { maxCost: 1, currency: "USD", strict: true });
      const board = new Board(db, id);
      board.plan(
        routes.map((r) => ({
          key: r.role,
          agent: r.role,
          profile: wrong ? "east" : r.profile,
          objective: "PRIVATE_" + r.role,
          paths: [r.role + ".ts"],
          after: [],
        })),
      );
      const team = board.list()[0].board;
      db.close();
      const lines = [
        ...(wrong
          ? routes.map(
              (r) =>
                "/roster create " +
                r.role +
                " " +
                JSON.stringify({
                  mode: "build",
                  profile: r.profile,
                  effort: r.effort,
                  instructions: "Inspect the assigned module.",
                  maxCost: r.maxCost,
                }),
            )
          : []),
        "/permissions workspace",
        "/team team",
        "/board run",
        "/board",
        "/usage",
      ];
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          pathToFileURL(keyboard).href,
          fileURLToPath(new URL("../src/cli.js", import.meta.url)),
          "resume",
          id,
          "--plain",
        ],
        {
          cwd: root,
          env: { ...env, DT_LINES: JSON.stringify(lines) },
          timeout: 45000,
          windowsHide: true,
        },
      );
      const after = new Store(root, home);
      try {
        return {
          events: after.events(id),
          charges: after.charges(id),
          stdout,
          team,
        };
      } finally {
        after.close();
      }
    }
    const blocked = await visit(true);
    assert.match(blocked.stdout, /Specialist profile is fixed/);
    assert.deepEqual(blocked.charges, []);
    assert.deepEqual(traffic, []);
    const { events, charges, stdout, team } = await visit(false);
    assert.deepEqual(errors, []);
    assert.deepEqual(traffic.slice(0, 2).sort(), ["east", "west"], stdout);
    assert.deepEqual(traffic.slice(2), ["east"], stdout);
    assert.equal(charges.length, 3);
    for (const route of routes) {
      const agent = team + "-" + route.role;
      const records = charges.filter((c) => c.meta.agentId === agent);
      assert.equal(records.length, route.profile === "west" ? 1 : 2);
      for (const c of records) {
        assert.equal(c.meta.model, route.model);
        assert.equal(c.meta.baseURL, config.profile(route.profile)!.baseURL);
        assert.equal(c.meta.role, route.role);
        assert.equal(c.meta.teamId, team);
        assert.equal(c.estimate.output, route.output);
        assert.equal(c.overrunMicros, 0);
        assert.ok(c.finished);
        assert.equal((c as any).cost, 120);
      }
      const report = events.find(
        (e) => e.type === "worker.candidate" && e.data.agent === agent,
      )?.data;
      assert.ok(report, stdout);
      assert.equal(report.profile, route.profile);
      assert.equal(report.model, route.model);
      assert.equal(report.baseURL, config.profile(route.profile)!.baseURL);
      assert.equal(report.effort, route.effort);
      assert.equal(report.window, route.window);
      assert.equal(report.code === 4, route.profile === "west");
    }
  },
);
