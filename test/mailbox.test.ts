import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import { tmpdir } from "node:os";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { memoryRecipient } from "../src/store/memory.js";
import { run } from "../src/runner.js";
test("G04 durable mailbox survives restart, rejects replay and preserves audience boundaries", (t) => {
  const home = mkdtempSync(join(tmpdir(), "dt-mail-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  let db = new Store(".", home);
  const id = db.create("demo").id;
  try {
    const team = new Team(db, id);
    const one = team.start(
      "left",
      "demo",
      "author",
      "a",
      new AbortController().signal,
    );
    const two = team.start(
      "right",
      "demo",
      "review",
      "b",
      new AbortController().signal,
    );
    team.send("left", "do not change b", "user", "id1");
    team.send("left", "do not change b", "user", "id1");
    assert.throws(() => team.send("left", "different", "user", "id1"));
    assert.equal(two.take(), undefined);
    assert.ok(one.pending());
    assert.match(one.take()!, /do not change b/);
    one.dispatch();
    one.settle(false);
    db.close();
    db = new Store(".", home);
    db.resume(id);
    const resumed = new Team(db, id);
    assert.equal(resumed.inbox().length, 1);
    assert.throws(() =>
      resumed.start(
        "left",
        "different",
        "author",
        "a",
        new AbortController().signal,
      ),
    );
    const again = resumed.start(
      "left",
      "demo",
      "author",
      "a",
      new AbortController().signal,
    );
    assert.match(again.take()!, /do not change b/);
    again.dispatch();
    again.settle(true);
    assert.equal(resumed.inbox().length, 0);
    assert.equal(again.take(), undefined);
    assert.equal(new Team(db, id).inbox().length, 0);
  } finally {
    db.close();
  }
});
test("F036 a new instruction after tool.started prevents the actual read for its recipient alone", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-steer-")));
  const home = join(dir, "home");
  const root = join(dir, "root");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  writeFileSync(join(root, "dovetail-demo.json"), '{"rates":{"standard":15}}');
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const id = db.create("demo", "build").id;
  const team = new Team(db, id);
  const signal = AbortSignal.timeout(30000);
  for (const agent of ["charlie", "alpha"]) {
    const channel = team.start(agent, "demo", "review", "Inspect", signal);
    const broker = new Broker(config, db, id, async () => false, "workspace");
    const read = t.mock.method(broker.files, "read");
    const results: unknown[] = [];
    await run({
      broker,
      channel,
      signal,
      profileId: "demo",
      mode: "build",
      task: "Inspect",
      context: "",
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 30000 },
      emit(type, data) {
        if (type === "tool.started" && agent === "charlie")
          team.send(agent, "Do not read dovetail-demo.json");
        if (type === "tool.result") results.push([data.name, data.ok]);
      },
    });
    assert.deepEqual(results, [["read_file", agent === "alpha"]]);
    assert.equal(read.mock.callCount(), agent === "alpha" ? 1 : 0);
  }
  assert.deepEqual(
    team.inbox().map((item) => item.to),
    ["charlie"],
  );
});

test("G04 individual pause, cancellation and parent abort are independent", async () => {
  const db = new Store(".", ":memory:");
  try {
    const team = new Team(db, db.create("demo").id);
    const parent = new AbortController();
    const a = team.start("a", "demo", "author", "a", parent.signal),
      b = team.start("b", "demo", "review", "b", parent.signal);
    a.pause();
    let passed = false;
    const waiting = a.ready().then(() => {
      passed = true;
    });
    await b.ready();
    assert.equal(passed, false);
    a.resume();
    await waiting;
    a.stop();
    assert.ok(a.signal.aborted);
    assert.ok(!b.signal.aborted);
    b.pause();
    const blocked = b.ready();
    parent.abort();
    await assert.rejects(blocked);
  } finally {
    db.close();
  }
});

test("a paused worker times out, mail never crosses a profile transfer", async () => {
  const db = new Store(".", ":memory:");
  try {
    const id = db.create("demo").id,
      team = new Team(db, id);
    const channel = team.start(
      "qa",
      "demo",
      "review",
      "inspect",
      new AbortController().signal,
    );
    channel.pause();
    const deadline = new AbortController();
    const check = channel.ready(deadline.signal);
    deadline.abort();
    await assert.rejects(check);
    team.send("qa", "do not merge", "user", "id1");
    channel.finish("blocked");
    assert.throws(() => team.send("qa", "lost"), /recipient/);
    assert.throws(() => db.transfer(id, "beta", ""), /instructions/);
    assert.throws(() => db.forget(id), /instructions/);
    new Team(db, id).cancel("id1@qa");
    assert.equal(db.transfer(id, "beta", "").profile, "beta");
  } finally {
    db.close();
  }
});

test("G04 account rotation fences recovered mail and pending dispatch until the original identity returns", () => {
  const db = new Store(".", ":memory:");
  try {
    const id = db.create("demo").id;
    let audience = "account-A";
    const team = () => new Team(db, id, undefined, undefined, () => audience);
    const start = (t: Team) =>
      t.start("a", "demo", "review", "code", new AbortController().signal);
    const initial = team();
    const active = start(initial);
    initial.send("a", "private", "user", "question");
    assert.equal(active.take(), "private");
    audience = "account-B";
    assert.throws(() => initial.send("a", "more"), /recipient/);
    assert.throws(() => active.dispatch(), /receipt/);
    const restarted = team();
    assert.throws(() => start(restarted), /recipient/);
    assert.equal(restarted.inbox().length, 1);
    audience = "account-A";
    const resumed = start(restarted);
    assert.equal(resumed.take(), "private");
    resumed.dispatch();
    resumed.settle(true);
    assert.deepEqual(team().inbox(), []);
    const legacy = new Team(db, id);
    start(legacy);
    legacy.send("a", "no identity");
    assert.throws(() => start(team()), /recipient/);
    const next = team();
    next.cancel(next.inbox()[0]!.id);
    assert.equal(start(next).take(), undefined);
  } finally {
    db.close();
  }
});

test("G04 recovered specialist mail needs the exact policy even if role and profile match", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const id = db.create("demo").id;
  const start = (team: Team, policy?: string) =>
    team.start(
      "a",
      "demo",
      "reviewer",
      "check",
      new AbortController().signal,
      undefined,
      policy,
    );
  const original = new Team(db, id);
  const first = start(original, "A");
  original.send("a", "local observation");
  first.finish("blocked");
  const recovered = new Team(db, id);
  assert.throws(() => start(recovered), /recipient/);
  assert.throws(() => start(recovered, "B"), /recipient/);
  const second = start(recovered, "A");
  assert.equal(second.take(), "local observation");
  second.dispatch();
  second.settle(true);
  assert.deepEqual(new Team(db, id).inbox(), []);
});

for (const stage of ["reserved", "dispatching", "responding", "disconnecting"]) {
  test(
    "G04 revocation while " +
      stage +
      " keeps mail pending and preserves the transport's accounting outcome",
    async (t) => {
      const dir = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-receipt-")),
      );
      const home = join(dir, "home"),
        root = join(dir, "root");
      mkdirSync(home, { mode: 0o700 });
      mkdirSync(root);
      const config = new Config(home, root);
      config.trust(true);
      const db = new Store(root, home);
      const id = db.create("local", "plan").id;
      const revoke = () => {
        config.trust(false);
        config.trust(true);
      };
      if (stage === "dispatching") {
        // A revocation by another writer can land during the display fence.
        const dispatch = db.assertDispatch.bind(db);
        db.assertDispatch = (session, key) => {
          dispatch(session, key);
          revoke();
        };
      }
      const packets: string[] = [];
      const server = createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        packets.push(raw);
        if (stage !== "reserved") revoke();
        if (stage === "disconnecting") {
          res.destroy();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: "OK" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 110, completion_tokens: 10 },
          }),
        );
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      t.after(() => {
        server.closeAllConnections();
        server.close();
        db.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      });
      const profile = {
        provider: "custom",
        protocol: "chat-completions",
        model: "test",
        baseURL:
          "http://127.0.0.1:" + (server.address() as { port: number }).port,
        capabilities: {
          streaming: "no" as const,
          tools: "yes" as const,
          contextTokens: 65536,
          maxOutputTokens: 512,
        },
        tariff: { currency: "USD", input: 1, output: 1 },
      };
      config.save("local", profile);
      const team = new Team(db, id, undefined, undefined, (name) =>
        memoryRecipient(name, profile, config.trustVersion),
      );
      const signal = AbortSignal.timeout(30000);
      const channel = team.start("qa", "local", "qa", "Review", signal);
      team.send("qa", "PRIVATE_MAIL");
      const result = await run({
        broker: new Broker(config, db, id, async () => true, "read-only"),
        profile,
        profileId: "local",
        mode: "plan",
        task: "Review",
        signal,
        channel,
        context: "",
        send: "workspace",
        limits: { maxSteps: 3, maxActions: 3, timeoutMs: 30000 },
        emit(type, data) {
          db.append(id, type, data);
          if (type === "request.reserved" && stage === "reserved") revoke();
        },
      });
      assert.notEqual(result.code, 0);
      const sent = stage === "responding" || stage === "disconnecting";
      assert.equal(packets.length, sent ? 1 : 0);
      if (sent) assert.match(packets[0], /PRIVATE_MAIL/);
      assert.equal(
        new Team(db, id).inbox()[0]?.state,
        stage === "reserved" ? "delivered" : "dispatched",
      );
      if (stage === "disconnecting") {
        assert.equal(db.usage(id).pending, 1);
        assert.ok(db.usage(id).byCurrency.USD.reservedMicros > 0);
        assert.deepEqual(
          db.charges(id).map((row) => row.actual),
          [null],
        );
        return;
      }
      assert.equal(db.usage(id).pending, 0);
      assert.deepEqual(
        db.charges(id).map((row) => row.actual),
        [sent ? { input: 110, output: 10 } : { input: 0, output: 0 }],
      );
      assert.equal(db.usage(id).byCurrency.USD.spentMicros, sent ? 120 : 0);
    },
  );
}
