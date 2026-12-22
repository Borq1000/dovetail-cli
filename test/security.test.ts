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
