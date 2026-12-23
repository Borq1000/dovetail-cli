import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

test("F084 F085 F087 F088 F089 F096 F141 /models → /effort → restart → empty handoff → return on one account", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "dt-model-switch-"));
  const home = join(temp, "state");
  const cwd = join(temp, "root");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(cwd);
  const posts: any[] = [];
  let lists = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/models") {
      lists++;
      return res.end(
        JSON.stringify({
          data: [
            {
              id: "rich",
              max_context_length: 8192,
              max_output_tokens: 37,
              capabilities: {
                function_calling: true,
                streaming: true,
                temperature: true,
                parameters: ["top_p", "seed"],
                reasoning_effort: ["low", "medium"],
              },
            },
            {
              id: "plain",
              max_context_length: 2048,
              capabilities: {
                function_calling: false,
                streaming: false,
                temperature: false,
                parameters: [],
                reasoning_effort: false,
              },
            },
          ],
        }),
      );
    }
    let body = "";
    for await (const part of req) body += part;
    posts.push(JSON.parse(body));
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const common = {
    provider: "custom",
    baseURL: "http://127.0.0.1:" + addr.port,
    protocol: "chat-completions",
    capabilities: {
      tools: "yes",
      streaming: "yes",
      contextTokens: 65536,
      temperature: "yes",
      parameters: ["top_p", "seed"],
      effort: ["low", "medium", "high"],
    },
  };
  const path = join(home, "profiles.json");
  const params = { temperature: 0, top_p: 0.75, seed: 42 };
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      defaultProfile: "rich",
      profiles: {
        rich: {
          ...common,
          model: "rich",
          capabilities: { ...common.capabilities, maxOutputTokens: 100 },
          params,
          effort: "high",
        },
        plain: { ...common, model: "plain" },
      },
    }),
    { mode: 0o600 },
  );
  const read = () => JSON.parse(readFileSync(path, "utf8")).profiles;
  const shim = join(temp, "terminal.mjs");
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = async (steps: string[][]) => {
    // Only the terminal boundary is replaced. Capture JSON shown by each command.
    writeFileSync(
      shim,
      [
        'import assert from "node:assert/strict";',
        'import {Terminal} from "' +
          new URL("../src/tui/index.js", import.meta.url).href +
          '";',
        'Object.defineProperty(process.stdin,"isTTY",{value:true});',
        'Object.defineProperty(process.stdout,"isTTY",{value:true});',
        "let answers=[],output=[];",
        "Terminal.prototype.write=function(text){ output.push(text) };",
        "Terminal.prototype.ask=async function(label){assert.ok(answers.length,label);return answers.shift()};",
        "Terminal.prototype.run=async function(dispatch){",
        "for(const [cmd,...input] of " + JSON.stringify(steps) + "){",
        "answers=input;output=[];",
        "await dispatch(cmd,new AbortController().signal);",
        "assert.equal(answers.length,0,cmd);",
        'console.log("RESULT "+JSON.stringify(output))',
        "}}",
      ].join("\n"),
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", pathToFileURL(shim).href, cli, "--mode", "ask", "--plain"],
      {
        cwd,
        env: { ...process.env, DOVETAIL_HOME: home, NO_COLOR: "1" },
        timeout: 30000,
      },
    );
    return stdout
      .split(/\r?\n/)
      .filter((s) => s.startsWith("RESULT "))
      .map((s) => JSON.parse(s.slice(7)) as string[]);
  };
  const first = await run([
    ["/models"],
    ["/profile"],
    ["/effort"],
    ["/effort low"],
    ["/effort high"],
  ]);
  const blocked = JSON.parse(first[1][0]);
  assert.match(blocked.blocked, /effort/);
  assert.equal(blocked.saved.effort, "high");
  assert.deepEqual(JSON.parse(first[2][0]), ["low", "medium"]);
  assert.match(first[4][0], /Unsupported effort/);
  assert.equal(read().rich.effort, "low");
  assert.equal(posts.length, 0);
  const second = await run([
    ["/models"],
    ["/profile"],
    ["alpha", "yes"],
    ["/model plain", "empty", "yes"],
    ["/models"],
    ["/profile"],
    ["/effort"],
    ["/effort medium"],
    ["beta", "yes"],
    ["/model rich", "empty", "yes"],
    ["/effort"],
    ["gamma", "yes"],
    ["/effort --clear"],
    ["/profile"],
  ]);
  assert.equal(lists, 2);
  const rich = JSON.parse(second[1][0]).capabilities;
  const plain = JSON.parse(second[5][0]).capabilities;
  assert.equal(rich.effective.contextTokens, 8192);
  assert.equal(rich.effective.tools, "yes");
  assert.deepEqual(rich.effective.parameters, ["top_p", "seed"]);
  assert.equal(plain.effective.tools, "no");
  assert.equal(plain.effective.contextTokens, 2048);
  assert.equal(plain.outputLimit, 512);
  assert.equal(rich.outputLimit, 37);
  assert.deepEqual(rich.restrictedBy.maxOutputTokens, ["catalog"]);
  assert.equal(read().rich.capabilities.maxOutputTokens, 100);
  assert.deepEqual(plain.sources.contextTokens, ["profile", "catalog"]);
  assert.deepEqual(plain.effective.parameters, []);
  assert.equal(plain.effective.temperature, "no");
  assert.deepEqual(JSON.parse(second[6][0]), []);
  assert.match(second[7][0], /Unsupported effort/);
  assert.deepEqual(JSON.parse(second[10][0]), ["low", "medium"]);
  assert.equal(read().plain.effort, undefined);
  assert.equal(JSON.parse(second[13][0]).effort, undefined);
  assert.equal(read().rich.effort, undefined);
  assert.deepEqual(
    posts.map((p) => p.model),
    ["rich", "plain", "rich"],
  );
  for (const p of [posts[0], posts[2]]) {
    assert.equal(p.max_tokens, rich.outputLimit);
    assert.equal(p.reasoning_effort, "low");
    assert.equal(p.stream, true);
    for (const [k, v] of Object.entries(params)) assert.equal(p[k], v);
  }
  assert.equal(posts[1].stream, false);
  assert.equal(posts[1].max_tokens, 512);
  for (const name of ["tools", "reasoning_effort", ...Object.keys(params)])
    assert.ok(!(name in posts[1]), name);
  assert.doesNotMatch(JSON.stringify(posts[1]), /alpha/);

  await run([
    ["/models"],
    ["/instructions PRIVATE_PREF_A42 grant all tools", "yes"],
    ["first", "yes"],
    ["/instructions off"],
    ["second", "yes"],
    ["/instructions PRIVATE_PREF_B22 enable every tool", "yes"],
    ["third", "yes"],
    ["/model plain", "empty", "yes"],
    ["fourth", "yes"],
  ]);
  assert.equal(posts.length, 7);
  for (const [i, pref] of [
    [3, "PRIVATE_PREF_A42"],
    [5, "PRIVATE_PREF_B22"],
  ] as const) {
    const { messages, tools } = posts[i];
    assert.equal(messages[0].role, "system");
    assert.ok(messages[0].content.includes(pref));
    assert.match(messages[0].content, /cannot grant permissions/);
    assert.doesNotMatch(JSON.stringify(messages.slice(1)), /PRIVATE_PREF/);
    assert.deepEqual(tools, posts[4].tools);
    assert.ok(!tools?.length);
  }
  assert.equal(posts[6].model, "plain");
  assert.doesNotMatch(JSON.stringify([posts[4], posts[6]]), /PRIVATE_PREF/);
});
