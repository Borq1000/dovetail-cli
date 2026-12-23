import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker, type Approval } from "../src/broker.js";
import { Config } from "../src/config.js";
import { sandboxStatus, type ProcessSpec } from "../src/security/process.js";
import type { ProcessRule } from "../src/security/process-rules.js";
import { Store } from "../src/store/index.js";

const cwd = "shell fixture";
const args = ["two words", "literal;$HOME"];
function command(executable: string, ...argv: string[]): ProcessSpec {
  return {
    executable,
    argv,
    cwd,
    env: { CI: "fixture value" },
    timeout: 30000,
    maxOutput: 4096,
  };
}
const bash = command("bash", "--noprofile", "--norc", "probe.sh", ...args);
const pwsh = command(
  "pwsh",
  "-NoProfile",
  "-NonInteractive",
  "-File",
  "probe.ps1",
  ...args,
);
const windows = [
  command(
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Write-Output $env:CI",
  ),
  command("cmd.exe", "/d", "/c", "echo %CI%"),
];

function fixture(
  t: TestContext,
  worker: boolean,
  specs: ProcessSpec[],
  image?: string,
) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-shell-")));
  const dir = (name: string) => {
    const path = join(temp, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const old = process.env.DOVETAIL_SANDBOX_IMAGE;
  const sdk = process.env.DOVETAIL_SANDBOX_RUNTIME;
  if (image) process.env.DOVETAIL_SANDBOX_IMAGE = image;
  else delete process.env.DOVETAIL_SANDBOX_IMAGE;
  delete process.env.DOVETAIL_SANDBOX_RUNTIME;
  t.after(() => {
    if (old === undefined) delete process.env.DOVETAIL_SANDBOX_IMAGE;
    else process.env.DOVETAIL_SANDBOX_IMAGE = old;
    if (sdk !== undefined) process.env.DOVETAIL_SANDBOX_RUNTIME = sdk;
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const home = dir("home");
  const settings = join(home, "settings.json");
  const rules: ProcessRule[] = specs.flatMap((spec) => [
    { ...spec, tool: "run_process", decision: "ask" },
    { ...spec, tool: "run_process", env: { CI: "blocked" }, decision: "allow" },
    { ...spec, tool: "run_process", env: { CI: "blocked" }, decision: "deny" },
  ]);
  const original = JSON.stringify({ processRules: rules });
  writeFileSync(settings, original);
  const parent = new Config(home, dir("project"));
  parent.trust(true);
  const config = worker ? new Config(dir("private"), dir("checkout")) : parent;
  if (worker) parent.bindChild(config);
  const work = join(config.root, cwd);
  mkdirSync(work);
  writeFileSync(join(config.root, ".env"), "SYNTHETIC=fixture");
  const db = new Store(config.root, ":memory:");
  t.after(() => db.close());
  const id = db.create("demo", "build").id;
  let answer: Approval = async () => assert.fail("Unexpected approval");
  const approve: Approval = (...params) => answer(...params);
  // Even an interactive parent cannot switch to a host process under rules.
  const broker = new Broker(
    config,
    db,
    id,
    worker ? async () => false : approve,
    "workspace",
    !worker,
  );
  if (worker) broker.approveProcess = approve;
  let serial = 0;
  return {
    work,
    answer: (fn: Approval) => (answer = fn),
    run: (spec: ProcessSpec) =>
      broker.execute(
        { id: String(++serial), name: "run_process", arguments: { ...spec } },
        "build",
        AbortSignal.timeout(60000),
      ),
    starts: () =>
      db
        .events(id)
        .filter((e) => e.type === "operation.process")
        .map((e) => e.data.container),
    revoke: () => writeFileSync(settings, '{"processRules":[]}'),
    restore: () => writeFileSync(settings, original),
  };
}

const bashImage = process.env.DOVETAIL_WORKER_TEST_IMAGE;
const pwshImage = process.env.DOVETAIL_PWSH_TEST_IMAGE;
const probes = [
  {
    spec: bash,
    image: bashImage,
    file: "probe.sh",
    interpreter: /^\d+\.\d+/,
    script: [
      "[[ ! -e ../.env ]] || exit 29",
      'printf "%s\\n" "$BASH_VERSION" "$PWD" "$CI" "$#" "$1" "$2"',
      "echo disposable > marker",
    ].join("\n"),
  },
  {
    spec: pwsh,
    image: pwshImage,
    file: "probe.ps1",
    interpreter: /^Core$/,
    script: [
      "if (Test-Path -LiteralPath '../.env') { exit 29 }",
      "if ($env:HOME -cne '/tmp' -or (Test-Path -LiteralPath '/tmp/dovetail-pwsh-home')) { exit 30 }",
      "Set-Content -LiteralPath /tmp/dovetail-pwsh-home -Value disposable -ErrorAction Stop",
      "$PSVersionTable.PSEdition",
      "$PWD.Path",
      "$env:CI",
      "$args.Count",
      "$args[0]",
      "$args[1]",
      "Set-Content -LiteralPath marker -Value disposable -ErrorAction Stop",
    ].join("\n"),
  },
];

for (const worker of [false, true]) {
  const role = worker ? "worker" : "main";
  test(
    "F055 " +
      role +
      " exact shell rules refuse host fallback and expire on revocation",
    async (t) => {
      const specs = [bash, pwsh, ...windows];
      const f = fixture(t, worker, specs);
      const status = await sandboxStatus();
      assert.equal(status.available, false);
      assert.equal(status.imageShells, undefined);
      for (const spec of specs) {
        assert.equal((await f.run(spec)).processDenial, "isolation");
        for (const change of [
          { executable: spec.executable.toUpperCase() },
          { argv: [...spec.argv.slice(0, -1), spec.argv.at(-1)! + " "] },
          { argv: [spec.argv.join(" ")] },
          { cwd: "." },
          { env: { CI: "blocked" } },
          { timeout: 30001 },
          { maxOutput: 4095 },
        ])
          assert.equal(
            (await f.run({ ...spec, ...change })).processDenial,
            "processRules",
          );
      }
      f.revoke();
      assert.equal((await f.run(bash)).processDenial, "processRules");
      f.restore();
      for (const spec of specs)
        assert.equal((await f.run(spec)).processDenial, "processRules");
      assert.deepEqual(f.starts(), []);
    },
  );

  for (const { spec, file, script, interpreter, image } of probes)
    test(
      "F055 " +
        role +
        " isolated " +
        spec.executable +
        " observes exact arguments and blocks changed scripts",
      {
        skip: image
          ? false
          : "Needs trusted local Linux image with " + spec.executable,
      },
      async (t) => {
        const f = fixture(t, worker, [spec], image);
        const status = await sandboxStatus();
        assert(status.available, status.reason);
        assert.equal(status.imageShells?.[spec.executable], true);
        const path = join(f.work, file);
        writeFileSync(path, script);
        f.answer(async (detail, scope, request) => {
          assert(
            detail.includes(JSON.stringify(spec)) &&
              detail.includes("no network"),
          );
          assert.equal(scope, undefined);
          assert.equal(request, undefined);
          return true;
        });
        const result = await f.run(spec);
        assert(result.ok && result.isolatedUnchanged, result.content);
        const [version, ...observed] = JSON.parse(result.content)
          .stdout.trim()
          .split(/\r?\n/);
        assert.match(version, interpreter);
        assert.deepEqual(observed, [
          "/work/" + cwd,
          spec.env!.CI,
          "2",
          ...args,
        ]);
        assert(!existsSync(join(f.work, "marker")));
        f.answer(async () => {
          writeFileSync(path, script + "\n# changed during consent");
          return true;
        });
        await assert.rejects(f.run(spec), /Project changed after approval/);
        assert.equal(f.starts().length, 1);
        assert.match(f.starts()[0], /^dovetail-/);
      },
    );

  test(
    "F055 " + role + " absent Windows shells stay in the Linux container",
    {
      skip:
        !bashImage && "Needs trusted Linux Bash image without Windows wrappers",
    },
    async (t) => {
      const f = fixture(t, worker, windows, bashImage);
      const status = await sandboxStatus();
      assert(status.available, status.reason);
      assert.equal(status.imageShells?.bash, true);
      for (const spec of windows) {
        assert.equal(status.imageShells?.[spec.executable], false);
        f.answer(
          async (detail) =>
            detail.includes("no network") &&
            detail.includes(JSON.stringify(spec)),
        );
        const result = await f.run(spec);
        assert(!result.ok && result.isolatedUnchanged, result.content);
        const failure = JSON.parse(result.content);
        assert.equal(failure.code, 127);
        assert.equal(failure.stdout, "");
        assert(failure.stderr.includes(spec.executable));
      }
      assert.equal(f.starts().length, windows.length);
      for (const container of f.starts()) assert.match(container, /^dovetail-/);
    },
  );
}
