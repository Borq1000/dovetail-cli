import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  realpathSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";
import { registerAdapter } from "../src/providers/index.js";
import { interactive } from "../src/interactive.js";

test("G01/G09 workers honor revocation and incomplete operations, refuse a failed patch and verify the combined demo before consent", async (t) => {
  const temp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-candidate-")),
  );
  const root = join(temp, "repo"),
    home = join(temp, "home");

  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, windowsHide: true });
  git("init", "--template=", "-q");
  const source = join(root, "source.txt");
  writeFileSync(source, "staged");
  git("add", "source.txt");
  const index = git("ls-files", "--stage");
  const indexBytes = () => readFileSync(join(root, ".git", "index"));
  const indexBefore = indexBytes();
  writeFileSync(source, "uncommitted-marker");
  const config = new Config(home, root);
  config.trust(true);
  config.save("fixture", {
    provider: "custom",
    protocol: "guard-fixture",
    model: "fixture",
    baseURL: "http://127.0.0.1:1",
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 512,
    },
    tariff: { currency: "USD", input: 1, output: 1 },
  });
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  const session = db.create("fixture", "build");
  const id = session.id;
  const events = (type: string) => db.events(id).filter((e) => e.type === type);
  const sent: string[] = [];
  let revoke = false;
  registerAdapter("guard-fixture", () => ({
    async listModels() {
      throw Error("unexpected listModels");
    },
    async probe() {
      throw Error("unexpected probe");
    },
    estimate() {
      return { input: 100, output: 50 };
    },
    async *generate(req) {
      sent.push(JSON.stringify(req));
      if (revoke) config.trust(false);
      if (!req.messages.some((m) => m.role === "tool"))
        yield {
          type: "tool.complete",
          call: revoke
            ? {
                id: "read",
                name: "read_file",
                arguments: { path: "source.txt" },
              }
            : {
                id: "write",
                name: "create_file",
                arguments: { path: "candidate.txt", content: "unverified" },
              },
        };
      else yield { type: "text.delta", text: "Fixture response" };
      yield { type: "usage", usage: { input: 100, output: 50 } };
      yield { type: "completed" };
    },
  }));
  for (const stream of [process.stdin, process.stdout]) {
    const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const lines: string[] = [];
  t.mock.method(Terminal.prototype, "write", (line: string) => {
    lines.push(line);
  });
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      const command = async (
        line: string,
        ...answers: (string | (() => string))[]
      ) => {
        const start = lines.length;
        this.ask = async () => {
          const answer = answers.shift();
          if (answer === undefined) throw Error("Unexpected prompt");
          return typeof answer === "string" ? answer : answer();
        };
        await dispatch(line, new AbortController().signal);
        return lines.slice(start).join("\n");
      };
      const merged = await command(
        "/compare fixture,fixture make a candidate",
        "yes",
        "1",
      );
      assert.match(merged, /Unavailable candidate: worker returned 6/);
      assert.equal(events("worker.result")[0]?.data.status, "blocked");
      assert.equal(events("worker.approved").length, 0);
      assert.equal(existsSync(join(root, "candidate.txt")), false);
      assert.equal(sent.length, 6);
      await command("/compare fixture save only", "yes", "draft 1");
      assert.match(events("worker.draft")[0]?.data.diff, /unverified/);
      assert.equal(existsSync(join(root, "candidate.txt")), false);
      db.begin(id, "probe", { name: "fake" });
      const before = sent.length;
      await command("/delegate review inspect", "yes");
      assert.equal(sent.length, before);
      db.finish(id, "probe", { reconciled: "synthetic" });
      revoke = true;
      await command("/delegate review inspect", "yes");
      assert.equal(config.trusted, false);
      assert.equal(sent.length, before + 1);
      assert.equal(
        sent.some((msg) => msg.includes("uncommitted-marker")),
        false,
      );
      config.trust(true);
      const demo = join(root, "dovetail-demo.json");
      const bind = config.bindChild.bind(config);
      // Reintroduce the defect only in the integrated tree before the real
      // verifier runs. Refusal must precede the operator's merge prompt.
      const inject = t.mock.method(config, "bindChild", (child: Config) => {
        bind(child);
        const path = join(child.root, "dovetail-demo.json");
        if (existsSync(path))
          writeFileSync(path, '{"rates":{"standard":15,"student":15}}');
      });
      await command("/compare demo test", "yes", "1");
      inject.mock.restore();
      const failed = events("worker.result").at(-1)?.data;
      assert.equal(failed.phase, "integration");
      assert.equal(failed.status, "blocked");
      assert.match(failed.error, /Verification failed/);
      assert.deepEqual(failed.selected, [1]);
      assert.equal(events("worker.confirming").length, 0);
      assert.equal(existsSync(demo), false);
      assert.equal(readFileSync(source, "utf8"), "uncommitted-marker");
      assert.deepEqual(indexBytes(), indexBefore);
      await command("/compare demo test", "yes", "1", () => {
        assert.equal(existsSync(demo), false);
        assert.equal(events("worker.check").at(-1)?.data.check.exitCode, 0);
        writeFileSync(source, "manual");
        return "yes";
      });
      assert.equal(events("worker.result").at(-1)?.data.status, "blocked");
      assert.equal(events("worker.result").at(-1)?.data.phase, "confirmation");
      assert.equal(
        events("worker.confirming").at(-1)?.data.batch,
        events("worker.result").at(-1)?.data.batch,
      );
      assert.equal(events("worker.approved").length, 0);
      assert.equal(existsSync(demo), false);
      assert.equal(readFileSync(source, "utf8"), "manual");
      assert.deepEqual(indexBytes(), indexBefore);
      // Changing only the staging policy leaves ls-files --stage identical.
      // The author must not transfer a patch past stale confirmation.
      let updated!: Buffer;
      await command("/compare demo test", "yes", "1", () => {
        git("update-index", "--skip-worktree", "source.txt");
        updated = indexBytes();
        return "yes";
      });
      assert.deepEqual(indexBytes(), updated);
      assert.notDeepEqual(updated, indexBefore);
      assert.deepEqual(git("ls-files", "--stage"), index);
      assert.equal(events("worker.result").at(-1)?.data.status, "blocked");
      assert.equal(events("worker.result").at(-1)?.data.phase, "confirmation");
      assert.match(events("worker.result").at(-1)?.data.error, /Base changed/);
      assert.equal(events("worker.approved").length, 0);
      assert.equal(existsSync(demo), false);
      git("update-index", "--no-skip-worktree", "source.txt");
      await command("/compare demo test", "yes", "1", () => {
        config.trust(false);
        return "yes";
      });
      assert.equal(config.trusted, false);
      assert.equal(existsSync(demo), false);
      config.trust(true);
      await command("/compare demo test", "yes", "1", () => {
        config.trust(false);
        config.trust(true);
        return "yes";
      });
      assert.equal(existsSync(demo), false);
      const output = await command(
        "/compare demo,demo test",
        "yes",
        "1,2",
        "yes",
      );
      assert.equal(
        events("worker.result").at(-1)?.data.status,
        "verified",
        output,
      );
      assert.equal(events("worker.approved").length, 1);
      assert.equal(events("worker.applied").length, 1);
      assert.equal(JSON.parse(readFileSync(demo, "utf8")).rates.student, 10);
      assert.deepEqual(git("ls-files", "--stage"), index);
      assert.equal(readFileSync(source, "utf8"), "manual");

      // Reopen the defect. Change the grant immediately after recording the
      // merge, before the verifier starts in the actual checkout.
      const fixture = JSON.parse(readFileSync(demo, "utf8"));
      fixture.rates.student = 15;
      writeFileSync(demo, JSON.stringify(fixture, null, 2) + "\n");
      const rootChecks = () =>
        events("tool.result").filter((e) => e.data.scope === "root");
      const prior = rootChecks().length;
      assert.equal(prior, 1);
      const append = db.append.bind(db);
      t.mock.method(db, "append", (...args: Parameters<Store["append"]>) => {
        const event = append(...args);
        if (event.type === "worker.applied") {
          config.trust(false);
          config.trust(true);
        }
        return event;
      });
      await command("/compare demo test", "yes", "1", "yes");
      assert.equal(events("worker.applied").length, 2);
      assert.equal(JSON.parse(readFileSync(demo, "utf8")).rates.student, 10);
      assert.equal(rootChecks().length, prior);
      const last = events("worker.result").at(-1)?.data;
      assert.equal(last.status, "applied_unconfirmed");
      assert.equal(last.phase, "post_apply");
      assert.equal(last.transferred, true);
      assert.match(last.error, /revoked/i);
      assert.deepEqual(git("ls-files", "--stage"), index);
    },
  );
  await interactive({
    db,
    session,
    config,
    permission: "workspace",
    plain: true,
    limits: { maxSteps: 12, maxActions: 13, timeoutMs: 30000 },
  });
});
