import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { Board } from "../src/runtime/board.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { registerAdapter } from "../src/providers/index.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";

for (const scenario of [
  "separate",
  "outside",
  "sibling",
  "policy",
  "rotate",
  "handoff",
  "case",
]) {
  test(
    "F048 restricted authors isolate reads and writes • " + scenario,
    async (t) => {
      const dir = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-author51-")),
      );
      const root = join(dir, "root"),
        home = join(dir, "state");
      for (const d of [root, home]) mkdirSync(d, { mode: 0o700 });
      let opened: Store | undefined;
      t.after(() => {
        opened?.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
      });
      execFileSync("git", ["init", "--template=", "-q"], {
        cwd: root,
        windowsHide: true,
      });
      const names = ["alpha", "bravo"];
      for (const name of names) {
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, "input.txt"), "MARKER_" + name);
      }
      writeFileSync(join(root, "AGENTS.md"), "MARKER_workspace");
      if (scenario === "policy")
        writeFileSync(
          join(home, "settings.json"),
          JSON.stringify({
            fileRules: [
              { operation: "create_file", path: "**", decision: "allow" },
              {
                operation: "create_file",
                path: "alpha/output.txt",
                decision: "deny",
              },
            ],
          }),
        );
      const config = new Config(home, root);
      config.trust(true);
      const db = new Store(root, home);
      opened = db;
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
      const packets: Record<string, string[]> = { alpha: [], bravo: [] };
      const protocol = "authors51-" + scenario;
      for (const name of names) {
        const other = names.find((n) => n !== name)!;
        registerAdapter(protocol + name, () => ({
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
            const i = packets[name].push(JSON.stringify({messages:req.messages,tools:req.tools?.map(t=>t.name)}));
            const call = (
              id: string,
              method: string,
              args: Record<string, string>,
            ) => ({
              type: "tool.complete" as const,
              call: { id, name: method, arguments: args },
            });
            if (i === 1) {
              yield call("read", "read_file", { path: name + "/input.txt" });
              yield call("foreign", "read_file", {
                path: other + "/input.txt",
              });
              yield call("head", "git_show", { commit: "HEAD" });
            } else if (i === 2 && scenario !== "policy") {
              yield call("write", "create_file", {
                path:
                  name +
                  (scenario === "sibling" ? "/other.txt" : "/output.txt"),
                content: "NEW_" + name,
              });
            } else yield { type: "text.delta", text: "finished" };
            yield { type: "usage", usage: { input: 100, output: 50 } };
            yield { type: "completed" };
          },
        }));
        config.save(name, {
          provider: "custom",
          protocol: protocol + name,
          model: name,
          baseURL: "http://127.0.0.1:1",
          capabilities: {
            tools: "yes",
            parallelTools: "yes",
            streaming: "no",
            contextTokens: 65536,
            maxOutputTokens: 512,
          },
        });
      }
      const reg = new AgentRegistry(config);
      const roles = scenario === "separate" ? names : ["alpha"];
      for (const name of roles) {
        const def = {
          mode: "build",
          profile: name,
          readPaths: [name],
          instructions: "Prepare a draft",
          tools: ["read_file", "create_file", "git_show"],
        };
        await reg.command(
          "create " + name + " " + JSON.stringify(def),
          async () => true,
        );
        for (const field of [
          "run_process",
          "git_push_local",
          "http_get",
          "deps_test",
          "team_message",
          "delete_file",
        ])
          await assert.rejects(
            reg.command(
              "edit " +
                name +
                " " +
                JSON.stringify({ tools: ["create_file", field] }),
              async () => true,
            ),
            /readPaths/,
          );
      }
      const session = db.create("alpha", "build");
      const board = new Board(db, session.id);
      let rotation: Promise<unknown> | undefined;
      if (scenario === "handoff") {
        const claim = Board.prototype.claim;
        // Another terminal commits an already approved scope change after
        // claim has validated the assignment, before the first worker starts.
        t.mock.method(
          Board.prototype,
          "claim",
          function (this: Board, ...args: Parameters<Board["claim"]>) {
            const jobs = claim.apply(this, args);
            if (jobs.length)
              rotation = reg.command(
                'edit alpha {"readPaths":["bravo"]}',
                async () => true,
              );
            return jobs;
          },
        );
      }
      board.plan(
        roles.map((agent) => ({
          key: agent,
          agent,
          objective: "Prepare a draft for " + agent,
          paths: [
            (scenario === "outside"
              ? "bravo"
              : scenario === "case"
                ? "ALPHA"
                : agent) + "/output.txt",
          ],
          after: [],
        })),
      );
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
            if (
              scenario === "rotate" &&
              shown.some(line=>line.includes("assignments"))
            )
              await reg.command(
                'edit alpha {"readPaths":["other"]}',
                async () => true,
              );
            return label.includes("draft N") || label.includes("Номера")
              ? ""
              : "yes";
          };
          for (const line of ["/team team", "/board run"]) {
            try {
              await dispatch(line, new AbortController().signal);
            } catch (e) {
              shown.push(String(e));
            }
          }
        },
      );
      await interactive({
        config,
        db,
        session,
        permission: "workspace",
        plain: true,
        limits: { maxSteps: 5, maxActions: 8, timeoutMs: 30000 },
      });
      const events = db.events(session.id);
      const info = shown.join("\n");
      if (scenario === "handoff") {
        assert(rotation);
        await rotation;
        assert.deepEqual(reg.get("alpha").readPaths, ["bravo"]);
        assert.equal(packets.alpha.length, 0, info);
        assert(!events.some((e) => e.type === "worker.started"));
        assert.match(info, /roster changed/i);
        assert.equal(new Board(db, session.id).list()[0].state, "blocked");
      } else if (["case", "outside", "rotate"].includes(scenario)) {
        assert.equal(packets.alpha.length, 0, info);
        assert.match(
          info,
          scenario === "rotate" ? /roster changed/i : /outside.*read scope/i,
        );
      } else {
        for (const name of roles) {
          const wire = packets[name].join("");
          assert(packets[name].length >= 2, info);
          assert(wire.includes("MARKER_" + name), info);
          assert(!wire.includes("MARKER_" + names.find((x) => x !== name)));
          assert(!wire.includes("MARKER_workspace"));
          assert(
            wire.includes(name + "/input.txt") && wire.includes("git_show"),
          );
        }
        const writes = events.filter(
          (e) =>
            e.type === "permission.worker" && e.data.name === "create_file",
        );
        if (scenario === "separate") {
          assert.equal(
            writes.filter((e) => e.data.approved).length,
            2,
            JSON.stringify(writes),
          );
          for (const name of roles)
            assert(
              info.includes("NEW_" + name) ||
                JSON.stringify(events).includes("NEW_" + name),
              info,
            );
        } else if (scenario === "sibling") {
          assert(
            writes.some(
              (e) => !e.data.approved && e.data.reason === "fileRules",
            ),
            JSON.stringify(writes),
          );
        } else if (scenario === "policy") {
          assert(!writes.some((e) => e.data.approved));
          assert(!packets.alpha[0].includes("create_file"));
        }
      }
      for (const name of names) {
        assert.equal(
          readFileSync(join(root, name, "input.txt"), "utf8"),
          "MARKER_" + name,
        );
        for (const target of ["other.txt", "output.txt"])
          assert(!existsSync(join(root, name, target)));
      }
    },
  );
}
