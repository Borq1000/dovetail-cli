import { test } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFileSync, execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";
test("F291–293 /review sends explicit Git diff and advisory graph through approval to loopback, custom deny sends nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dt-impact-e2e-"));
  const root = join(dir, "root"),
    home = join(dir, "home");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(body);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: { role: "assistant", content: "Review response" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 325, completion_tokens: 3 },
      }),
    );
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = {
    ...process.env,
    DOVETAIL_HOME: home,
    DOVETAIL_TEST_MONO_KEY: "loopback-key",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "local",
      profiles: {
        local: {
          provider: "custom",
          protocol: "chat-completions",
          model: "local",
          apiKeyEnv: "DOVETAIL_TEST_MONO_KEY",
          baseURL: "http://127.0.0.1:" + address.port + "/v1",
          tariff: { currency: "USD", input: 1, output: 1 },
          capabilities: { streaming: "no", tools: "no", contextTokens: 65536 },
        },
      },
    }),
  );
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
      { env, cwd: root, windowsHide: true, stdio: "pipe" },
    );
  git("init");
  writeFileSync(join(root, "CODEOWNERS"), "*.ts @coverage");
  writeFileSync(join(root, "value.ts"), "export const rate = 3;");
  writeFileSync(
    join(root, "suite.test.ts"),
    "import {rate} from './value.js';\nconst INTERNAL_MARKER=3;",
  );
  writeFileSync(join(root, "private.test.ts"), "import './value.js'");
  writeFileSync(join(root, ".dovetailignore"), "private.test.ts");
  git("add", "--", ".");
  git("commit", "-m", "fixture");
  writeFileSync(join(root, "value.ts"), "export const rate = 58;");
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const launch = promisify(execFile);
  await launch(process.execPath, [cli, "trust", "--root", root], {
    cwd: root,
    env,
  });
  const shim = join(dir, "shim.mjs");
  writeFileSync(
    shim,
    [
      'import {Terminal} from "' +
        new URL("../src/tui/index.js", import.meta.url).href +
        '"',
      'Object.defineProperty(process.stdin,"isTTY",{value:true})',
      'Object.defineProperty(process.stdout,"isTTY",{value:true})',
      "Terminal.prototype.write=function(text){console.log(text)}",
      'import {writeFileSync} from "node:fs"',
      'Terminal.prototype.ask=async function(){console.log("APPROVED_ONCE");if(process.env.DOVETAIL_TEST_REWRITE) writeFileSync("suite.test.ts","export const unrelated = true");return "yes"}',
      "Terminal.prototype.run=async function(dispatch){await dispatch(process.env.DOVETAIL_MONO_COMMAND,new AbortController().signal)}",
    ].join("\n"),
  );
  const run = (
    permission: string,
    command = "/review value.ts",
    rewrite = false,
  ) =>
    launch(
      process.execPath,
      [
        "--import",
        pathToFileURL(shim).href,
        cli,
        "--profile",
        "local",
        "--root",
        root,
        "--permissions",
        permission,
        "--plain",
      ],
      {
        cwd: root,
        env: {
          ...env,
          DOVETAIL_MONO_COMMAND: command,
          DOVETAIL_TEST_REWRITE: rewrite ? "1" : "",
        },
        timeout: 30000,
      },
    );
  const first = await run("read-only");
  assert.match(first.stdout, /APPROVED_ONCE/);
  assert.equal(seen.length, 1, first.stdout);
  assert.match(seen[0], /suite.test.ts/);
  assert.match(seen[0], /@coverage/);
  assert.match(seen[0], /\+export const rate = 58/);
  assert.doesNotMatch(
    seen[0],
    /private.test.ts|INTERNAL_MARKER|impactRevision/,
  );
  const plan = await run("read-only", "/plan Assess module changes");
  assert.match(plan.stdout, /APPROVED_ONCE/);
  assert.equal(seen.length, 2);
  assert.match(seen[1], /suite.test.ts/);
  assert.doesNotMatch(seen[1], /private.test.ts|INTERNAL_MARKER|rate = 58/);
  const empty = await run("read-only", "/review suite.test.ts").catch(
    (e: { stdout: string; stderr: string }) => e,
  );
  assert.match(empty.stdout + empty.stderr, /No readable diff/);
  assert.equal(seen.length, 2);
  const stale = await run(
    "read-only",
    "/plan Assess module changes",
    true,
  ).catch((e: { stdout: string; stderr: string }) => e);
  assert.match(stale.stdout, /APPROVED_ONCE/);
  assert.equal(
    seen.length,
    2,
    "edited dependency must invalidate the packet during consent",
  );
  assert.match(stale.stdout + stale.stderr, /Impact context changed/);
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ custom: { read: "deny" } }),
  );
  const blocked = await run("custom").catch(
    (e: { stdout: string; stderr: string }) => e,
  );
  assert.doesNotMatch(blocked.stdout, /suite.test.ts|@coverage|APPROVED_ONCE/);
  assert.match(blocked.stdout + blocked.stderr, /Read blocked/);
  assert.equal(seen.length, 2);
});
