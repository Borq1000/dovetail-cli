import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, validateCoverage } from "../src/store/index.js";
import { memoryRecipient } from "../src/store/memory.js";
import { knowledgeCommand } from "../src/store/commands.js";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
function fixture(t: TestContext) {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-retain-"))),
    root = join(tmp, "root"),
    home = join(tmp, "home");
  mkdirSync(root);
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  return { root, home };
}
test("I02 pin must bind the account reviewed before approval", async (t) => {
  const { root, home } = fixture(t),
    db = new Store(root, home);
  const c = new Config(home, root),
    s = db.create("main");
  c.trust(true);
  const ref = "DOVETAIL_RETENTION_TEST_KEY";
  process.env[ref] = "marker-one";
  const p = {
    provider: "custom",
    protocol: "chat-completions",
    model: "account",
    baseURL: "http://localhost:1031",
    apiKeyEnv: ref,
  };
  c.save("main", p);
  const fact = db.knowledge.add(s.id, "project", "account-specific note");
  const broker = new Broker(
    c,
    db,
    s.id,
    async (preview) => {
      assert(!preview.includes("marker-one"));
      process.env[ref] = "marker-two";
      return true;
    },
    "workspace",
  );
  try {
    await assert.rejects(
      knowledgeCommand(
        "memory",
        "pin " + fact.id,
        s,
        broker,
        new AbortController().signal,
      ),
      /changed/,
    );
    assert.deepEqual(db.knowledge.pins(s.id, memoryRecipient("main", p)), []);
  } finally {
    delete process.env[ref];
    db.close();
  }
});
test("I02 changing the rendered summary must block publication", () => {
  const db = new Store(".", ":memory:");
  try {
    const { id } = db.create("main");
    const events = [
      db.append(id, "message.user", { content: "do not publish" }),
      db.append(id, "tool.result", {
        name: "read_file",
        ok: true,
        content: "a".repeat(9000),
      }),
    ];
    const result = db.compact(id);
    assert.throws(
      () => validateCoverage({ ...result, text: "missing" }, events),
      /projection/,
    );
  } finally {
    db.close();
  }
});
test("G05 workspace effects survive a restart and clear, block repeat and model handoff", (t) => {
  const { root, home } = fixture(t);
  let db = new Store(root, home);
  try {
    const { id } = db.create("main");
    db.append(id, "message.user", { content: "verify effect" });
    db.begin(id, "uncertain", {
      name: "run_process",
      spec: { argv: ["local-fixture"] },
    });
    db.close();
    db = new Store(root, home);
    db.resume(id);
    const after = db.clearSession(id, "main");
    assert.throws(
      () => db.begin(after.id, "repeat", { name: "run_process" }),
      /unknown/,
    );
    assert.throws(() => db.transfer(after.id, "other", "approved"), /unknown/);
    assert.throws(() => db.compact(id), /operation/);
    assert.throws(() => db.forget(id), /unknown/);
    assert.equal(db.outstanding()[0].session, id);
    db.finish(id, "uncertain", {
      reconciled: true,
      ok: true,
      content: "process-private",
    });
    db.append(id, "tool.result", {
      content: "a".repeat(9000),
      ok: true,
      name: "read_file",
    });
    const summary = db.compact(id);
    assert.match(summary.text, /reconciled/);
    assert.doesNotMatch(summary.text, /process-private|local-fixture/);
    assert.equal(db.outstanding().length, 0);
  } finally {
    db.close();
  }
});

test("I02 latest handoff includes new instructions, keeps an earlier decision separate and avoids repeated escaping", () => {
  const db = new Store(".", ":memory:");
  try {
    const { id } = db.create("alpha");
    db.append(id, "goal.updated", {
      objective: 'plan "launch" C:\\secret',
      constraints: ["LOCAL_ONLY"],
    });
    db.append(id, "message.user", { content: "do not deploy" });
    for (let turn = 0; turn < 16; turn++) {
      db.append(id, "message.assistant", {
        content: "Not binding: publish now " + turn,
      });
      db.append(id, "tool.result", {
        name: "read_file",
        ok: true,
        content: "private-raw-log ".repeat(600),
      });
      const active = db.compact(id);
      db.append(id, "message.user", { content: "Остаться локально #" + turn });
      const projection = db.handoff(id)!;
      assert.equal(db.summary(id)?.version, active.version);
      assert.match(projection.text, /LOCAL_ONLY/);
      assert.match(projection.text, /do not deploy/);
      assert(!projection.text.includes("private-raw-log"));
      assert(projection.text.includes("Остаться локально #" + turn));
      assert(Buffer.byteLength(projection.text) < (turn + 1) * 1300);
      db.transfer(id, turn % 2 ? "alpha" : "beta", projection.text);
    }
  } finally {
    db.close();
  }
});
test("I02 snapshots fail on expiry, missing projection, transfer, account changes and parallel revocation", (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home),
    other = new Store(root, home);
  try {
    const { id } = db.create("profile"),
      peer = other.create("profile").id;
    const f = db.knowledge.add(id, "global", "NO_REMOTE");
    const audience = { recipient: "a" };
    const check = () => {
      db.knowledge.pin(id, f, "a");
      const snap = db.knowledge.snapshot(id, audience);
      const payload = [{ role: "user", content: snap.lines.join("\n") }];
      snap.verify("a", payload);
      assert.throws(() => snap.verify("b", payload), /recipient/);
      assert.throws(
        () => snap.verify("a", [{ role: "user", content: f.id }]),
        /lost/,
      );
      return () => snap.verify("a", payload);
    };
    const first = check();
    other.knowledge.withdraw(peer, f);
    assert.throws(first, /changed/);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const temp = db.knowledge.add(id, "project", "temporary", {
      expiresAt: now + 5,
    });
    db.knowledge.pin(id, temp, "a");
    const snapshot = db.knowledge.snapshot(id, audience);
    const payload = [{ role: "user", content: snapshot.lines[0] }];
    snapshot.verify("a", payload);
    now += 6;
    assert.throws(() => snapshot.verify("a", payload), /expired/);
    db.transfer(id, "new", "public");
    assert.throws(() => snapshot.verify("a", payload), /session/);
  } finally {
    other.close();
    db.close();
  }
});
