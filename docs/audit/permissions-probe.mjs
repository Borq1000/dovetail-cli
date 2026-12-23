// Offline composition checks. Supply an already trusted local Docker image with Python 3.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker } from "../../dist/src/broker.js";
import { Config } from "../../dist/src/config.js";
import { Store } from "../../dist/src/store/index.js";
import { sandboxStatus } from "../../dist/src/security/index.js";
const base = realpathSync.native(
  mkdtempSync(join(tmpdir(), "dovetail-permissions-probe-")),
);
const root = join(base, "repo"),
  home = join(base, "state");
mkdirSync(root);
mkdirSync(home, { mode: 0o700 });
const marker = "synthetic-note-2026";
writeFileSync(join(root, "fixture.txt"), marker);
writeFileSync(
  join(root, "test_fixture.py"),
  'import unittest\nclass Test(unittest.TestCase):\n def test_content(self):\n  with open("fixture.txt") as f: print(f.read())\n',
);
const db = new Store(root, home);
try {
  const config = new Config(home, root);
  const { id } = db.create("demo", "build");
  config.trust(true);
  const prompts = [];
  const broker = new Broker(
    config,
    db,
    id,
    async (_preview, scope) => {
      prompts.push(scope);
      return false;
    },
    "custom",
  );
  const signal = AbortSignal.timeout(90000);
  let seq = 0;
  const run = (name, args, mode = "build") =>
    broker.execute({ name, arguments: args, id: String(++seq) }, mode, signal);
  const test = {
    executable: "python3",
    argv: ["-m", "unittest", "test_fixture.py"],
  };
  config.settings.custom = {
    read: "deny",
    process: "allow",
    network: "deny",
    write: "deny",
  };
  const observation = {};
  observation.directReadDenied = !!(
    await run("read_file", { path: "fixture.txt" })
  ).denied;
  observation.advertisedRead = broker
    .registry("build", false)
    .some((t) => t.tool.name === "read_file");
  assert(observation.directReadDenied);
  if ((await sandboxStatus(signal)).available) {
    const r = await run("test", test);
    assert(r.ok && r.isolatedUnchanged);
    observation.processCanReturnFixture = r.content.includes(marker);
    assert.equal(prompts.length, 0);
    broker.permission = "ask";
    await run("test", test);
    await run("test", test);
    writeFileSync(join(root, "fixture.txt"), marker + " changed");
    await run("test", test);
    assert(prompts.length === 3 && prompts.every(Boolean));
    observation.sameScopeForIdenticalTest = prompts[0] === prompts[1];
    observation.changedScopeAfterSourceEdit = prompts[1] !== prompts[2];
  } else observation.docker = "not exercised";
  broker.permission = "custom";
  config.settings.custom = {
    read: "allow",
    write: "allow",
    protected: "deny",
    process: "deny",
  };
  const path = "src/added.ts";
  const make = () =>
    run("create_file", { path, content: "export const id=1;" });
  assert((await run("create_file", { path, content: "x" }, "plan")).denied);
  assert((await make()).ok && existsSync(join(root, path)));
  observation.createdParentImplicitly = true;
  observation.removeDenied = !!(await run("delete_file", { path })).denied;
  config.trust(false);
  observation.revokedReadDenied = !!(await run("read_file", { path })).denied;
  console.log(JSON.stringify(observation, null, 2));
} finally {
  db.close();
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}
