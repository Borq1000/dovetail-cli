import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import { run } from "../src/runner.js";
import { Broker } from "../src/broker.js";
import { registerAdapter } from "../src/providers/index.js";

for (const timing of ["write", "transmit", "unchanged"] as const) {
  test(
    "G04 newer instructions have priority across pending approval • " + timing,
    async (t) => {
      const temp = realpathSync.native(
          mkdtempSync(join(tmpdir(), "ind-gates-")),
        ),
        root = join(temp, "app"),
        home = join(temp, "home");
      for (const dir of [root, home]) mkdirSync(dir, { mode: 0o700 });
      const db = new Store(root, home);
      t.after(() => {
        db.close();
        rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
      });
      const config = new Config(home, root);
      config.trust(true);
      const { id } = db.create("loop");
      const team = new Team(db, id);
      const c = new AbortController();
      const channel = team.start("main", "loop", "author", "write", c.signal);
      const sent: string[] = [];
      const profile = {
        provider: "custom",
        protocol: "gates-loop-" + timing,
        model: "m",
        baseURL: "http://127.0.0.1:1",
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 512,
        },
        tariff: { currency: "USD", input: 1, output: 1 },
      } as const;
      registerAdapter(profile.protocol, () => ({
        async listModels() {
          throw Error();
        },
        async probe() {
          throw Error();
        },
        estimate() {
          return { input: 100, output: 100 };
        },
        async *generate(req) {
          sent.push(JSON.stringify(req));
          if (sent.length === 1)
            yield {
              type: "tool.complete",
              call: {
                id: "wc",
                name: "create_file",
                arguments: { path: "stale.txt", content: "created" },
              },
            };
          else yield { type: "text.delta", text: "Stopping." };
          yield { type: "usage", usage: { input: 80, output: 10 } };
          yield { type: "completed" };
        },
      }));
      let prompts = 0;
      const broker = new Broker(
        config,
        db,
        id,
        async (text) => {
          if (!prompts++ && timing !== "unchanged") {
            assert.match(
              text,
              timing === "write" ? /create_file/ : /possible charge/,
            );
            team.send("main", "Stop. Do not write stale.txt", "user", "stop1");
          }
          return true;
        },
        "ask",
      );
      const attempt = run({
        broker,
        channel,
        profile,
        profileId: "loop",
        mode: "build",
        task: "Create stale.txt",
        signal: c.signal,
        emit: (type, d) => {
          db.append(id, type, d);
        },
        limits: { maxSteps: 4, maxActions: 4, timeoutMs: 10000 },
        context: "",
        send: timing === "transmit" ? undefined : "workspace",
      });
      if (timing === "transmit") {
        await attempt.catch((err) =>
          assert.match(String(err), /newer user instruction/i),
        );
        assert.equal(prompts, 1);
        assert.deepEqual(sent, []);
        assert.equal(team.inbox("main").length, 1);
        assert.equal(db.charges(id).length, 0);
      } else {
        await attempt;
        assert.equal(prompts, 1);
        assert.equal(team.inbox("main").length, 0);
        if (timing === "write") {
          assert(!sent[0].includes("Stop. Do not write stale.txt"));
          assert(sent[1].includes("Stop. Do not write stale.txt"));
          assert.deepEqual(
            db
              .runtimeEvents(id)
              .filter((e) => e.type === "runtime.receipt")
              .map((e) => e.data.state),
            ["delivered", "dispatched", "accepted"],
          );
        }
      }
      assert.equal(existsSync(join(root, "stale.txt")), timing === "unchanged");
      assert.equal(db.outstanding().length, 0);
    },
  );
}
