import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import { queryProject, dropIndex } from "../src/intelligence/index.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";
import { revision } from "../src/evidence.js";
import { run } from "../src/runner.js";
import { createServer } from "node:http";

function fixture(t: TestContext) {
  const dir = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-policy-chain-")),
  );
  const root = join(dir, "root"),
    home = join(dir, "home");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  config.trust(true);
  t.after(() => {
    dropIndex(root);
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  return { root, home, config };
}

test("N04 lost acknowledgement fences a different worker after clear, failed fork and restart, until explicit reconciliation", async (t) => {
  const { root, home, config } = fixture(t);
  let db = new Store(root, home);
  try {
    const origin = db.create("demo", "build").id;
    const initial = new Broker(
      config,
      db,
      origin,
      async () => true,
      "workspace",
    );
    const artifact = join(root, "out.txt");
    let effects = 0;
    await assert.rejects(
      initial.effect(
        { name: "write" },
        async () => {
          ++effects;
          writeFileSync(artifact, "original");
          throw Error("acknowledgement lost");
        },
        true,
      ),
      /acknowledgement/,
    );
    const op = db.outstanding()[0]!;
    const next = db.clearSession(origin, "demo").id;
    assert.throws(() => db.fork(next), /unknown/i);
    db.close();
    db = new Store(root, home);
    db.resume(next);
    const team = new Team(db, next);
    const worker = team.start(
      "new-worker",
      "demo",
      "reviewer",
      "confirm",
      new AbortController().signal,
    );
    const other = new Broker(config, db, next, async () => true, "workspace");
    const attempt = () =>
      other.effect({ name: "write" }, async () => {
        effects++;
        writeFileSync(artifact, "duplicate");
        return { ok: true };
      });
    await assert.rejects(attempt(), /unknown/i);
    worker.finish("blocked");
    db.resume(origin);
    assert.throws(() => db.forget(origin), /unknown/i);
    assert.throws(() => db.forgetProject(), /unknown/i);
    assert.equal(readFileSync(artifact, "utf8"), "original");
    assert.equal(effects, 1);
    db.finish(origin, String(op.operationId), {
      reconciled: "operator verified bytes",
    });
    assert.equal(db.outstanding().length, 0);
    db.forget(origin);
    assert.equal(effects, 1);
    assert.equal(readFileSync(artifact, "utf8"), "original");
  } finally {
    db.close();
  }
});

test("A15 slash compact after 100 steps retains the current check across second failure and reopen", async (t) => {
  const { root, home, config } = fixture(t);
  let db = new Store(root, home);
  const session = db.create("demo", "build");
  const { id } = session;
  const rev = revision(root);
  const result = {
    command: "node --test",
    summary: "PASS_CURRENT",
    revision: rev,
    exitCode: 0,
  };
  try {
    db.append(id, "goal.updated", {
      objective: "Repair import",
      constraints: ["Keep schema"],
      acceptanceChecks: ["node --test"],
      doneEvidence: [result],
    });
    for (let i = 1; i <= 100; i++) {
      db.append(id, "state.changed", {
        state: "executing",
        step: i,
        reason: "check",
      });
      db.append(id, "tool.result", {
        name: "test",
        content: "log ".repeat(120),
        ok: i === 100,
        check:
          i === 100
            ? result
            : { ...result, revision: "old" + i, summary: "prior", exitCode: 1 },
      });
    }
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
    let output = "";
    t.mock.method(Terminal.prototype, "write", (text: string) => {
      output += String(text);
    });
    t.mock.method(
      Terminal.prototype,
      "run",
      async (dispatch: (line: string, s: AbortSignal) => Promise<void>) => {
        const signal = new AbortController().signal;
        await dispatch("/compact", signal);
        const first = db.summary(id);
        assert.ok(first);
        output = "";
        await dispatch("/compact", signal);
        assert.match(output, /No new events/i);
        assert.deepEqual(db.summary(id), first);
      },
    );
    await interactive({
      db,
      session,
      config,
      permission: "ask",
      plain: true,
      cmd: "resume",
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 10000 },
    });
    db.close();
    db = new Store(root, home);
    db.resume(id);
    const text = db.context(id);
    for (const fact of ["Repair import", "Keep schema", "PASS_CURRENT", rev])
      assert.ok(text.includes(fact));
    assert.equal(
      db.currentGoal(id)?.doneEvidence.at(-1)?.stale ?? false,
      false,
    );
  } finally {
    db.close();
  }
});

test(
  "N02 custom policy keeps a canary out of model, events, compact, export and mailbox even with a warm index",
  { skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE },
  async (t) => {
    const { root, home, config } = fixture(t);
    const marker = "PRIVATE_TEST_CANARY_67109";
    writeFileSync(
      join(root, "private.ts"),
      "export const observation = '" + marker + "';",
    );
    writeFileSync(join(root, "test_probe.py"), 'print("' + marker + '")');
    const indexed = await queryProject(root, "search", "observation", {
      authorize: () => true,
    });
    assert.ok(indexed.includes(marker));
    const old = process.env.DOVETAIL_SANDBOX_IMAGE;
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_TEST_PYTHON_IMAGE;
    const db = new Store(root, home);
    try {
      const control = db.create("demo", "build");
      const command = {
        name: "test",
        id: "canary",
        arguments: {
          executable: "python3",
          argv: ["-m", "unittest", "test_probe.py"],
        },
      };
      const authorized = new Broker(
        config,
        db,
        control.id,
        async () => true,
        "workspace",
      );
      const proof = await authorized.execute(
        command,
        "build",
        AbortSignal.timeout(90000),
      );
      assert.ok(proof.ok && proof.content.includes(marker), proof.content);
      config.settings.custom = {
        read: "deny",
        process: "allow",
        external: "allow",
        protected: "allow",
        write: "allow",
      };
      const { id } = db.create("loop", "ask");
      const broker = new Broker(config, db, id, async () => true, "custom");
      const signal = AbortSignal.timeout(30000);
      assert.ok((await broker.execute(command, "build", signal)).denied);
      assert.equal(broker.registry("build", false).length, 0);
      await assert.rejects(
        queryProject(root, "search", "observation", { authorize: () => false }),
      );
      const captured: string[] = [];
      const server = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        captured.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: "Ask operator" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 10 },
          }),
        );
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const profile = {
        provider: "custom",
        protocol: "chat-completions",
        model: "offline",
        baseURL: "http://127.0.0.1:" + address.port,
        capabilities: { contextTokens: 65536, streaming: "no", tools: "yes" },
      } as const;
      const team = new Team(db, id);
      const channel = team.start("main", "loop", "main", "request", signal);
      team.send("main", "No workspace access");
      await run({
        broker,
        profile,
        profileId: "loop",
        mode: "ask",
        task: "Explain general approach",
        signal,
        channel,
        emit: (kind, d) => {
          db.append(id, kind, d);
        },
        limits: { maxSteps: 2, maxActions: 2, timeoutMs: 20000 },
        context: "",
        send: "prompt",
      });
      assert.equal(captured.length, 1);
      assert.ok(captured[0].includes("No workspace access"));
      db.append(id, "tool.result", {
        name: "test",
        ok: false,
        content: "Access denied ".repeat(100),
      });
      const summary = db.compact(id);
      for (const text of [
        captured[0],
        JSON.stringify(db.events(id)),
        summary.text,
        db.export(id),
        JSON.stringify(team.history("main")),
      ])
        assert.ok(!text.includes(marker));
    } finally {
      db.close();
      if (old === undefined) delete process.env.DOVETAIL_SANDBOX_IMAGE;
      else process.env.DOVETAIL_SANDBOX_IMAGE = old;
    }
  },
);
