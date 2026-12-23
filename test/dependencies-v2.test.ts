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
import { denialKey } from "../src/security/denials.js";
import { registerAdapter } from "../src/providers/index.js";
import { AgentRegistry } from "../src/runtime/registry.js";

function fixture(t: TestContext, real = false, packageVersion = "1.0.0") {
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
    optIn: process.env.DOVETAIL_DEPS_TEST,
  };
  delete process.env.DOVETAIL_SANDBOX_IMAGE;
  delete process.env.DOVETAIL_DEPS_TEST;
  process.env.DOVETAIL_NPM_CACHE = cache;
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
    for (const [k, v] of [
      ["DOVETAIL_SANDBOX_IMAGE", old.image],
      ["DOVETAIL_NPM_CACHE", old.cache],
      ["DOVETAIL_DEPS_TEST", old.optIn],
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
      JSON.stringify({
        name: "local-fixture",
        version: packageVersion,
        scripts,
      }),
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
    base,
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
const request = { name: "deps_test", id: "request", arguments: {} };
test("F058 model tool requires explicit enablement, a live review route, no arguments and fresh policy", async (t) => {
  const f = fixture(t);
  const { broker, config } = f;
  const available = () =>
    broker.tools("build", false).some((tool) => tool.name === request.name);
  const execute = () =>
    broker.execute(request, "build", AbortSignal.timeout(10000));
  assert.equal(available(), false);
  process.env.DOVETAIL_DEPS_TEST = "1";
  assert.equal(available(), false);
  assert.equal((await execute()).denied, true);
  broker.dependencyReview = {
    session: () => f.session,
    verify: () => {},
    approve: broker.approve,
  };
  assert.equal(available(), true);
  assert.equal(
    broker.tools("review", false).some((tool) => tool.name === request.name),
    false,
  );
  assert.equal(
    broker.tools("build", true).some((tool) => tool.name === request.name),
    false,
  );
  await assert.rejects(
    broker.execute(
      { ...request, arguments: { cache: "C:/other" } },
      "build",
      AbortSignal.timeout(10000),
    ),
    /Invalid call/,
  );
  delete process.env.DOVETAIL_DEPS_TEST;
  assert.equal((await execute()).denied, true);
  process.env.DOVETAIL_DEPS_TEST = "1";
  const launcher = denialKey(
    {
      id: "",
      name: "run_process",
      arguments: {
        executable: "node",
        argv: ["/input/dt-offline/install.cjs"],
        timeout: 180000,
      },
    },
    f.root,
    "process",
  );
  const block = config.denials.save("run_process", launcher);
  await assert.rejects(execute, /project rule/);
  config.denials.unblock(block);
  assert.equal(f.prompts.length, 0);
  broker.dependencyReview.approve = async (_detail, _s, _r, _e, deny) => {
    assert.ok(deny?.());
    return false;
  };
  assert.equal((await execute()).denied, true);
  assert.ok((await execute()).projectDenial);
  await assert.rejects(f.run, /project rule/);
  assert.equal(
    f.db.events(f.session.id).some((e) => e.type === "operation.process"),
    false,
  );
});

test("F058 a worker cannot use the parent tree as cache, reuse a stale confirmation or install a changed archive", async (t) => {
  const f = fixture(t);
  process.env.DOVETAIL_DEPS_TEST = "1";
  const privateRoot = join(f.base, "worker");
  mkdirSync(privateRoot);
  for (const name of ["package.json", "package-lock.json", "suite.test.js"])
    writeFileSync(join(privateRoot, name), readFileSync(join(f.root, name)));
  const child = new Config(join(f.base, "worker-home"), privateRoot);
  f.config.bindChild(child);
  const db = new Store(privateRoot, ":memory:");
  t.after(() => db.close());
  const s = db.create("worker", "build");
  const b = new Broker(child, db, s.id, async () => false, "workspace");
  const execute = () => b.execute(request, "build", AbortSignal.timeout(10000));
  assert.equal((await execute()).denied, true);
  let valid = true;
  b.dependencyReview = {
    session: () => s,
    verify: () => {
      if (!valid) throw Error("Scope changed");
    },
    approve: f.broker.approve,
  };
  const cache = process.env.DOVETAIL_NPM_CACHE;
  process.env.DOVETAIL_NPM_CACHE = join(f.root, "cache");
  await assert.rejects(execute, /outside the project/);
  assert.equal(f.prompts.length, 0);
  process.env.DOVETAIL_NPM_CACHE = cache;
  b.dependencyReview.approve = async () => {
    valid = false;
    return true;
  };
  await assert.rejects(execute, /Scope changed/);
  valid = true;
  b.dependencyReview.approve = async () => {
    writeFileSync(f.file, "changed");
    return true;
  };
  await assert.rejects(execute, /integrity/);
  b.dependencyReview.approve = async () => {
    f.config.trust(false);
    f.config.trust(true);
    return true;
  };
  await assert.rejects(execute, /revoked/);
  assert.equal(
    db.events(s.id).some((e) => e.type === "operation.process"),
    false,
  );
});

test(
  "F058 a matching digest with the wrong installed version fails before tests",
  { skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE },
  async (t) => {
    const f = fixture(t, true, "2.0.0");
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_WORKER_TEST_IMAGE;
    const result = await f.run();
    assert.equal(result.ok, false, result.content);
    assert.match(result.content, /Installed package mismatch/);
    assert.doesNotMatch(result.content, /offline-verified/);
  },
);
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
    f.broker.approve = async (message) => {
      if (message.includes("/input/dt-offline/install.cjs"))
        f.put("added-during-review.txt", "changed");
      return true;
    };
    await assert.rejects(f.run, /Workspace changed during process approval/);
    assert.ok(
      !f.db.events(f.session.id).some((e) => e.type === "operation.process"),
    );
    rmSync(join(f.root, "added-during-review.txt"));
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
  "F058 real Docker installs from main and explicit worker tool requests with one-shot receipts",
  {
    skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE,
    timeout: 180000,
  },
  async (t) => {
    const f = fixture(t, true);
    process.env.DOVETAIL_DEPS_TEST = "1";
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_WORKER_TEST_IMAGE;
    execFileSync("git", ["init", "--template=", "-q"], {
      cwd: f.root,
      windowsHide: true,
    });
    const protocol = "deps-offline-fixture";
    const observed: Record<string, string[]> = {};
    const exposed: Record<string, boolean> = {};
    const assignments = ["explicit", "implicit"].map((key) => ({
      key,
      agent: key === "explicit" ? "offline" : "backend",
      profile: key,
      paths: [key + ".js"],
      after: [],
      objective:
        key === "explicit"
          ? "Check offline dependencies"
          : "Inspect available tools",
    }));
    registerAdapter(protocol, (p) => ({
      async listModels() {
        throw Error("unexpected lookup");
      },
      async probe() {
        throw Error("unexpected probe");
      },
      estimate() {
        return { input: 500, output: 100 };
      },
      async *generate(req) {
        const model = p.model;
        const history = (observed[model] ??= []);
        const step = history.push(JSON.stringify(req.messages));
        exposed[model] = !!req.tools?.some(
          (tool) => tool.name === request.name,
        );
        if (model !== "implicit" && step === 1)
          yield { type: "tool.complete", call: request };
        else if (model === "lead" && step === 2)
          yield {
            type: "tool.complete",
            call: { id: "plan", name: "team_plan", arguments: { assignments } },
          };
        else if (model === "lead" && step === 3)
          yield {
            type: "tool.complete",
            call: { id: "run", name: "team_run", arguments: {} },
          };
        else yield { type: "text.delta", text: "Inspection finished." };
        yield { type: "usage", usage: { input: 80, output: 10 } };
        yield { type: "completed" };
      },
    }));
    for (const model of ["lead", "explicit", "implicit"])
      f.config.save(model, {
        provider: "custom",
        protocol,
        model,
        baseURL: "http://127.0.0.1:1",
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 512,
        },
        tariff: { currency: "USD", input: 1, output: 1 },
      });
    await new AgentRegistry(f.config).command(
      'create offline {"mode":"build","instructions":"Inspect offline","tools":["deps_test"]}',
      async () => true,
    );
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
    t.mock.method(
      Terminal.prototype,
      "run",
      async function (
        this: Terminal,
        dispatch: Parameters<Terminal["run"]>[0],
      ) {
        this.ask = async (label) => (label.includes("draft N") ? "" : "yes");
        for (const line of [
          "/team team",
          "Check the offline lock and delegate verification.",
        ])
          await dispatch(line, new AbortController().signal);
      },
    );
    const session = f.db.create("lead", "build");
    await interactive({
      db: f.db,
      session,
      config: f.config,
      permission: "ask",
      plain: true,
      limits: { maxSteps: 6, maxActions: 5, timeoutMs: 150000 },
    });
    assert.deepEqual(
      exposed,
      { lead: true, explicit: true, implicit: false },
      shown.join("\n").slice(-2400),
    );
    for (const model of ["lead", "explicit"]) {
      assert.match(observed[model][1], /offline-verified/);
      assert.match(observed[model][1], /Verified locked packages: 1/);
    }
    assert.equal(
      shown.filter((line) => line.includes("Read only these SHA-512")).length,
      2,
    );
    const decisions = f.db
      .approvalHistory(session.id)
      .items.filter(
        (item) => "operationId" in item && item.name === request.name,
      );
    assert.equal(decisions.length, 2, JSON.stringify(decisions));
    const launches = f.db
      .approvalHistory(session.id)
      .items.filter(
        (item) =>
          "operationId" in item &&
          item.name === "run_process" &&
          item.source === "prompt" &&
          item.scope === "once" &&
          item.outcome === "ok",
      );
    assert.equal(launches.length, 2, JSON.stringify(launches));
    assert.ok(
      decisions.some(
        (item) => "operationId" in item && item.agent?.endsWith("-explicit"),
      ),
    );
    for (const item of decisions) {
      assert.ok("operationId" in item);
      assert.equal(item.source, "prompt");
      assert.equal(item.scope, "once");
      assert.equal(item.outcome, "ok");
    }
    assert.ok(!existsSync(join(f.root, "node_modules")));
  },
);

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
