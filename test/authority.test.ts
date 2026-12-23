import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { FileTools } from "../src/tools/index.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";
function fixture(t: test.TestContext) {
  const temp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-authority-")),
  );
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(temp, "home"),
    root = join(temp, "root"),
    worker = join(temp, "worker");
  for (const dir of [home, root, worker]) mkdirSync(dir, { mode: 0o700 });
  const config = new Config(home, root),
    external = new Config(home, root);
  config.trust(true);
  return { home, root, worker, config, external };
}
test("G01 F072 revoke + regrant cannot resurrect worker or nested leases", (t) => {
  const { home, worker, config, external } = fixture(t);
  const child = new Config(home, worker);
  assert.equal(child.trusted, false);
  config.bindChild(child);
  const nestedRoot = join(worker, "nested");
  mkdirSync(nestedRoot);
  const nested = new Config(home, nestedRoot);
  nested.inheritConfiguration(child);
  const initial = config.trustVersion;
  assert.ok(initial && child.trusted);
  assert.equal(nested.trustVersion, initial);
  assert.equal(nested.delegated, true);
  assert.throws(() => nested.trust(true), /Cannot extend delegated trust/);
  external.trust(false);
  assert.equal(child.trusted, false);
  assert.equal(nested.trusted, false);
  external.trust(true);
  assert.notEqual(config.trustVersion, initial);
  assert.equal(child.trusted, false);
  assert.equal(nested.trusted, false);
  const replacement = new Config(home, worker);
  assert.throws(() => nested.bindChild(replacement), /revoked/);
  config.bindChild(replacement);
  assert.equal(replacement.trustVersion, config.trustVersion);
  assert.equal(nested.trusted, false);
});
test("G05 unknown effect survives clear, fork, deletion and restart, scoped to project", (t) => {
  const { home, root, worker } = fixture(t);
  let db = new Store(root, home);
  const other = new Store(worker, home);
  const session = db.create("demo").id;
  try {
    db.begin(session, "alpha", { name: "run_process" });
    const next = db.clearSession(session, "demo").id;
    assert.throws(() => db.begin(next, "beta", {}), /unknown/i);
    assert.throws(() => db.fork(session), /unknown/i);
    assert.match(JSON.stringify(db.previewForget(session)), /alpha/);
    assert.throws(() => db.forget(session), /unknown/i);
    assert.throws(() => db.forgetProject(), /unknown/i);
    const separate = other.create("demo").id;
    other.begin(separate, "beta", {});
    other.finish(separate, "beta", {});
    db.close();
    db = new Store(root, home);
    assert.throws(() => db.begin(db.resume(next).id, "beta", {}), /unknown/i);
    db.finish(db.resume(session).id, "alpha", { reconciled: "manual" });
    db.begin(next, "beta", {});
    db.finish(next, "beta", {});
    db.forget(session);
  } finally {
    db.close();
    other.close();
  }
});
function mockTerminal(t: test.TestContext) {
  for (const stream of [process.stdin, process.stdout]) {
    const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  t.mock.method(Terminal.prototype, "write", () => {});
}

for (const change of ["replace", "advance"]) {
  test(
    "G01 undo is bound to the reviewed transaction and object: " + change,
    async (t) => {
      const { home, root, config } = fixture(t);
      const db = new Store(root, home);
      const session = db.create("demo", "build");
      const file = new FileTools(root, home, session.id);
      const create = (path: string) =>
        file.prepare("create_file", { path, content: "same" }).apply();
      create("first");
      mockTerminal(t);
      t.mock.method(
        Terminal.prototype,
        "run",
        async function (
          this: Terminal,
          dispatch: Parameters<Terminal["run"]>[0],
        ) {
          const path = join(root, "first");
          this.ask = async () => {
            if (change === "advance") create("later");
            else {
              renameSync(path, join(root, "original"));
              writeFileSync(path, "same", { mode: 0o600 });
            }
            return "yes";
          };
          await dispatch("/undo", AbortSignal.timeout(10000));
          assert.equal(readFileSync(path, "utf8"), "same");
          assert.equal(
            readFileSync(
              join(root, change === "advance" ? "later" : "original"),
              "utf8",
            ),
            "same",
          );
          assert.deepEqual(db.unknown(session.id), []);
        },
      );
      try {
        await interactive({
          db,
          session,
          config,
          permission: "ask",
          plain: true,
          limits: { maxSteps: 1, maxActions: 1, timeoutMs: 1000 },
        });
      } finally {
        db.close();
      }
    },
  );
}

test("G01 revalidate grant at undo/redo confirmation including changed epoch", async (t) => {
  const { home, root, config, external } = fixture(t);
  const db = new Store(root, home);
  const session = db.create("demo", "build");
  const path = join(root, "fixture.txt");
  writeFileSync(path, "before");
  const file = new FileTools(root, home, session.id);
  file.read("read_file", { path: "fixture.txt" });
  file
    .prepare("replace_text", {
      path: "fixture.txt",
      old: "before",
      new: "after",
    })
    .apply();
  mockTerminal(t);
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (
      this: Terminal,
      dispatch: (line: string, s: AbortSignal) => Promise<void>,
    ) {
      let calls = 0;
      this.ask = async () => {
        calls++;
        external.trust(false);
        if (calls === 2) external.trust(true);
        return "yes";
      };
      await dispatch("/undo", new AbortController().signal);
      assert.equal(readFileSync(path, "utf8"), "after");
      external.trust(true);
      file.undo();
      await dispatch("/redo", new AbortController().signal);
      assert.equal(readFileSync(path, "utf8"), "before");
      assert.equal(calls, 2);
      assert.deepEqual(db.unknown(session.id), []);
    },
  );
  try {
    await interactive({
      db,
      session,
      config,
      permission: "ask",
      plain: true,
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 1000 },
    });
  } finally {
    db.close();
  }
});
