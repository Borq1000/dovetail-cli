import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { Board } from "../src/runtime/board.js";
import { registerAdapter } from "../src/providers/index.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";

for (const agent of ["main", "alpha", "specialist named main"])
  test(
    "F064 /roots in interactive build with exact permission in the issuing project • " +
      agent,
    async (t) => {
      const collision = agent === "specialist named main";
      const owner = collision ? "main" : agent;
      const worker = agent !== "main";
      const base = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-refcli-")),
      );
      const root = join(base, "repo"),
        home = join(base, "state"),
        ref = join(base, "API reference");
      for (const dir of [root, home, ref]) mkdirSync(dir, { mode: 0o700 });
      execFileSync("git", ["init", "--template=", "-q"], {
        cwd: root,
        windowsHide: true,
      });
      writeFileSync(join(root, "README.md"), "fixture");
      writeFileSync(join(ref, "API.md"), "UNIQUE_REFERENCE_822");
      const config = new Config(home, root);
      const db = new Store(root, home);
      t.after(() => {
        db.close();
        rmSync(base, { recursive: true, force: true, maxRetries: 4 });
      });
      config.trust(true);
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
      let requests = 0;
      let advertised = false;
      const protocol = "reference-cli-" + (collision ? "collision" : agent);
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
          const tools = req.tools?.map((item) => item.name) ?? [];
          advertised ||= tools.includes("read_reference");
          assert(!JSON.stringify(req.tools ?? []).includes("API reference"));
          if (requests === 1 && !collision) {
            assert(tools.includes("read_reference"));
            assert(!JSON.stringify(req.messages).includes("UNIQUE_REFERENCE"));
            yield {
              type: "tool.complete",
              call: {
                name: "read_reference",
                id: "r1",
                arguments: { root: "docs", path: "API.md" },
              },
            };
          } else {
            if (requests === 2)
              assert.match(
                req.messages.at(-1)!.content,
                /UNIQUE_REFERENCE_822/,
              );
            if (requests === 3) assert(!tools.includes("read_reference"));
            yield { type: "text.delta", text: "finished" };
          }
          yield { type: "usage", usage: { input: 100, output: 50 } };
          yield { type: "completed" };
        },
      }));
      config.save("local", {
        provider: "custom",
        protocol,
        model: "fixture",
        baseURL: "http://127.0.0.1:1",
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 512,
        },
      });
      const session = db.create("local", "build");
      if (worker)
        new Board(db, session.id).plan([
          {
            key: "alpha",
            agent: owner,
            objective: "lookup docs",
            paths: ["alpha.txt"],
            after: [],
          },
        ]);
      const shown: string[] = [];
      t.mock.method(Terminal.prototype, "write", (line: string) =>
        shown.push(line),
      );
      t.mock.method(
        Terminal.prototype,
        "run",
        async function (
          this: Terminal,
          dispatch: Parameters<Terminal["run"]>[0],
        ) {
          this.ask = async (label) => (label.includes("draft N") ? "" : "yes");
          const run = (cmd: string) =>
            dispatch(cmd, new AbortController().signal);
          if (worker) {
            await run(
              `/roster create ${owner} ` +
                JSON.stringify({
                  mode: "build",
                  profile: "local",
                  instructions: "Retrieve docs",
                  tools: ["read_reference"],
                }),
            );
            await run("/team team");
          }
          await run("/roots add docs " + owner + " " + ref);
          await run("/roots list");
          await run(worker ? "/board run" : "Read API.md");
          await run("/roots remove docs");
          if (!worker) await run("Next task");
        },
      );
      await interactive({
        db,
        session,
        config,
        permission: "ask",
        plain: true,
        limits: { maxSteps: 4, maxActions: 4, timeoutMs: 30000 },
      });
      assert.equal(
        requests,
        collision ? 1 : worker ? 2 : 3,
        shown.join(" ").slice(-1100),
      );
      assert.match(shown.join(" "), /"removed": true/);
      assert.equal(advertised, !collision);
      const history = db.approvalHistory(session.id);
      const receipt = history.items.find(
        (row) => "name" in row && row.name === "read_reference",
      );
      if (collision) {
        assert.equal(receipt, undefined);
        return;
      }
      assert.ok(receipt && "agent" in receipt, JSON.stringify(history));
      assert.equal(receipt.outcome, "ok");
      assert.equal(receipt.scope, "once");
      assert.equal(receipt.source, "prompt");
      assert.equal(receipt.agent === "main", agent === "main");
      assert.doesNotMatch(
        JSON.stringify(history),
        /UNIQUE_REFERENCE|API\.md|API reference/,
      );
    },
  );
