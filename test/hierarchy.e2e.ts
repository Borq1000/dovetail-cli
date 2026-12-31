import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Store } from "../src/store/index.js";
import { Board } from "../src/runtime/board.js";
import { Team } from "../src/runtime/team.js";
import { discussion } from "../src/runtime/discussion.js";
import { Config } from "../src/config.js";
import { AgentRegistry } from "../src/runtime/registry.js";

for (const scenario of [
  "nested",
  "cancel",
  "decline",
  "steer",
  "quota",
  "allocation",
  "default",
  "policy",
  "roster",
  "revoke",
  "overdepth",
] as const)
  test(
    "F012 CLI with restricted read-only hierarchy and local HTTP model: " +
      scenario,
    async (t) => {
      const tmp = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-hierarchy-")),
      );
      const home = join(tmp, "home"),
        root = join(tmp, "repo");
      mkdirSync(home, { mode: 0o700 });
      mkdirSync(root);
      let state: Store | undefined;
      t.after(() => {
        state?.close();
        rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
      });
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
      execFileSync("git", ["init", "--template=", "-q"], {
        cwd: root,
        env,
        windowsHide: true,
      });
      writeFileSync(join(root, "source.txt"), "measured sample");
      const errors: string[] = [],
        seen: string[] = [];
      let lead = 0;
      const server = createServer(async (req, res) => {
        try {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const { tools, messages } = JSON.parse(raw);
          if (scenario === "policy")
            assert.doesNotMatch(raw, /Stop and review/);
          const names: string[] = tools.map((x: any) => x.function.name);
          const call = (name: string, args: unknown) => ({
            role: "assistant",
            content: null,
            tool_calls: [
              {
                type: "function",
                id: "tool_" + seen.length,
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          });
          const answer = (content: string) => ({ role: "assistant", content });
          const last = messages.at(-1);
          let message;
          if (names.includes("team_plan")) {
            seen.push("main");
            lead++;
            if (lead === 1)
              message = call("team_plan", {
                assignments: [
                  {
                    key: "inspect",
                    agent: "captain",
                    paths: [],
                    after: [],
                    objective: "FIRST_123 Review the design",
                    // Strict reservation 65536 + one settled request of 110.
                    // The second receipt must prevent all further attempts.
                    ...(scenario === "allocation"
                      ? { allocation: { maxCost: 0.065646 } }
                      : {}),
                  },
                ],
              });
            else if (lead === 2) message = call("team_run", {});
            else if (scenario === "roster") {
              assert.match(last.content, /roster changed/i);
              message = answer("Stopped after roster change");
            } else {
              assert.match(
                last.content,
                scenario === "nested" || scenario === "default"
                  ? /Captain findings/
                  : /blocked/,
              );
              message = answer("Coordinator summary");
            }
          } else {
            assert.doesNotMatch(
              raw,
              /MAIN_ONLY_MARKER|team_run|team_plan|team_retry/,
            );
            const role = raw.includes("FIRST_123")
              ? "captain"
              : raw.includes("SECOND_123")
                ? "reviewer"
                : "critic";
            seen.push(role);
            const allow =
              role !== "critic" &&
              !["default", "roster"].includes(scenario) &&
              !(scenario === "overdepth" && role === "reviewer");
            assert.deepEqual(
              names.sort(),
              allow ? ["read_file", "team_consult"] : ["read_file"],
            );
            if (allow) {
              const schema = tools.find(
                (x: any) => x.function.name === "team_consult",
              ).function.parameters;
              assert.deepEqual(
                schema.properties.agent.enum.sort(),
                role === "captain" ? ["critic", "reviewer"] : ["critic"],
              );
            }
            if (role === "captain") {
              if (scenario === "roster") {
                assert.equal(
                  seen.filter((x) => x === "captain").length,
                  1,
                  "stale specialist sent a second request",
                );
                await new AgentRegistry(new Config(home, root)).command(
                  'edit captain {"tools":[]}',
                  async () => true,
                );
                message = call("read_file", { path: "source.txt" });
              } else if (!allow || last.role === "tool") {
                if (scenario === "nested")
                  assert.match(last.content, /Reviewer findings/);
                message = answer("Captain findings");
              } else
                message = call("team_consult", {
                  agent: "reviewer",
                  objective: "SECOND_123 Check assumptions",
                });
            } else if (role === "reviewer") {
              // At depth two the server intentionally requests an unoffered
              // third level. The CLI must reject it before any prompt or work.
              if (scenario === "revoke") {
                const other = new Config(home, root);
                other.trust(false);
                other.trust(true);
              }
              if (last.role === "tool") {
                assert.match(last.content, /Critic findings/);
                message = answer("Reviewer findings");
              } else
                message = call("team_consult", {
                  agent: "critic",
                  objective: "THIRD_123 Read sample",
                });
            } else {
              assert.match(raw, /THIRD_123/);
              if (last.role === "tool") {
                assert.match(last.content, /measured sample/);
                message = answer("Critic findings");
              } else message = call("read_file", { path: "source.txt" });
            }
          }
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              choices: [
                {
                  message,
                  finish_reason:
                    "tool_calls" in message ? "tool_calls" : "stop",
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            }),
          );
        } catch (error) {
          errors.push(String(error).slice(0, 1000));
          res.writeHead(400);
          res.end("Unexpected request");
        }
      });
      server.keepAliveTimeout = 120000;
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      const address = server.address();
      assert(address && typeof address !== "string");
      const profile = {
        protocol: "chat-completions",
        model: "local",
        baseURL: "http://127.0.0.1:" + address.port,
      };
      writeFileSync(
        join(home, "profiles.json"),
        JSON.stringify({
          version: 1,
          defaultProfile: "local",
          profiles: {
            local: {
              ...profile,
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
                output: 1,
                source: "fixture",
                version: "1",
                ceiling: {
                  ...profile,
                  expiresAt: "2099-01-01T00:00:00Z",
                  maxRequestMicros: 65536,
                },
              },
            },
          },
        }),
      );
      if (scenario === "nested")
        writeFileSync(
          join(home, "hooks.json"),
          JSON.stringify({
            version: 1,
            rules: [
              { event: "SubagentStart", action: "log" },
              { event: "SubagentStop", action: "log" },
            ],
          }),
        );
      const steps = [
        "/trust on",
        ...(scenario === "nested" ? ["/hooks enable user"] : []),
        "/plan",
        "/budget 2 USD strict",
        "/roster clone qa captain",
        "/roster edit captain " +
          JSON.stringify({
            tools: ["team_consult", "read_file"],
            maxCost: scenario === "quota" ? 0.065536 : 1,
          }),
        "/roster team create council captain,reviewer,critic,backend",
        "/team team council" +
          (["default", "roster"].includes(scenario)
            ? ""
            : scenario === "overdepth"
              ? " --depth 2"
              : " --depth 3"),
        ...(scenario === "allocation" ? ["/team allocations on"] : []),
        "MAIN_ONLY_MARKER examine design",
        ...(scenario === "policy"
          ? [
              '/roster edit captain {"instructions":"Changed assignment policy"}',
              "/board retry inspect captain Check the same task",
              "/board run",
            ]
          : []),
        "/board",
      ];
      const keyboard = join(tmp, "keyboard.mjs");
      // Only terminal input is injected. Real CLI, JSON transport, broker, Git
      // snapshots, SQLite reservations, consent and cancellation remain in use.
      writeFileSync(
        keyboard,
        `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}"
    import assert from "node:assert/strict"
    Object.defineProperty(process.stdin,"isTTY",{value:true})
    Object.defineProperty(process.stdout,"isTTY",{value:true})
    Terminal.prototype.write=function(text){console.log(text)}
    Terminal.prototype.run=async function(dispatch){
      const scenario=${JSON.stringify(scenario)}
      let approvals=0
      this.ask=async()=>{
        const board=this.options.dashboard()
        if(board.decisions?.at(-1)?.action==="delegation"){
          approvals++
          if(approvals===2 && scenario==="decline") return "no"
          if(approvals===2 && ["steer", "policy"].includes(scenario)){
            const parent=board.members.find(m=>m.role==="captain"&&m.active)
            assert.ok(this.options.control("/tell "+parent.id+" Stop and review"))
          }
          if(approvals===3 && scenario==="cancel"){
            const parent=board.members.find(m=>m.role==="captain"&&m.active)
            assert.ok(this.options.control("/agent "+parent.id+" stop"))
          }
        }
        return "yes"
      }
      for(const line of ${JSON.stringify(steps)})await dispatch(line,new AbortController().signal)
      if(scenario==="allocation"){
        const owner=this.options.dashboard().members.find(m=>m.role==="captain")
        for(const command of ["/agent "+owner.id+" open","FOLLOWUP_123","/agent main",
          "/board retry inspect critic Check again","/board run"])
          await dispatch(command,new AbortController().signal)
        assert.equal(approvals,4)
      }else assert.equal(approvals,["default","roster"].includes(scenario)?1:["decline","steer","policy","quota","revoke","overdepth"].includes(scenario)?2:3)
      assert.ok(this.options.dashboard().members.every(m=>!m.active))
    }
  `,
      );
      const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--import", pathToFileURL(keyboard).href, cli, "--plain"],
        {
          cwd: root,
          env,
          windowsHide: true,
          timeout: 90000,
        },
      ).catch((e) => {
        throw Error(
          JSON.stringify({ errors, seen }) +
            "\n" +
            e.stdout.slice(-3000) +
            "\n" +
            e.stderr,
        );
      });
      assert.deepEqual(errors, []);
      const db = new Store(root, home);
      state = db;
      const { id } = db.resume();
      const [job] = new Board(db, id).list();
      const members = new Team(db, id).list();
      if (scenario === "allocation") {
        assert.deepEqual(seen, ["main", "main", "captain", "reviewer", "main"]);
        assert.equal(job.agent, "critic");
        assert.equal(job.tries, 2);
        assert.equal(job.state, "blocked");
        assert.deepEqual(job.allocation, { maxCost: 0.065646 });
        assert.deepEqual(
          job.consultations?.map((j) => j.state),
          ["blocked", "blocked"],
        );
        const owner = job.board + "-" + job.key;
        const attempts = db
          .runtimeEvents(id)
          .filter(
            (e) =>
              e.type === "runtime.member" &&
              e.data.id === owner &&
              e.data.ended,
          );
        assert.deepEqual(
          attempts.map((e) => e.data.role),
          ["captain", "captain", "critic"],
        );
        for (const event of attempts.slice(1))
          assert.match(event.data.problem, /spending allowance/);
        const work = db
          .stats(id, "teamId")
          .rows.find((x) => x.label === job.board)!;
        assert.equal(work.calls, 2);
        assert.equal(work.byCurrency.USD.spentMicros, 220);
        assert.equal(db.usage(id).byCurrency.USD.spentMicros, 550);
        assert.equal(db.usage(id).pending, 0);
        assert.equal(db.budgetStatus(id)?.completionMicros, undefined);
        return;
      }
      const captain = members.find((x) => x.role === "captain")!;
      const reviewer = members.find((x) => x.role === "reviewer");
      const critic = members.find((x) => x.role === "critic");
      assert.equal(captain.parent, "main");
      assert.equal(db.usage(id).calls, seen.length);
      assert.equal(db.budgetStatus(id)?.completionMicros, undefined);
      if (scenario === "overdepth") {
        // The unauthorized tool makes the reviewer's HTTP answer invalid.
        // Its counters are not a trusted final receipt. Keep the full hold.
        assert.ok(reviewer);
        assert.equal(db.usage(id).pending, 1);
        assert.equal(db.usage(id).byCurrency.USD.reservedMicros, 65536);
        assert.equal(db.usage(id).byCurrency.USD.spentMicros, 440);
        assert.deepEqual(
          db
            .charges(id)
            .filter((r) => r.actual === null)
            .map((r) => r.meta.agentId),
          [reviewer.id],
        );
      } else {
        assert.equal(
          db.usage(id).byCurrency.USD.spentMicros,
          110 * seen.length,
        );
        assert.equal(db.usage(id).pending, 0);
      }
      assert.equal(
        job.state,
        scenario === "nested" || scenario === "default"
          ? "reported"
          : scenario === "policy" ? "waiting" : "blocked",
      );
      if (scenario === "nested") {
        assert.deepEqual(seen, [
          "main",
          "main",
          "captain",
          "reviewer",
          "critic",
          "critic",
          "reviewer",
          "captain",
          "main",
        ]);
        assert.equal(reviewer?.parent, captain.id);
        assert.equal(critic?.parent, reviewer?.id);
        const hooks = db.hookEvents(id).map((e) => e.data);
        assert.equal(hooks.length, 6);
        for (const child of [captain, reviewer!, critic!]) {
          const parent = members.find((m) => m.id === child.parent)!;
          const pair = hooks.filter((h) => h.attemptId === child.attempt);
          assert.deepEqual(pair.map((h) => h.event), [
            "SubagentStart",
            "SubagentStop",
          ]);
          for (const event of pair) {
            assert.equal(event.parentId, parent.id);
            assert.equal(event.parentAttemptId, parent.attempt);
            assert.equal(event.role, child.role);
          }
        }
        assert.deepEqual(hooks[0].scope.tools, ["team_consult", "read_file"]);
        assert.equal(hooks[0].quota.maxCost, 1);
        assert.deepEqual(hooks[2].ancestors, [
          { agentId: captain.id, maxCost: 1 },
          { agentId: reviewer!.id },
        ]);
        assert.deepEqual(
          job.consultations?.map((j) => j.state),
          ["reported", "reported"],
        );
        const receipt = db
          .charges(id)
          .find((x) => x.meta.agentId === critic?.id)!;
        assert.deepEqual(receipt.meta.ancestorIds, [captain.id, reviewer?.id]);
        const config = new Config(home, root);
        assert.throws(
          () =>
            discussion(db, id, config, new AgentRegistry(config), critic!.id),
          /session unavailable/,
        );
      } else if (scenario === "roster") {
        assert.deepEqual(seen, ["main", "main", "captain", "main"]);
        assert.ok(
          !new Team(db, id)
            .history(captain.id)
            .some(
              (e) =>
                e.type === "runtime.activity" &&
                e.data.type === "tool.result" &&
                String(e.data.detail).includes("measured sample"),
            ),
        );
      } else if (scenario === "revoke") {
        assert.deepEqual(seen, ["main", "main", "captain", "reviewer"]);
        assert.equal(job.consultations?.[0].state, "blocked");
        assert.equal(critic, undefined);
      } else if (scenario === "overdepth") {
        assert.deepEqual(seen, ["main", "main", "captain", "reviewer", "main"]);
        assert.deepEqual(
          job.consultations?.map((c) => c.state),
          ["blocked"],
        );
        assert.equal(critic, undefined);
      } else if (scenario === "cancel") {
        assert.equal(captain.state, "cancelled");
        assert.equal(reviewer?.state, "cancelled");
        assert.deepEqual(
          job.consultations?.map((j) => j.state),
          ["blocked", "blocked"],
        );
        assert.equal(critic, undefined);
      } else {
        assert.ok(!seen.includes("reviewer") && !seen.includes("critic"));
        if (scenario === "default") assert.equal(job.consultations, undefined);
        else {
          assert.equal(job.consultations?.[0].state, "blocked");
          assert.equal(captain.state, "blocked");
          assert.deepEqual(seen, ["main", "main", "captain", "main"]);
        }
        if (scenario === "decline") assert.equal(reviewer, undefined);
        if (scenario === "steer" || scenario === "policy") {
          if (scenario === "policy") {
            // Recipient validation precedes both approval and lease acquisition.
            assert.match(stdout, /Mailbox recipient changed/);
            assert.equal(job.tries, 1);
            assert.equal(job.attempt, "");
            assert.equal(job.started, undefined);
            assert.equal(job.report, undefined);
          }
          assert.equal(reviewer, undefined);
          const [pending] = new Team(db, id).inbox(captain.id);
          assert.equal(pending.text, "Stop and review");
          assert.notEqual(pending.state, "accepted");
        }
        if (scenario === "quota") assert.ok(reviewer);
      }
    },
  );
