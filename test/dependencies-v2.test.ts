import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { dependencyTest } from "../src/dependencies.js";

function fixture(t: TestContext, real = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-deps-")));
  const home = join(base, "home"),
    root = join(base, "root"),
    cache = join(base, "cache");
  mkdirSync(root);
  mkdirSync(cache);
  const config = new Config(home, root);
  const db = new Store(root, home);
  config.trust(true);
  const session = db.create("demo", "build");
  const old = {
    image: process.env.DOVETAIL_SANDBOX_IMAGE,
    cache: process.env.DOVETAIL_NPM_CACHE,
  };
  delete process.env.DOVETAIL_SANDBOX_IMAGE;
  process.env.DOVETAIL_NPM_CACHE = cache;
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
    for (const [k, v] of [
      ["DOVETAIL_SANDBOX_IMAGE", old.image],
      ["DOVETAIL_NPM_CACHE", old.cache],
    ]) {
      if (v) process.env[k!] = v;
      else delete process.env[k!];
    }
  });
  const prompts: string[] = [];
  const broker = new Broker(
    config,
    db,
    session.id,
    async (msg) => {
      prompts.push(msg);
      return true;
    },
    "workspace",
  );
  const put = (name: string, text: string) =>
    writeFileSync(join(root, name), text);
  const scripts = {
    postinstall:
      "node -e \"require('fs').writeFileSync('/work/POSTINSTALL', 'BAD')\"",
    preinstall: "exit 91",
    test: "exit 92",
  };
  let bytes = Buffer.from("fake-archive");
  if (real) {
    mkdirSync(join(base, "package"));
    writeFileSync(
      join(base, "package/package.json"),
      JSON.stringify({ name: "local-fixture", version: "1.0.0", scripts }),
    );
    writeFileSync(join(base, "package/index.js"), "module.exports=()=>42");
    execFileSync("tar", ["-czf", "fixture.tgz", "package"], {
      cwd: base,
      windowsHide: true,
    });
    bytes = readFileSync(join(base, "fixture.tgz"));
  }
  const digest = createHash("sha512").update(bytes).digest();
  const sha = digest.toString("hex");
  const file = join(
    cache,
    "_cacache/content-v2/sha512",
    sha.slice(0, 2),
    sha.slice(2, 4),
    sha.slice(4),
  );
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  const rootRecord = {
    name: "offline",
    version: "1.0.0",
    dependencies: { "local-fixture": "1.0.0" },
  };
  const pkg = {
    version: "1.0.0",
    resolved:
      "https://registry.npmjs.org/local-fixture/-/local-fixture-1.0.0.tgz",
    integrity: "sha512-" + digest.toString("base64"),
    hasInstallScript: true,
  };
  const lock = () =>
    put(
      "package-lock.json",
      JSON.stringify({
        name: "offline",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: { "": rootRecord, "node_modules/local-fixture": pkg },
      }),
    );
  put("package.json", JSON.stringify({ ...rootRecord, scripts }));
  lock();
  put(
    "suite.test.js",
    `
 const test=require("node:test");
 const assert=require("node:assert/strict");
 const fs=require("node:fs");
 test("offline-verified",()=>{
 assert.equal(require("local-fixture")(),42);
 assert.equal(fs.existsSync("POSTINSTALL"),false);
 assert.equal(fs.existsSync(".npmrc"),false);
 assert.equal(fs.existsSync(".env"),false);
 assert.deepEqual(fs.readdirSync("/sys/class/net"),["lo"]);
 assert.equal(process.getuid(),65534);
 fs.writeFileSync("temporary","inside");
 });`,
  );
  put(".npmrc", "registry=https://invalid.example/\n");
  put(".env", "HIDDEN_MARKER");
  return {
    db,
    session,
    config,
    broker,
    root,
    file,
    pkg,
    lock,
    prompts,
    put,
    run: () => dependencyTest(broker, session, AbortSignal.timeout(60000)),
  };
}
test("F057 /deps test enforces the staged worker rule before reading manifests or cache", async (t) => {
  const f = fixture(t);
  f.put("package.json", "invalid manifest");
  const settings = join(f.config.home, "settings.json");
  const command = {
    tool: "run_process",
    executable: "node",
    argv: ["/input/dt-offline/install.cjs"],
    timeout: 180000,
    decision: "allow",
  };
  for (const processRules of [
    [],
    [{ ...command, worker: "deny" }],
    [{ ...command, timeout: 100 }],
  ]) {
    writeFileSync(settings, JSON.stringify({ processRules }));
    f.broker.config = new Config(f.config.home, f.root);
    await assert.rejects(f.run, /processRules/);
  }
  writeFileSync(settings, JSON.stringify({ processRules: [command] }));
  f.broker.config = new Config(f.config.home, f.root);
  await assert.rejects(f.run, SyntaxError);
  assert.equal(f.prompts.length, 0);
});

test("F058 deny precedes reads and consent. Changed access, manifest and cache cannot launch", async (t) => {
  const f = fixture(t);
  f.broker.permission = "custom";
  f.config.settings.custom = { read: "deny", process: "allow" };
  await assert.rejects(f.run, /access/i);
  assert.equal(f.prompts.length, 0);
  f.config.settings.custom = { read: "allow", process: "deny" };
  await assert.rejects(f.run, /access/i);
  assert.equal(f.prompts.length, 0);
  f.broker.permission = "read-only";
  await assert.rejects(f.run, /access/i);
  f.broker.permission = "workspace";
  f.broker.approve = async () => false;
  await assert.rejects(f.run, /declined/i);
  f.broker.approve = async () => {
    f.put("suite.test.js", "changed");
    return true;
  };
  await assert.rejects(f.run, /changed/i);
  f.broker.approve = async () => {
    f.config.trust(false);
    f.config.trust(true);
    return true;
  };
  await assert.rejects(f.run, /revoked/i);
  f.broker.approve = async () => {
    writeFileSync(f.file, "tampered");
    return true;
  };
  await assert.rejects(f.run, /integrity/i);
  assert.ok(
    !f.db.events(f.session.id).some((x) => x.type === "operation.process"),
  );
});
test("F058 rejects non-registry and unsupported locks, refuses host fallback", async (t) => {
  const f = fixture(t);
  f.pkg.resolved = "file:../cache";
  f.lock();
  await assert.rejects(f.run, /registry/i);
  f.pkg.resolved =
    "https://registry.npmjs.org/local-fixture/-/local-fixture-1.0.0.tgz";
  f.lock();
  await assert.rejects(f.run, /isolation/i);
  assert.equal(
    f.db.events(f.session.id).filter((e) => e.type === "operation.process")
      .length,
    0,
  );
});
test(
  "F058 isolated npm ci with offline locked cache executes node tests in the same container without install scripts",
  { skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE },
  async (t) => {
    const f = fixture(t, true);
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_WORKER_TEST_IMAGE;
    const initial = readdirSync(f.root);
    f.broker.permission = "ask";
    let confirmed = 0;
    f.broker.approve = async () => ++confirmed === 1;
    const denied = await f.run();
    assert.equal(denied.ok, false);
    assert.equal(confirmed, 2);
    assert.ok(
      !f.db.events(f.session.id).some((e) => e.type === "operation.process"),
    );
    f.broker.permission = "workspace";
    f.broker.approve = async (msg) => {
      f.prompts.push(msg);
      return true;
    };
    const result = await f.run();
    assert.equal(result.ok, true, result.content);
    assert.match(result.content, /offline-verified/);
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0], /local-fixture/);
    assert.doesNotMatch(f.prompts[0] + result.content, /HIDDEN_MARKER/);
    assert.deepEqual(readdirSync(f.root), initial);
    assert(!existsSync(join(f.root, "node_modules")));
    assert.ok(
      f.db.events(f.session.id).some((e) => e.type === "operation.process"),
    );
    f.put(
      "suite.test.js",
      "require('node:test')('visible-failure',()=>{throw Error('real failure')})",
    );
    const failed = await f.run();
    assert.equal(failed.ok, false);
    assert.match(failed.content, /visible-failure/);
  },
);

import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";

test(
  "F058 /deps test invokes a real isolated npm install and test after an explicit one-shot review",
  { skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE },
  async (t) => {
    const f = fixture(t, true);
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_WORKER_TEST_IMAGE;
    for (const stream of [process.stdin, process.stdout]) {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", {
        value: true,
        configurable: true,
      });
      t.after(() => {
        if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
        else Reflect.deleteProperty(stream, "isTTY");
      });
    }
    const shown: string[] = [];
    t.mock.method(Terminal.prototype, "write", (line: string) =>
      shown.push(line),
    );
    let approvals = 0;
    t.mock.method(
      Terminal.prototype,
      "run",
      async function (
        this: Terminal,
        dispatch: Parameters<Terminal["run"]>[0],
      ) {
        this.ask = async () => {
          approvals++;
          return "yes";
        };
        await dispatch("/deps test", new AbortController().signal);
      },
    );
    await interactive({
      db: f.db,
      session: f.session,
      config: f.config,
      permission: "workspace",
      plain: true,
      limits: { maxActions: 2, maxSteps: 2, timeoutMs: 120000 },
    });
    assert.equal(approvals, 1);
    assert.match(shown.join(" "), /offline-verified/);
    const events = f.db.events(f.session.id);
    assert.ok(
      events.some(
        (e) =>
          e.type === "tool.result" &&
          e.data.name === "deps_test" &&
          e.data.ok === true &&
          e.data.snapshot,
      ),
    );
    assert.equal(
      events.filter((e) => e.type === "operation.process").length,
      1,
    );
    assert.ok(!existsSync(join(f.root, "node_modules")));
  },
);
