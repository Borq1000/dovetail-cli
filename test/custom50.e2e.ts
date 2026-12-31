import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { Board } from "../src/runtime/board.js";
import { registerAdapter } from "../src/providers/index.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";

for (const scenario of [
  "approved",
  "wrong-path",
  "denied-file",
  "revoked",
  "unknown-role",
  "wrong-profile",
  "extra-tool",
  "argv",
]) {
  test(
    "F047 custom board intersects account, files, tools and process rules • " +
      scenario,
    async (t) => {
      const temp = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-custom-")),
      );
      const root = join(temp, "project"),
        home = join(temp, "state");
      for (const dir of [root, home]) mkdirSync(dir, { mode: 0o700 });
      execFileSync("git", ["init", "--template=", "-q"], {
        cwd: root,
        windowsHide: true,
      });
      writeFileSync(join(root, "README.md"), "fixture");
      const path = join(home, "settings.json");
      const settings = {
        custom: { read: "allow", write: "ask", process: "allow" },
        customWorkers: [
          {
            agent: "author",
            profile: "worker",
            tools: ["create_file", "test"],
            mode: "build",
            paths: ["draft.txt"],
          },
        ],
        fileRules: [
          { operation: "create_file", path: "*", decision: "allow" },
          ...(scenario === "denied-file"
            ? [
                {
                  operation: "create_file",
                  path: "draft.txt",
                  decision: "deny",
                },
              ]
            : []),
        ],
        processRules: [
          {
            tool: "test",
            executable: "node",
            argv: ["--test"],
            decision: "allow",
            worker: "ask",
          },
        ],
      };
      writeFileSync(path, JSON.stringify(settings));
      const config = new Config(home, root);
      config.trust(true);
      const db = new Store(root, home);
      t.after(() => {
        db.close();
        rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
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
      const protocol = "custom-board-" + scenario;
      let requests = 0,
        questions = 0;
      let requestedVerification = false;
      const tools: string[][] = [];
      registerAdapter(protocol, () => ({
        async listModels() {
          throw Error("unexpected lookup");
        },
        async probe() {
          throw Error("unexpected probe");
        },
        estimate() {
          return { input: 100, output: 50 };
        },
        async *generate(req) {
          requests++;
          if (requests === 3)
            requestedVerification = req.messages.some((m) =>
              m.content.includes("Missing or failed verification:"),
            );
          tools.push((req.tools ?? []).map((t) => t.name).sort());
          if (requests === 1) {
            if (scenario === "argv")
              yield {
                type: "tool.complete",
                call: {
                  id: "t",
                  name: "test",
                  arguments: { executable: "node", argv: ["--version"] },
                },
              };
            else if (scenario !== "denied-file")
              yield {
                type: "tool.complete",
                call: {
                  id: "w",
                  name: "create_file",
                  arguments: {
                    path: scenario === "wrong-path" ? "other.txt" : "draft.txt",
                    content: "fixture",
                  },
                },
              };
            else yield { type: "text.delta", text: "finished" };
          } else yield { type: "text.delta", text: "finished" };
          yield { type: "usage", usage: { input: 100, output: 50 } };
          yield { type: "completed" };
        },
      }));
      for (const id of ["worker", "lead"])
        config.save(id, {
          provider: "custom",
          protocol,
          model: id,
          baseURL: "http://127.0.0.1:1",
          capabilities: {
            tools: "yes",
            streaming: "no",
            contextTokens: 65536,
            maxOutputTokens: 512,
          },
        });
      const session = db.create("lead", "build");
      const role = scenario === "unknown-role" ? "other" : "author";
      const board = new Board(db, session.id);
      board.plan([
        {
          key: "job",
          agent: role,
          objective: "create a draft",
          paths: ["draft.txt"],
          after: [],
        },
      ]);
      const shown: string[] = [];
      t.mock.method(Terminal.prototype, "write", (s: string) => shown.push(s));
      t.mock.method(
        Terminal.prototype,
        "run",
        async function (
          this: Terminal,
          dispatch: Parameters<Terminal["run"]>[0],
        ) {
          this.ask = async (label, _, options) => {
            // Roster and delegation previews list tool names too. Revoke
            // only while the worker's actual file operation is pending.
            const edit = /\ncreate_file (\{[^\n]+\})\n/.exec(options?.preview ?? "");
            if (edit) {
              assert(options?.owner && options.owner !== "main");
              assert.deepEqual(JSON.parse(edit[1]), {
                path: "draft.txt",
                content: "fixture",
              });
              questions++;
              if (scenario === "revoked")
                writeFileSync(
                  path,
                  JSON.stringify({ ...settings, customWorkers: [] }),
                );
            }
            return label.includes("draft N") || label.includes("Номера")
              ? ""
              : "yes";
          };
          const run = (cmd: string) =>
            dispatch(cmd, new AbortController().signal);
          await run(
            "/roster create " +
              role +
              " " +
              JSON.stringify({
                mode: "build",
                profile: scenario === "wrong-profile" ? "lead" : "worker",
                instructions: "Prepare a draft",
                tools: [
                  "create_file",
                  "test",
                  ...(scenario === "extra-tool" ? ["http_get"] : []),
                ],
              }),
          );
          await run("/team team");
          await run("/permissions");
          try {
            await run("/board run");
          } catch (e) {
            if (
              !/Custom delegation denied|Worker permission revoked|File operation denied|Permission required|Command denied|No approved|No patch/i.test(
                String(e),
              )
            )
              throw e;
            shown.push(String(e));
          }
        },
      );
      await interactive({
        config,
        db,
        session,
        permission: "custom",
        plain: true,
        limits: { maxSteps: 4, maxActions: 4, timeoutMs: 30000 },
      });
      const info = shown.join("\n").slice(-1800);
      const events = db.events(session.id);
      const receipts = events.filter((e) => e.type === "permission.worker");
      if (["unknown-role", "wrong-profile", "extra-tool"].includes(scenario)) {
        assert.equal(requests, 0, info);
        assert.match(info, /Custom delegation denied/);
        assert(!events.some((e) => e.type === "worker.started"));
      } else {
        assert(requests > 0, info);
        assert.deepEqual(
          tools[0],
          scenario === "denied-file" ? ["test"] : ["create_file", "test"],
        );
        if (scenario === "approved") {
          assert.equal(questions, 1, info);
          assert.equal(requests, 3, info);
          assert(requestedVerification, info);
          assert.equal(new Board(db, session.id).list()[0].state, "blocked");
          assert(
            receipts.some(
              (e) => e.data.name === "create_file" && e.data.approved,
            ),
          );
          assert(
            events.some(
              (e) => e.type === "permission.outcome" && e.data.outcome === "ok",
            ),
          );
        } else if (scenario === "revoked") {
          assert.equal(questions, 1);
          assert(
            !events.some(
              (e) => e.type === "permission.outcome" && e.data.outcome === "ok",
            ),
          );
        } else {
          assert.equal(questions, 0);
          if (scenario === "argv")
            assert(
              receipts.some(
                (e) => e.data.reason === "processRules" && !e.data.approved,
              ),
              info,
            );
          if (scenario === "wrong-path")
            assert(
              receipts.some(
                (e) => e.data.reason === "fileRules" && !e.data.approved,
              ),
              info,
            );
        }
      }
      for (const name of ["draft.txt", "other.txt"])
        assert(!existsSync(join(root, name)));
      assert(!events.some((e) => e.type === "operation.process"));
    },
  );
}
