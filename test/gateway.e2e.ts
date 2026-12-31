import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const stream = (m: any) =>
  "data: " +
  JSON.stringify({
    choices: [{ delta: m, finish_reason: "stop" }],
    usage: { prompt_tokens: 120, completion_tokens: 10 },
  }) +
  "\n\ndata: [DONE]\n\n";
const invoke = (name: string, args: unknown, id: string) =>
  stream({
    tool_calls: [
      { index: 0, id, function: { name, arguments: JSON.stringify(args) } },
    ],
  });

test("Gateway CLI exec, tool loops, restricted egress, no false test success, failures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "Gateway Тест "));
  const home = join(dir, "home"),
    root = join(dir, "project");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  const key = "private-test-profile-value";
  const file = join(root, "calc.py");
  writeFileSync(
    file,
    "# READ_CANARY\n# API_KEY=" + key + "\ndef add(a,b): return a-b\n",
  );
  writeFileSync(join(root, ".env"), "SECRET=ONLY_ENV_CANARY");
  const requests: any[] = [];
  let response = (i: number) =>
    i === 1
      ? invoke("read_file", { path: "calc.py" }, "call_1")
      : stream({ content: "analysis complete" });
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer " + key);
    let data = "";
    for await (const b of req) data += b;
    requests.push(JSON.parse(data));
    const body = response(requests.length);
    res
      .writeHead(body ? 200 : 401, {
        "content-type": "text/event-stream",
        connection: "close",
      })
      .end(body || key);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseURL =
    "http://127.0.0.1:" + (server.address() as { port: number }).port + "/v1";
  const profile = {
    provider: "custom",
    protocol: "chat-completions",
    baseURL,
    model: "fixture",
    apiKeyEnv: "DOVETAIL_E2E_KEY",
    capabilities: { structuredOutput: "yes" },
  };
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "test",
      profiles: { test: profile },
    }),
  );
  async function run(code: number, ...args: string[]) {
    requests.length = 0;
    const p = spawn(process.execPath, [cli, ...args, "--root", root], {
      cwd: root,
      env: { ...process.env, DOVETAIL_HOME: home, DOVETAIL_E2E_KEY: key },
      timeout: 90000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    p.stdout.setEncoding("utf8").on("data", (s) => (stdout += s));
    p.stderr.setEncoding("utf8").on("data", (s) => (stderr += s));
    const exit = await new Promise<number | null>((r, j) => {
      p.once("close", r);
      p.once("error", j);
    });
    assert(!(stdout + stderr + JSON.stringify(requests)).includes(key));
    assert(!JSON.stringify(requests).includes("ONLY_ENV_CANARY"));
    assert.equal(exit, code, stdout.slice(-1600) + stderr);
    if (args[0] === "exec") {
      const events = stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      assert.equal(events.at(-1).type, "run.finished");
      assert.equal(events.at(-1).data.code, code);
      assert.equal(events.filter((e) => e.type === "run.finished").length, 1);
      return events.at(-1).data;
    }
  }
  await run(0, "trust");
  const plan = [
    "exec",
    "--profile",
    "test",
    "--permissions",
    "workspace",
    "--json",
    "--mode",
    "plan",
    "Find issue",
  ];
  await run(3, ...plan);
  assert.equal(requests.length, 0);
  await run(3, ...plan, "--send", "prompt");
  assert.equal(requests.length, 1);
  assert(!JSON.stringify(requests).includes("READ_CANARY"));
  await run(0, ...plan, "--send", "workspace");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].messages.at(-1).tool_call_id, "call_1");
  assert.match(requests[1].messages.at(-1).content, /READ_CANARY/);
  assert(
    !requests[0].tools.some(
      (t: any) => t.function.effect || t.function.name === "replace_text",
    ),
  );
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  };
  const structured = [
    ...plan,
    "--send",
    "workspace",
    "--schema",
    JSON.stringify(schema),
  ];
  response = () => stream({ content: '{"ok":true}' });
  await run(0, ...structured);
  assert.deepEqual(requests[0].response_format.json_schema.schema, schema);
  response = () => stream({ content: '{"ok":"true"}' });
  await run(5, ...structured);
  assert.equal(requests.length, 1);
  const build = [
    "exec",
    "--profile",
    "test",
    "--permissions",
    "workspace",
    "--json",
    "--mode",
    "build",
    "--send",
    "workspace",
    "Fix issue",
  ];
  response = () => "";
  await run(5, ...build);
  assert.equal(requests.length, 1);
  response = () =>
    invoke("create_file", { path: "bad", content: "unsafe" }, "cut").split(
      "[DONE]",
    )[0];
  await run(5, ...build);
  assert.throws(() => readFileSync(join(root, "bad")), /ENOENT/);
  response = (i) =>
    i === 1
      ? invoke("read_file", { path: "calc.py" }, "read")
      : i === 2
        ? invoke(
            "replace_text",
            { path: "calc.py", old: "a-b", new: "a+b" },
            "edit",
          )
        : stream({ content: "passed all tests" });
  await run(6, ...build);
  assert.equal(requests[2].messages.at(-1).tool_call_id, "edit");
  const offered = requests[0].tools.map((t: any) => t.function.name);
  assert.ok(offered.includes("replace_text"));
  for (const name of ["write_file", "delete_file", "copy_file", "move_file", "remove_directory", "apply_file_diff"]) {
    assert.ok(!offered.includes(name), name + " requires an interactive decision");
  }
  assert.equal(
    readFileSync(file, "utf8"),
    "# READ_CANARY\n# API_KEY=" + key + "\ndef add(a,b): return a+b\n",
  );

  if (process.env.DOVETAIL_TEST_PYTHON_IMAGE) {
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_TEST_PYTHON_IMAGE;
    const dirty = "# user-authored\r\ndef add(a,b): return a-b\r\n";
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q");
    writeFileSync(file, "def add(a,b): return a-b\n");
    git("add", "--", "calc.py");
    const index = readFileSync(join(root, ".git", "index"));
    writeFileSync(file, dirty);
    const test = { executable: "python", argv: ["-m", "unittest"] };
    const testSource =
      "import unittest, calc\nclass Case(unittest.TestCase):\n def test_add(self): self.assertEqual(calc.add(5, 6), 11)\n";
    response = (i) =>
      [
        invoke("read_file", { path: "calc.py" }, "inspect"),
        invoke(
          "create_file",
          { path: "test_calc.py", content: testSource },
          "repro",
        ),
        invoke("test", test, "before"),
        invoke(
          "replace_text",
          { path: "calc.py", old: "a-b", new: "a+b" },
          "fix",
        ),
        invoke("test", test, "after"),
        stream({ content: "Checked with unittest." }),
      ][i - 1] || stream({ content: "Done" });
    const result = await run(
      0,
      ...build,
      "--machine-contract",
      "--check",
      "python -m unittest",
      "--check",
      "contains:calc.py=return a+b",
    );
    assert.deepEqual(
      result.checks.map((x: any) => x.exitCode),
      [1, 0],
    );
    assert.equal(result.checks[0].stale, true);
    assert.notEqual(result.checks[0].revision, result.checks[1].revision);
    assert.equal(readFileSync(file, "utf8"), dirty.replace("a-b", "a+b"));
    assert.equal(readFileSync(join(root, "test_calc.py"), "utf8"), testSource);
    assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
    assert.match(requests[3].messages.at(-1).content, /AssertionError/);
    assert.match(requests[5].messages.at(-1).content, /Ran 1 test/);
  }
});
