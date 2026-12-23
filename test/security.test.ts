import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  linkSync,
  symlinkSync,
  renameSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  runProcess,
  redact,
  readChecked,
  safePath,
  decide,
  sandboxStatus,
  fingerprint,
} from "../src/security/index.js";

function workspace(t: TestContext) {
  const base = realpathSync.native(
    mkdtempSync(join(tmpdir(), "Dovetail тест ")),
  );
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const root = join(base, "проект c пробелами");
  mkdirSync(root);
  return { base, root };
}
test("A09 escape, stale directory, junction, hardlink, ADS, ignored file, hidden data", (t) => {
  const { base, root } = workspace(t);
  writeFileSync(join(root, ".dovetailignore"), "private/\n*.bak\n");
  mkdirSync(join(root, "dir"));
  mkdirSync(join(base, "other"));
  const out = join(base, "other", "file");
  writeFileSync(out, "canary");
  const checked = safePath(root, "dir/file", true);
  renameSync(join(root, "dir"), join(root, "orig"));
  symlinkSync(join(base, "other"), join(root, "dir"), "junction");
  linkSync(out, join(root, "linked"));
  for (const name of [
    checked,
    "dir/file",
    "linked",
    "../other/file",
    ".env.local",
    "foo/.git/x",
    "id_rsa",
    "private/file",
    "file.bak",
    "//x/a",
    "C:relative",
    "file:stream",
    "NUL.txt",
    ".dovetailignore",
    ".dovetail/config.json",
    ".. /x",
  ]) {
    assert.throws(() => safePath(root, name), name);
    assert.throws(() => safePath(root, name, true), name);
  }
  assert.throws(() => readChecked(checked, 1024));
  assert.equal(readFileSync(out, "utf8"), "canary");
  const path = safePath(root, "valid");
  writeFileSync(path, "ok");
  assert.equal(readChecked(path, 2).toString(), "ok");
  assert.throws(() => readChecked(path, 1));
  writeFileSync(join(root, ".dovetailignore"), "valid");
  assert.throws(() => safePath(root, "valid"));
});
test("A09 redaction before display or logging", () => {
  for (const data of [
    "Authorization: Bearer canary",
    "api_key=canary",
    '"password": "canary"',
    "sk-1234567890canary",
    "https://me:canary@example.org",
    "-----BEGIN PRIVATE KEY-----\ncanary",
  ]) {
    assert.doesNotMatch(redact(data), /canary/);
  }
  assert.equal(redact("\x1b[2Jстрока\r\n"), "строка\n");
});
test("A10 policy does not take instructions from tool data", () => {
  const policy = {
    trusted: true,
    mode: "build",
    permission: "workspace",
    sandbox: true,
    effect: "process",
  } as const;
  assert.equal(decide(policy), "allow");
  assert.equal(decide({ ...policy, trusted: false }), "deny");
  assert.equal(decide({ ...policy, mode: "plan" }), "deny");
  assert.equal(decide({ ...policy, effect: "external" }), "ask");
  assert.equal(decide({ ...policy, effect: "protected" }), "ask");
  assert.equal(decide({ ...policy, permission: "custom" }), "deny");
  assert.equal(decide({ ...policy, permission: "read-only" }), "deny");
  assert.equal(
    decide({
      ...policy,
      permission: "custom",
      custom: { process: "allow" },
      sandbox: false,
    }),
    "ask",
  );
});
test("A11 isolation unavailable never falls back to local", async (t) => {
  const { root } = workspace(t);
  const old = process.env.DOVETAIL_SANDBOX_IMAGE;
  delete process.env.DOVETAIL_SANDBOX_IMAGE;
  try {
    assert.equal((await sandboxStatus()).available, false);
    assert.equal(
      decide({
        trusted: true,
        mode: "build",
        permission: "workspace",
        sandbox: false,
        effect: "process",
      }),
      "ask",
    );
    await assert.rejects(
      runProcess(
        root,
        {
          executable: process.execPath,
          argv: ["-e", 'require("fs").writeFileSync("bad","1")'],
        },
        new AbortController().signal,
        true,
      ),
    );
    assert(!existsSync(join(root, "bad")));
  } finally {
    if (old) process.env.DOVETAIL_SANDBOX_IMAGE = old;
  }
});
test("No secret inheritance, bounded output, environment and command approval binding", async (t) => {
  const { root } = workspace(t);
  process.env.DOVETAIL_TEST_TOKEN = "canary";
  try {
    const spec = {
      executable: process.execPath,
      argv: [
        "-e",
        'console.log(process.env.DOVETAIL_TEST_TOKEN || "safe"); console.log("x".repeat(10000))',
      ],
      maxOutput: 42,
    };
    const result = await runProcess(
      root,
      spec,
      new AbortController().signal,
      false,
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^safe/);
    assert(result.truncated);
    assert.equal(result.stdout.length, 42);
    assert.notEqual(
      fingerprint(root, spec),
      fingerprint(root, { ...spec, env: { CI: "1" } }),
    );
    await assert.rejects(
      runProcess(
        root,
        { ...spec, env: { PATH: root } },
        new AbortController().signal,
        false,
      ),
    );
  } finally {
    delete process.env.DOVETAIL_TEST_TOKEN;
  }
});
test("A20 cancellation terminates running child and grandchild, next process works", async (t) => {
  const { root } = workspace(t);
  const abort = new AbortController();
  const executable = process.execPath;
  const code =
    'require("fs").writeFileSync("pid",String(process.pid));setInterval(()=>{},1000)';
  const parent =
    'require("child_process").spawn(process.execPath,["-e",' +
    JSON.stringify(code) +
    "]);setInterval(()=>{},1000)";
  const run = runProcess(
    root,
    { executable, argv: ["-e", parent], timeout: 8000 },
    abort.signal,
    false,
  );
  const pidFile = join(root, "pid");
  for (let i = 0; i < 200 && !existsSync(pidFile); i++) await delay(20);
  abort.abort();
  const result = await run;
  assert.equal(result.code, 130);
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert(pid > 0);
  await delay(200);
  assert.throws(() => process.kill(pid, 0));
  assert.equal(
    (
      await runProcess(
        root,
        { executable, argv: ["-v"] },
        new AbortController().signal,
        false,
      )
    ).code,
    0,
  );
  assert.equal(
    (
      await runProcess(
        root,
        { executable, argv: ["-e", "setInterval(()=>{},1000)"], timeout: 100 },
        new AbortController().signal,
        false,
      )
    ).code,
    124,
  );
});
test(
  "Docker A11 real network, hidden files, host and filesystem isolation",
  { skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE },
  async (t) => {
    const { root } = workspace(t);
    const old = process.env.DOVETAIL_SANDBOX_IMAGE;
    process.env.DOVETAIL_SANDBOX_IMAGE =
      process.env.DOVETAIL_TEST_PYTHON_IMAGE!;
    try {
      writeFileSync(join(root, "source"), "original");
      writeFileSync(join(root, ".env"), "canary");
      writeFileSync(join(root, ".dovetailignore"), "hidden\n");
      writeFileSync(join(root, "hidden"), "canary");
      const status = await sandboxStatus();
      assert(status.available, status.reason);
      const code = [
        "import socket, errno, pathlib",
        'assert not pathlib.Path(".env").exists() and not pathlib.Path("hidden").exists()',
        'assert open("source").read()=="original"',
        'open("source","w").write("changed")',
        'for name in ["/outside","/input/source"]:',
        ' try: open(name,"w");raise Exception("unexpected write")',
        " except OSError: pass",
        'assert socket.socket().connect_ex(("192.0.2.1",443)) in (errno.ENETUNREACH,errno.EHOSTUNREACH)',
      ].join("\n");
      const result = await runProcess(
        root,
        { executable: "python", argv: ["-c", code] },
        new AbortController().signal,
        true,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.equal(readFileSync(join(root, "source"), "utf8"), "original");
    } finally {
      if (old) process.env.DOVETAIL_SANDBOX_IMAGE = old;
      else delete process.env.DOVETAIL_SANDBOX_IMAGE;
    }
  },
);
import { httpGet } from "../src/security/index.js";
test("Explicit HTTP policy rejects metadata, loopback aliases, credentials, file URLs", async () => {
  for (const url of [
    "http://127.1/",
    "http://[::ffff:7f00:1]/",
    "http://[::1]/",
    "http://169.254.169.254/",
    "http://0x7f000001/",
    "https://user:pass@example.org",
    "file:///etc/hosts",
    "https://example.org/?token=canary",
  ]) {
    await assert.rejects(
      httpGet(url, new AbortController().signal),
      /prohibited|explicit public/,
    );
  }
});
test(
  "Isolated Linux toolchain runs TypeScript and Go without exposing a writable SDK",
  {
    skip:
      !process.env.DOVETAIL_TEST_PYTHON_IMAGE ||
      !process.env.DOVETAIL_SANDBOX_RUNTIME,
  },
  async (t) => {
    const { root } = workspace(t);
    const old = process.env.DOVETAIL_SANDBOX_IMAGE;
    const sdk = process.env.DOVETAIL_SANDBOX_RUNTIME!;
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_TEST_PYTHON_IMAGE;
    try {
      writeFileSync(
        join(root, "go.mod"),
        "module example.test/eval\n\ngo 1.21\n",
      );
      writeFileSync(
        join(root, "public_test.go"),
        'package eval\nimport "testing"\nfunc TestAnswer(t *testing.T){ if 6*7!=42 { t.Fatal("wrong") } }',
      );
      writeFileSync(
        join(root, "public.test.ts"),
        [
          "import { test } from 'node:test'",
          "import { writeFileSync } from 'node:fs'",
          "import assert from 'node:assert/strict'",
          "const value: number = 6 * 7",
          "test('answer',()=>{assert.equal(value,42);assert.throws(()=>writeFileSync('/opt/toolchain/no-write','!'),{code:'EROFS'})})",
        ].join("\n"),
      );
      for (const [executable, ...argv] of [
        ["node", "--test", "public.test.ts"],
        ["go", "test", "./..."],
      ]) {
        if (executable === "go" && process.env.DOVETAIL_TEST_GO_RUNTIME)
          process.env.DOVETAIL_SANDBOX_RUNTIME =
            process.env.DOVETAIL_TEST_GO_RUNTIME;
        const r = await runProcess(
          root,
          { executable, argv },
          new AbortController().signal,
          true,
        );
        assert.equal(r.code, 0, JSON.stringify(r));
        assert.match(
          r.stdout,
          executable === "node" ? /answer/ : /ok\s+example\.test\/eval/,
        );
      }
    } finally {
      process.env.DOVETAIL_SANDBOX_RUNTIME = sdk;
      if (old) process.env.DOVETAIL_SANDBOX_IMAGE = old;
      else delete process.env.DOVETAIL_SANDBOX_IMAGE;
    }
  },
);
import { runtimeOptions } from "../src/security/process.js";
test("Synthetic toolchain rejects project, state, aliases and unrecognized payload", (t) => {
  const { root, base } = workspace(t);
  const old = process.env.DOVETAIL_HOME;
  const runtime = join(base, "sdk");
  const sdk = (dir: string) => {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "node"), "fixture");
  };
  sdk(runtime);
  sdk(root);
  const alias = join(base, "alias");
  symlinkSync(runtime, alias, "junction");
  try {
    assert.throws(() => runtimeOptions(root, "."), /Unsafe/);
    assert.throws(() => runtimeOptions(root, root), /Unsafe/);
    assert.throws(() => runtimeOptions(root, alias), /Unsafe/);
    process.env.DOVETAIL_HOME = runtime;
    assert.throws(() => runtimeOptions(root, runtime), /Unsafe/);
    process.env.DOVETAIL_HOME = join(base, "state");
    assert(
      runtimeOptions(root, runtime).some((opt) =>
        opt.includes("target=/opt/toolchain,readonly"),
      ),
    );
    writeFileSync(join(runtime, ".env"), "canary");
    assert.throws(() => runtimeOptions(root, runtime), /Unsafe/);
  } finally {
    if (old) process.env.DOVETAIL_HOME = old;
    else delete process.env.DOVETAIL_HOME;
  }
});
test(
  "Linux SDK seed refuses mismatched checksum before extraction or execution",
  {
    skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE,
  },
  async (t) => {
    const { root, base } = workspace(t);
    const runtime = join(base, "sdk");
    mkdirSync(join(runtime, "go", "bin"), { recursive: true });
    writeFileSync(join(runtime, "go", "bin", "go"), "fixture");
    writeFileSync(
      join(runtime, "go", "gocache.tar.gz"),
      "not a trusted archive",
    );
    const env = {
      DOVETAIL_SANDBOX_IMAGE: process.env.DOVETAIL_TEST_PYTHON_IMAGE!,
      DOVETAIL_SANDBOX_RUNTIME: runtime,
      DOVETAIL_SANDBOX_GOCACHE_SHA256: "0".repeat(64),
      DOVETAIL_SANDBOX_GOSDK_SHA256: "",
    };
    const old = { ...process.env };
    try {
      Object.assign(process.env, env);
      const r = await runProcess(
        root,
        { executable: "go", argv: ["test", "./..."] },
        new AbortController().signal,
        true,
      );
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /SDK cache checksum mismatch/);
    } finally {
      for (const key of Object.keys(env)) {
        if (old[key] !== undefined) process.env[key] = old[key];
        else delete process.env[key];
      }
    }
  },
);

test("custom permissions cover every effect, trust, mode, isolation and decision", () => {
  const effects = [
    "read",
    "write",
    "protected",
    "process",
    "network",
    "external",
  ] as const;
  for (const effect of effects)
    for (const trusted of [false, true])
      for (const sandbox of [false, true])
        for (const mode of ["ask", "plan", "build", "review", "goal"])
          for (const rule of [undefined, "deny", "ask", "allow"] as const) {
            const custom = rule === undefined ? {} : { [effect]: rule };
            const got = decide({
              mode,
              permission: "custom",
              effect,
              trusted,
              sandbox,
              custom,
            });
            const label = JSON.stringify({
              effect,
              mode,
              trusted,
              sandbox,
              rule,
            });
            if (
              !trusted ||
              mode === "ask" ||
              !rule ||
              rule === "deny" ||
              (effect !== "read" && ["review", "plan"].includes(mode))
            ) {
              assert.equal(got, "deny", label);
            } else if (
              rule === "ask" ||
              ["protected", "external", "network"].includes(effect) ||
              (effect === "process" && !sandbox)
            ) {
              assert.equal(got, "ask", label);
            } else assert.equal(got, "allow", label);
          }
});
