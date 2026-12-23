import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { bindCredential } from "../src/providers/binding.js";
import { presets } from "../src/providers/index.js";

const ref = "DOVETAIL_BINDING_TEST_KEY";
const value = "private-binding-test-canary";
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dovetail-binding-"));
  const home = join(dir, "home"),
    root = join(dir, "project");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  const old = process.env[ref];
  process.env[ref] = value;
  t.after(() => {
    if (old === undefined) delete process.env[ref];
    else process.env[ref] = old;
    rmSync(dir, { recursive: true, force: true });
  });
  return { home, root };
}
test("A08 canonical per-variable pin across models, rotated key, case aliases and destination paths", (t) => {
  const { home } = setup(t);
  const p = { ...presets.openai, apiKeyEnv: ref };
  bindCredential(home, p);
  process.env[ref] = "rotated-key-canary";
  bindCredential(home, {
    ...p,
    baseURL: "https://API.OPENAI.COM:443/v1/",
    model: "other",
  });
  for (const baseURL of [
    "https://other.invalid/v1",
    "https://api.openai.com/v2",
    "https://api.openai.com:123/v1",
  ]) {
    assert.throws(
      () =>
        bindCredential(home, {
          ...p,
          baseURL,
          apiKeyEnv: process.platform === "win32" ? ref.toLowerCase() : ref,
        }),
      { code: 3 },
    );
  }
  const dir = join(home, "credentials"),
    names = readdirSync(dir);
  assert.equal(names.length, 1);
  const path = join(dir, names[0]);
  const data = readFileSync(path, "utf8");
  assert(!data.includes(value) && !data.includes("rotated-key-canary"));
  writeFileSync(path, "invalid");
  assert.throws(() => bindCredential(home, p), { code: 3 });
  assert.equal(readFileSync(path, "utf8"), "invalid");
});
test("A08 anonymous and missing credentials create no pin, junction is rejected", (t) => {
  const { home, root } = setup(t);
  bindCredential(home, presets.custom);
  delete process.env[ref];
  const p = { ...presets.openai, apiKeyEnv: ref };
  assert.throws(() => bindCredential(home, p), { code: 2 });
  assert.deepEqual(readdirSync(home), []);
  symlinkSync(
    root,
    join(home, "credentials"),
    process.platform === "win32" ? "junction" : "dir",
  );
  process.env[ref] = value;
  assert.throws(() => bindCredential(home, p), { code: 3 });
  assert.deepEqual(readdirSync(root), []);
});
test("A08 competing first connections cannot replace a pin", async (t) => {
  const { home } = setup(t);
  const script = new URL("../src/providers/binding.js", import.meta.url);
  const contenders = await Promise.all(
    ["a", "b"].map(async (id) => {
      const profile = {
        ...presets.custom,
        apiKeyEnv: ref,
        baseURL: "https://" + id + ".invalid/v1",
      };
      const code =
        "import {bindCredential} from " +
        JSON.stringify(script.href) +
        "; try{bindCredential(" +
        JSON.stringify(home) +
        "," +
        JSON.stringify(profile) +
        ")}catch(e){process.exitCode=e.code===3?3:1}";
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", code],
        { timeout: 30000, stdio: "ignore" },
      );
      return await new Promise((resolve, reject) => {
        child.once("close", resolve);
        child.once("error", reject);
      });
    }),
  );
  assert.deepEqual(contenders.sort(), [0, 3]);
  assert.equal(readdirSync(join(home, "credentials")).length, 1);
});

test("A08 CLI first catalogue pins baseURL, no exec or catalogue request after profile redirection", async (t) => {
  const { home, root } = setup(t);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    assert.equal(req.headers.authorization, "Bearer " + value);
    res.end(JSON.stringify({ data: [{ id: "m" }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const profile = (path: string) =>
    writeFileSync(
      join(home, "profiles.json"),
      JSON.stringify({
        version: 1,
        defaultProfile: "m",
        profiles: {
          m: { ...presets.custom, apiKeyEnv: ref, baseURL: url + path },
        },
      }),
    );
  async function run(expected: number, ...args: string[]) {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const child = spawn(process.execPath, [cli, ...args, "--root", root], {
      cwd: root,
      env: { ...process.env, DOVETAIL_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
    });
    let output = "";
    for (const s of [child.stdout, child.stderr])
      s.setEncoding("utf8").on("data", (data) => (output += data));
    const code = await new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    assert(!output.includes(value));
    assert.equal(code, expected, output);
    if (expected === 3) assert.match(output, /destination changed/);
  }
  profile("/first");
  await run(0, "trust");
  await run(0, "models", "--provider", "m");
  profile("/other");
  await run(
    3,
    "exec",
    "--mode",
    "ask",
    "--permissions",
    "read-only",
    "--send",
    "prompt",
    "--json",
    "Hello",
  );
  await run(3, "models", "--provider", "m");
  await run(3, "models", "--provider", "m", "--ephemeral");
  assert.deepEqual(requests, ["/first/models"]);
});

test("settings schema rejects unknown rules, invalid decisions and non-text key bindings", async (t) => {
  const { Config } = await import("../src/config.js");
  const home = mkdtempSync(join(tmpdir(), "settings-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const settings = join(home, "settings.json");
  const valid = {
    lang: "en",
    bindings: { up: "down" },
    custom: { read: "allow", process: "ask", write: "deny" },
  };
  writeFileSync(settings, JSON.stringify(valid));
  assert.deepEqual(new Config(home, home).settings, valid);
  for (const bad of [
    null,
    { custom: { reed: "allow" } },
    { custom: { process: true } },
    { bindings: { enter: 1 } },
    { lang: "?" },
    { trust: true },
  ]) {
    writeFileSync(settings, JSON.stringify(bad));
    assert.throws(() => new Config(home, home), /Invalid settings/);
  }
});
