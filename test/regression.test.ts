import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { revision, suite } from "../src/evidence.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";
test("A19 no help, empty or collection-only output as verification", () => {
  const node = { executable: "node", argv: ["--test"] };
  assert.equal(suite(node, "# tests 0\n# pass 0", true), false);
  assert.equal(suite(node, "# tests 2\n# pass 2", true), true);
  assert.equal(
    suite({ ...node, argv: ["--test", "--help"] }, "# pass 1", true),
    false,
  );
  assert.equal(
    suite({ executable: "pytest", argv: ["--collect-only"] }, "1 passed", true),
    false,
  );
  assert.equal(
    suite(
      { executable: "python", argv: ["-m", "unittest"] },
      "Ran 0 tests",
      true,
    ),
    false,
  );
});
test("A14 unknown MCP outcome survives reopen and blocks duplicate dispatch, A19 external edit invalidates witness", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "broker-"))),
    root = join(dir, "src"),
    home = join(dir, "home");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const c = new Config(home, root);
  c.trust(true);
  const before = revision(root);
  writeFileSync(join(root, "file"), "edit");
  assert.notEqual(before, revision(root));
  let db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = db.create("fixture", "build");
  let counter = 0;
  async function fire() {
    const b = new Broker(c, db, id, async () => true, "workspace");
    b.extension = {
      tools: [{ name: "remote", description: "Counter", parameters: {} }],
      call: async () => {
        counter++;
        throw Error("response lost");
      },
    };
    await b.execute(
      { id: "c", name: "remote", arguments: {} },
      "build",
      new AbortController().signal,
    );
  }
  await assert.rejects(fire, /response lost/);
  db.close();
  db = new Store(root, home);
  db.resume(id);
  assert.equal(db.unknown(id).length, 1);
  await assert.rejects(fire, /unknown/);
  assert.equal(counter, 1);
});

test("Transcript never releases a partial credential or repeats a completed line", async () => {
  const { Transcript } = await import("../src/output.js");
  const lines: string[] = [];
  const out = new Transcript(
    (s) => s.replaceAll("personal-secret", "hidden"),
    (s) => lines.push(s),
  );
  out.push("one\npersonal-");
  assert.deepEqual(lines, ["one"]);
  out.push("secret\nlast");
  out.finish("one\npersonal-secret\nlast");
  assert.deepEqual(lines, ["one", "hidden", "last"]);
  out.push("REJECTED\n");
  out.reject();
  out.finish("Fixed.");
  assert.match(lines.at(-2)!, /отклонён/);
  assert.equal(lines.at(-1), "Fixed.");
});

test("direct argv preserves spaces, empty arguments, Windows paths and fails on unmatched quotes", async () => {
  const { parseCommand } = await import("../src/interactive.js");
  assert.deepEqual(
    parseCommand(String.raw`"C:\Code Dir\node.exe" 'a b' "" --arg="x y"`),
    [String.raw`C:\Code Dir\node.exe`, "a b", "", "--arg=x y"],
  );
  assert.throws(() => parseCommand('node "a'), /Unterminated/);
  assert.throws(() => parseCommand(""), /required/);
});
test("A04 account for provider wire overhead before charging", async () => {
  const { ensureFits } = await import("../src/runner.js");
  assert.throws(
    () =>
      ensureFits(
        {
          provider: "custom",
          protocol: "chat-completions",
          baseURL: "http://localhost:3001",
          model: "m",
          capabilities: { contextTokens: 4096 },
          params: { stop: ["a".repeat(2048), "b".repeat(2048)] },
        },
        { messages: [] },
      ),
    /Context too large/,
  );
});

import fs from "node:fs";
test("A13/A14 broker keeps partially applied patches unknown and blocks subsequent effects", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "patch-")));
  const root = join(dir, "root"),
    home = join(dir, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const c = new Config(home, root);
  c.trust(true);
  let db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = db.create("fixture", "build");
  const open = () => new Broker(c, db, id, async () => true, "workspace");
  const broker = open();
  const signal = new AbortController().signal;
  const changes = ["a", "b"].map((path) => ({
    path,
    old: path,
    new: path + "2",
  }));
  const observations = [];
  for (const { path } of changes) {
    writeFileSync(join(root, path), path);
    const result = await broker.execute(
      { name: "read_file", id: path, arguments: { path } },
      "build",
      signal,
    );
    assert(result.ok);
    observations.push({
      role: "tool",
      callId: path,
      content: JSON.stringify({ untrusted: true, ...result }),
    });
  }
  broker.files.confirmReads(observations);
  const rename = fs.renameSync;
  const failure = t.mock.method(
    fs,
    "renameSync",
    (...args: Parameters<typeof rename>) => {
      if (args[1] === join(root, "b")) throw Error("ENOSPC");
      rename(...args);
    },
  );
  await assert.rejects(
    broker.execute(
      { name: "apply_patch", id: "edit", arguments: { changes } },
      "build",
      signal,
    ),
    { code: 3, message: /Pending patch.*ENOSPC/ },
  );
  failure.mock.restore();
  assert.equal(db.unknown(id).length, 1);
  assert.equal(fs.readFileSync(join(root, "a"), "utf8"), "a2");
  assert.equal(fs.readFileSync(join(root, "b"), "utf8"), "b");
  db.close();
  db = new Store(root, home);
  db.resume(id);
  const reopened = open();
  const [operation] = db.unknown(id);
  assert.equal(operation.args.name, "apply_patch");
  // Without read permission, /continue must still see the journal marker
  // and stop before offering to reconcile the operation.
  c.trust(false);
  const output: string[] = [];
  t.mock.method(Terminal.prototype, "write", (line: string) => output.push(line));
  t.mock.method(
    Terminal.prototype,
    "run",
    async (dispatch: Parameters<Terminal["run"]>[0]) => {
      await dispatch("/continue", signal);
    },
  );
  await interactive({
    db,
    session: db.resume(id),
    config: c,
    permission: "ask",
    plain: true,
    limits: { maxSteps: 1, maxActions: 1, timeoutMs: 1000 },
  });
  assert.match(output.join("\n"), /interrupted patch with \/recover/);
  assert.equal(db.unknown(id).length, 1);
  c.trust(true);
  const facts = reopened.files.inspectRecovery()!;
  assert.deepEqual(
    facts.paths.map((p) => p.state),
    ["applied", "unchanged"],
  );
  assert.equal(facts.paths[0].current?.hash, facts.paths[0].after?.hash);
  const check = await reopened.execute(
    { name: "read_file", id: "read", arguments: { path: "a" } },
    "plan",
    signal,
  );
  assert(check.ok);
  await assert.rejects(
    reopened.execute(
      {
        name: "create_file",
        id: "edit2",
        arguments: { path: "new", content: "x" },
      },
      "build",
      signal,
    ),
    /Pending patch/,
  );
  assert(!fs.existsSync(join(root, "new")));
  let count = 0;
  const more = () => reopened.effect({ name: "external" }, async () => ++count);
  await assert.rejects(more, /Pending patch/);
  const report = reopened.files.recover(facts);
  assert.match(report, /rolled back/);
  assert.equal(reopened.files.inspectRecovery(), null);
  assert.equal(fs.readFileSync(join(root, "a"), "utf8"), "a");
  await assert.rejects(more, /unknown/);
  assert.equal(count, 0);
  db.finish(id, operation.operationId, { report });
  await more();
  assert.equal(count, 1);
});

test("registry binds the handler to the offered tool and permission, enforces output limits", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "registry-")));
  const root = join(base, "repo"),
    home = join(base, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
  const broker = new Broker(
    config,
    db,
    db.create("demo", "build").id,
    async () => true,
    "workspace",
  );
  assert.deepEqual(broker.registry("build", false), []);
  config.trust(true);
  broker.extension = {
    tools: [
      { name: "sample", parameters: { type: "object" }, description: "sample" },
    ],
    call: async (_call, signal) => {
      assert(!signal.aborted);
      return "x".repeat(68000);
    },
  };
  const available = broker.registry("build", false);
  assert(
    available.every(
      (t) =>
        t.maxOutputChars > 0 &&
        t.timeoutMs > 0 &&
        t.policy.permission === "workspace",
    ),
  );
  assert(broker.registry("plan", false).every((t) => t.effect === "read"));
  const tool = available.find((t) => t.tool.name === "sample")!;
  assert.equal(tool.effect, "external");
  const invoke = (name: string) =>
    tool.handle(
      { name, id: "call", arguments: {} },
      new AbortController().signal,
      () => {},
    );
  await assert.rejects(invoke("delete_file"), /registration/);
  const result = await invoke("sample");
  assert.equal(result.content.length, tool.maxOutputChars);
  assert.match(result.content, /\[truncated\]$/);
  broker.permission = "read-only";
  await assert.rejects(invoke("sample"), /registration/);
});
