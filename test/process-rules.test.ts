import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { Config } from "../src/config.js";
import { Broker, type Approval } from "../src/broker.js";
import { Store } from "../src/store/index.js";
import {
  processDecision,
  type ProcessRule,
} from "../src/security/process-rules.js";
import { ApprovalBook } from "../src/security/approvals.js";
import { replays } from "../src/parallel/verification.js";
import { revision } from "../src/evidence.js";
import type { ProcessSpec } from "../src/security/process.js";
import type { FileRules } from "../src/security/file-rules.js";

const shells: ProcessSpec[] = [
  {
    executable: "bash",
    argv: [
      "--noprofile",
      "--norc",
      "-c",
      'echo "$PWD|$CI|$1"',
      "--",
      "literal space",
    ],
    cwd: "sub",
    env: { CI: "yes" },
  },
  {
    executable: "powershell.exe",
    argv: ["-NoProfile", "-NonInteractive", "-Command", "echo fixture"],
  },
  { executable: "cmd.exe", argv: ["/d", "/c", "echo fixture"] },
];
const rule = (
  spec: ProcessSpec,
  decision: ProcessRule["decision"] = "allow",
  tool: ProcessRule["tool"] = "run_process",
): ProcessRule => ({ ...spec, decision, tool });
const suite = { executable: "node", argv: ["--test", "check.cjs"] };
const image = process.env.DOVETAIL_WORKER_TEST_IMAGE;
const docker = {
  skip: image ? false : "Needs a trusted local Linux Node image with Bash",
};

function fixture(
  t: TestContext,
  worker: boolean,
  processRules: ProcessRule[] | undefined,
  isolated = false,
  fileRules?: FileRules,
) {
  const tmp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-process-rules-")),
  );
  const old = process.env.DOVETAIL_SANDBOX_IMAGE;
  const runtime = process.env.DOVETAIL_SANDBOX_RUNTIME;
  delete process.env.DOVETAIL_SANDBOX_RUNTIME;
  if (isolated && image) process.env.DOVETAIL_SANDBOX_IMAGE = image;
  else delete process.env.DOVETAIL_SANDBOX_IMAGE;
  t.after(() => {
    if (old) process.env.DOVETAIL_SANDBOX_IMAGE = old;
    else delete process.env.DOVETAIL_SANDBOX_IMAGE;
    if (runtime) process.env.DOVETAIL_SANDBOX_RUNTIME = runtime;
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  const dir = (name: string) => {
    const path = join(tmp, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const home = dir("home"),
    settings = join(home, "settings.json");
  writeFileSync(settings, JSON.stringify({ processRules, fileRules }));
  const issuer = new Config(home, dir("parent"));
  issuer.trust(true);
  const config = worker ? new Config(dir("private"), dir("worker")) : issuer;
  if (worker) {
    config.settings.processRules = [rule(shells[2])];
    issuer.bindChild(config);
  }
  const root = config.root;
  mkdirSync(join(root, "sub"));
  const db = new Store(root, ":memory:");
  t.after(() => db.close());
  const id = db.create("demo", "build").id;
  const prompts: string[] = [];
  let answer: Approval = async () => true;
  const approve: Approval = async (detail, ...rest) => {
    prompts.push(detail);
    return answer(detail, ...rest);
  };
  const broker = new Broker(
    config,
    db,
    id,
    worker ? async () => false : approve,
    "workspace",
  );
  if (worker) broker.approveProcess = approve;
  const run = (name: string, spec: ProcessSpec) =>
    broker.execute(
      { name, arguments: { ...spec }, id: "fixture" },
      "build",
      AbortSignal.timeout(60000),
    );
  return {
    config,
    root,
    home,
    settings,
    issuer,
    broker,
    prompts,
    run,
    started: () =>
      db.events(id).filter((e) => e.type === "operation.process").length,
    answer: (fn: Approval) => (answer = fn),
  };
}

test("F055 inherited private configuration cannot lose its worker restrictions", (t) => {
  const f = fixture(t, true, [{ ...rule(shells[0]), worker: "deny" }]);
  const nested = new Config(join(f.home, "ephemeral"), f.root);
  nested.inheritConfiguration(f.config);
  assert(nested.trusted);
  const broker = new Broker(
    nested,
    f.broker.db,
    f.broker.id,
    async () => true,
    "workspace",
  );
  assert(
    !broker.tools("build", false).some((tool) => tool.name === "run_process"),
  );
  assert.throws(() => nested.trust(true), /delegated trust/);
  f.issuer.trust(false);
  f.issuer.trust(true);
  assert(!nested.trusted);
});

test("F057 worker replay preserves the tool that was actually approved", (t) => {
  const f = fixture(t, true, [rule(suite), rule(suite, "ask", "test")]);
  const { db, id } = f.broker;
  const check = {
    command: "node --test check.cjs",
    revision: revision(f.root),
    summary: "ok",
    exitCode: 0,
  };
  for (const name of ["run_process", "test"]) {
    db.begin(id, name, { name, spec: suite });
    db.finish(id, name, { ok: true, check, isolatedUnchanged: true });
  }
  assert.deepEqual(replays(db, id, f.root, [check], false), [
    { name: "run_process", arguments: suite },
    { name: "test", arguments: suite },
  ]);
});

test("F046 host execution needs a fresh interactive parent approval", async (t) => {
  const f = fixture(t, false, undefined);
  const spec = { executable: process.execPath, argv: ["-e", 'console.log("one-time")'] };
  // Even an approving callback on a headless broker must never be reached.
  assert.equal((await f.run("run_process", spec)).processDenial, "isolation");
  assert.equal(f.prompts.length, 0);
  assert.equal(f.started(), 0);
  const interactive = new Broker(
    f.config, f.broker.db, f.broker.id, f.broker.approve, "workspace", true,
  );
  const run = () => interactive.execute(
    { id: "host", name: "run_process", arguments: spec },
    "build",
    AbortSignal.timeout(10000),
  );
  f.answer(async (detail, scope, request) => {
    assert.match(detail, /БЕЗ ИЗОЛЯЦИИ.*DOVETAIL_SANDBOX_IMAGE.*SHA256/);
    assert.equal(scope, undefined);
    assert.equal(request, undefined);
    return f.prompts.length === 2;
  });
  assert((await run()).denied);
  const allowed = await run();
  assert(allowed.ok && !allowed.isolatedUnchanged, allowed.content);
  assert.equal(JSON.parse(allowed.content).stdout.trim(), "one-time");
  assert((await run()).denied);
  assert.equal(f.prompts.length, 3);
  assert.equal(f.started(), 1);
});

test(
  "F057 revoked pre-launch consent closes the journal without starting a command",
  docker,
  async (t) => {
    const f = fixture(t, false, [rule(suite, "allow", "test")], true);
    const { db, id } = f.broker;
    const book = new ApprovalBook(f.home, f.root);
    f.broker.permission = "ask";
    f.answer(async (_detail, _scope, request) => {
      assert(request?.inputs);
      const saved = book.save("project", f.config.trustVersion, request, []);
      book.revoke(saved);
      return true;
    });
    await assert.rejects(f.run("test", suite), /Approval revoked/);
    assert.equal(f.started(), 0);
    assert.deepEqual(db.unknown(id), []);
    const receipt = db
      .events(id)
      .find((event) => event.type === "operation.finished");
    assert.equal(receipt?.data.result.dispatched, false);
  },
);

test("F055 strict settings reject incomplete rules and attempts to elevate workers", (t) => {
  const f = fixture(t, false, []);
  for (const extra of [
    { argv: undefined },
    { argv: ["\x00"] },
    { executable: "./bash" },
    { tool: "other" },
    { env: { PATH: "." } },
    { cwd: "../other" },
    { worker: "allow" },
    { prefix: true },
  ]) {
    writeFileSync(
      f.settings,
      JSON.stringify({ processRules: [{ ...rule(shells[0]), ...extra }] }),
    );
    assert.throws(() => new Config(f.home, f.root), /Invalid settings/);
  }
});

for (const worker of [false, true]) {
  const who = worker ? "worker" : "main";
  test(
    "F046 " + who + " autonomous workspace writes only the allowed file and tests in a networkless copy",
    docker,
    async (t) => {
      const f = fixture(t, worker, undefined, true, [
        { operation: "create_file", path: "check.cjs", decision: "allow" },
      ]);
      const create = (path: string, content: string) => f.broker.execute(
        { id: path, name: "create_file", arguments: { path, content } },
        "build",
        AbortSignal.timeout(10000),
      );
      assert((await create("forbidden.txt", "blocked")).denied);
      assert(!existsSync(join(f.root, "forbidden.txt")));
      const script = `
        const assert = require("node:assert/strict")
        const fs = require("node:fs")
        const net = require("node:net")
        require("node:test")("no host writes or outbound route", async () => {
          assert.equal(process.cwd(), "/work")
          assert.deepEqual(Object.keys(require("node:os").networkInterfaces()), ["lo"])
          assert.equal(fs.existsSync(".env"), false)
          assert.equal(fs.existsSync("hidden"), false)
          assert.throws(() => fs.appendFileSync("/input/check.cjs", "changed"), /EROFS|EACCES/)
          assert.throws(() => fs.writeFileSync("/outside", "changed"), /EROFS|EACCES/)
          fs.writeFileSync("check.cjs", "disposable")
          await assert.rejects(new Promise((resolve, reject) => {
            const socket = net.connect(443, "192.0.2.1")
            socket.once("connect", () => { socket.destroy(); resolve() })
            socket.once("error", reject)
          }), /ENETUNREACH|EHOSTUNREACH/)
        })
      `;
      const written = await create("check.cjs", script);
      assert(written.ok, written.content);
      writeFileSync(join(f.root, ".env"), "SYNTHETIC=fixture");
      writeFileSync(join(f.root, ".dovetailignore"), "hidden\n");
      writeFileSync(join(f.root, "hidden"), "fixture");
      const result = await f.run("test", suite);
      assert(result.ok && result.isolatedUnchanged && result.check, result.content);
      assert.equal(result.check.exitCode, 0);
      assert.match(result.check.summary, /no host writes or outbound route/);
      assert.equal(result.check.revision, revision(f.root));
      assert.equal(readFileSync(join(f.root, "check.cjs"), "utf8"), script);
      assert.equal(f.started(), 1);
      assert.deepEqual(f.prompts, []);
      if (worker) assert(!existsSync(join(f.issuer.root, "check.cjs")));
    },
  );
  test(
    "F055 " +
      who +
      " binds each shell, argv boundaries, cwd, environment and limits, blocks host fallback",
    async (t) => {
      const f = fixture(
        t,
        worker,
        shells.map((s) => rule(s)),
      );
      f.broker.enableJobs();
      const names = f.broker.tools("build", false).map((t) => t.name);
      assert(
        names.includes("run_process") &&
          !names.includes("test") &&
          !names.includes("start_process"),
      );
      for (const spec of shells) {
        const decide = (...rules: ProcessRule[]) =>
          processDecision(rules, worker, "run_process", spec);
        assert.equal(decide(rule(spec)), "allow");
        assert.equal(decide(rule(spec, "ask"), rule(spec)), "ask");
        assert.equal(
          decide(rule(spec, "ask"), rule(spec, "deny"), rule(spec)),
          "deny",
        );
        assert.equal(
          decide({ ...rule(spec), worker: "deny" }),
          worker ? "deny" : "allow",
        );
        assert.equal(
          decide({ ...rule(spec), worker: "ask" }),
          worker ? "ask" : "allow",
        );
        const denied = await f.run("run_process", spec);
        assert(denied.denied && denied.content.includes("verified isolation"));
        for (const patch of [
          { executable: "/bin/" + spec.executable },
          { argv: [spec.argv.join(" ")] },
          { argv: [...spec.argv, "extra"] },
          { cwd: "other" },
          { env: { CI: "no" } },
          { timeout: 1000 },
          { maxOutput: 500 },
        ])
          assert.match(
            (await f.run("run_process", { ...spec, ...patch })).content,
            /processRules/,
          );
        for (const name of [
          "test",
          "build",
          "typecheck",
          "lint",
          "start_process",
          "start_pty",
        ])
          assert.match((await f.run(name, spec)).content, /processRules/);
      }
      for (const executable of ["git", "/usr/bin/git", "GIT.EXE", "git-push"]) {
        const spec = { executable, argv: ["status"] };
        assert.equal(
          processDecision([rule(spec)], worker, "run_process", spec),
          "deny",
        );
        assert.match((await f.run("run_process", spec)).content, /Git tools/);
      }
      f.broker.permission = "custom";
      f.config.settings.custom = { read: "deny", process: "allow" };
      assert.equal(f.broker.registry("build", false).length, 0);
      assert((await f.run("run_process", shells[0])).denied);
      assert.equal(f.started(), 0);
      assert.equal(f.prompts.length, 0);
    },
  );

  test(
    "F055 " +
      who +
      " disposable Bash confirms consent, cwd, env and literal argv, revocation wins",
    docker,
    async (t) => {
      const spec = shells[0];
      const f = fixture(t, worker, [rule(spec, "ask")], true);
      f.answer(async (detail, scope, request) => {
        assert.equal(scope, undefined);
        assert.equal(request, undefined);
        assert(
          detail.includes(JSON.stringify(spec)) &&
            detail.includes("no network"),
        );
        return true;
      });
      const result = await f.run("run_process", spec);
      assert(result.ok && result.isolatedUnchanged, result.content);
      assert.equal(
        JSON.parse(result.content).stdout.trim(),
        "/work/sub|yes|literal space",
      );
      f.answer(async () => false);
      assert((await f.run("run_process", spec)).denied);
      f.answer(async () => {
        writeFileSync(f.settings, '{"processRules":[]}');
        return true;
      });
      assert((await f.run("run_process", spec)).denied);
      writeFileSync(
        f.settings,
        JSON.stringify({ processRules: [rule(spec, "ask")] }),
      );
      assert((await f.run("run_process", spec)).denied);
      assert.equal(f.started(), 1);
      assert.equal(f.prompts.length, 3);
    },
  );

  test(
    "F057 " +
      who +
      " isolated test, build, syntax lint and typecheck enforce distinct exact commands",
    docker,
    async (t) => {
      const build = {
        executable: "node",
        argv: ["tsc.js", "--lib", "es5", "app.ts"],
      };
      const lint = { executable: "node", argv: ["--check", "check.cjs"] };
      const typecheck = {
        executable: "node",
        argv: [...build.argv, "--noEmit"],
      };
      const rules = [
        rule(suite, "allow", "test"),
        rule(build, "allow", "build"),
        rule(lint, "ask", "lint"),
        rule(typecheck, "allow", "typecheck"),
      ];
      const f = fixture(t, worker, rules, true);
      const lib = dirname(createRequire(import.meta.url).resolve("typescript"));
      for (const file of [
        "tsc.js",
        "_tsc.js",
        "lib.es5.d.ts",
        "lib.decorators.d.ts",
        "lib.decorators.legacy.d.ts",
      ])
        copyFileSync(join(lib, file), join(f.root, file));
      writeFileSync(join(f.root, "app.ts"), "const value: number = 1;");
      writeFileSync(
        join(f.root, "check.cjs"),
        'require("node:test")("ok",()=>{});',
      );
      for (const { tool, executable, argv } of rules) {
        for (const other of rules.filter((r) => r.tool !== tool))
          assert((await f.run(other.tool, { executable, argv })).denied);
        const r = await f.run(tool, { executable, argv });
        assert(r.ok && r.isolatedUnchanged, r.content);
        assert.equal(JSON.parse(r.content).code, 0);
        assert.equal(!!r.check, tool === "test");
      }
      assert(!existsSync(join(f.root, "app.js")));
      assert.equal(f.prompts.length, 1);
      writeFileSync(join(f.root, "app.ts"), 'const value: number = "wrong";');
      const error = await f.run("typecheck", typecheck);
      assert(!error.ok && !error.check);
      assert.equal(JSON.parse(error.content).code, 2);
      assert.match(error.content, /TS2322/);
      assert.equal(f.started(), 5);
      f.answer(async () => {
        writeFileSync(
          join(f.root, "check.cjs"),
          "throw Error('changed during approval')",
        );
        return true;
      });
      await assert.rejects(
        f.run("lint", lint),
        /Project changed after approval/,
      );
      assert.equal(f.started(), 5);
    },
  );
  test(
    "F057 " + who + " gets no verification receipt for a wholly skipped suite",
    docker,
    async (t) => {
      const f = fixture(t, worker, [rule(suite, "allow", "test")], true);
      writeFileSync(
        join(f.root, "check.cjs"),
        'require("node:test").skip("placeholder",()=>{});',
      );
      const skipped = await f.run("test", suite);
      const report = JSON.parse(skipped.content);
      assert.equal(report.code, 0);
      assert.match(report.stdout, /skipped 1/);
      assert.equal(skipped.check, undefined);
      assert.equal(f.started(), 1);
    },
  );
}

test(
  "F057 project approval cannot follow a changed script, rule set or trust generation",
  docker,
  async (t) => {
    const command = rule(suite, "allow", "test");
    const f = fixture(t, false, [command], true);
    const script = join(f.root, "check.cjs");
    const original = 'require("node:test")("one",()=>{});';
    writeFileSync(script, original);
    const book = new ApprovalBook(f.home, f.root);
    f.broker.permission = "ask";
    let first = true;
    f.answer(async (_detail, _scope, request) => {
      assert(request?.inputs);
      const generation = f.broker.config.trustVersion;
      if (first) {
        book.save("project", generation, request, []);
        first = false;
        return true;
      }
      return !!book.consume(generation, request);
    });
    assert((await f.run("test", suite)).ok);
    assert((await f.run("test", suite)).ok);
    writeFileSync(script, original + "\n// changed");
    assert((await f.run("test", suite)).denied);
    writeFileSync(script, original);
    writeFileSync(
      f.settings,
      JSON.stringify({ processRules: [command, rule(shells[0])] }),
    );
    f.broker.config = new Config(f.home, f.root);
    assert((await f.run("test", suite)).denied);
    writeFileSync(f.settings, JSON.stringify({ processRules: [command] }));
    f.broker.config = new Config(f.home, f.root);
    assert((await f.run("test", suite)).denied);
    f.issuer.trust(false);
    f.issuer.trust(true);
    f.broker.config = new Config(f.home, f.root);
    assert((await f.run("test", suite)).denied);
    assert.equal(f.started(), 2);
  },
);
