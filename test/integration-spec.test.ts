import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import {
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { replay, replays } from "../src/parallel/verification.js";
import { Store } from "../src/store/index.js";
import { revision } from "../src/evidence.js";
import type { ProcessSpec } from "../src/security/index.js";

test("I06 unambiguous replay identity, structured arguments survive and colliding display strings never substitute", (t) => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-integration-spec-")),
  );
  const db = new Store(root, ":memory:");
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const id = db.create("demo").id;
  const check = {
    command: "node --test file with spaces.cjs",
    revision: revision(root),
    summary: "ok",
    exitCode: 0,
  };
  function record(op: string, spec: ProcessSpec) {
    db.begin(id, op, { name: "test", spec });
    db.finish(id, op, { ok: true, check, isolatedUnchanged: true });
  }
  const exact = {
    executable: "node",
    argv: ["--test", "file with spaces.cjs"],
    cwd: "sub",
    env: { CI: "true" },
    timeout: 1900,
  };
  const name = JSON.stringify({
    executable: "node",
    argv: exact.argv,
    cwd: "sub",
    envDigest: createHash("sha256")
      .update(JSON.stringify(exact.env))
      .digest("hex"),
  });
  const expected = [{ ...check, command: name }];
  record("1", { ...exact, argv: ["--test", "file", "with", "spaces.cjs"] });
  record("2", { ...exact, cwd: "other" });
  record("3", { ...exact, env: { CI: "false" } });
  assert.throws(
    () => replays(db, id, root, expected, false),
    /Missing isolated verification/,
  );
  record("4", exact);
  assert.deepEqual(replays(db, id, root, expected, false), [
    { name: "test", arguments: exact },
  ]);
  const second = db.create("demo").id;
  db.begin(second, "5", { name: "test", spec: { ...exact, cwd: "other" } });
  db.finish(second, "5", {
    ok: true,
    check: expected[0],
    isolatedUnchanged: true,
  });
  assert.throws(
    () => replays(db, second, root, expected, false),
    /Missing isolated verification/,
  );
  db.begin(second, "6", { name: "test", spec: exact });
  db.finish(second, "6", {
    ok: true,
    check: expected[0],
    isolatedUnchanged: true,
  });
  assert.deepEqual(replays(db, second, root, expected, false), [
    { name: "test", arguments: exact },
  ]);
});

test(
  "I06 Docker replay binds exact cwd, env and a spaced filename",
  {
    skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE,
    timeout: 120000,
  },
  async (t) => {
    const dir = realpathSync.native(
      mkdtempSync(join(tmpdir(), "dt-exact-replay-")),
    );
    const root = join(dir, "checkout"),
      home = join(dir, "state");
    let db: Store | undefined;
    const old = process.env.DOVETAIL_SANDBOX_IMAGE;
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_WORKER_TEST_IMAGE;
    t.after(() => {
      if (old === undefined) delete process.env.DOVETAIL_SANDBOX_IMAGE;
      else process.env.DOVETAIL_SANDBOX_IMAGE = old;
      db?.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    const spec = {
      executable: "node",
      argv: ["--test", "local check.cjs"],
      cwd: "sub project",
      env: { CI: "receipt-marker" },
      timeout: 60000,
    };
    mkdirSync(join(root, spec.cwd), { recursive: true });
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(
      join(root, spec.cwd, spec.argv[1]),
      'const assert=require("node:assert/strict"); require("node:test")("check exact process inputs",()=>{assert.equal(process.env.CI,"receipt-marker");assert.equal(require("node:path").basename(process.cwd()),"sub project")});',
    );
    const config = new Config(home, root);
    config.trust(true);
    db = new Store(root, home);
    const id = db.create("demo").id;
    const broker = new Broker(config, db, id, async () => false, "workspace");
    const signal = new AbortController().signal;
    const result = await broker.execute(
      { id: "worker-attempt", name: "test", arguments: spec },
      "build",
      signal,
      undefined,
      true,
    );
    assert(
      result.ok && result.check && result.isolatedUnchanged,
      result.content,
    );
    const identity = JSON.stringify({
      executable: "node",
      argv: spec.argv,
      cwd: spec.cwd,
      envDigest: createHash("sha256")
        .update(JSON.stringify(spec.env))
        .digest("hex"),
    });
    const selected = replays(
      db,
      id,
      root,
      [{ ...result.check, command: identity }],
      false,
    );
    assert.deepEqual(selected, [{ name: "test", arguments: spec }]);
    const checked = await replay(
      broker,
      selected,
      signal,
      () => {},
      () => {},
    );
    assert.equal(checked[0].command, identity);
    assert.equal(checked[0].revision, result.check.revision);
    assert.match(checked[0].summary, /check exact process inputs/);
  },
);
