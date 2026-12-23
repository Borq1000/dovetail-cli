import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, dirname, delimiter } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { Store } from "../src/store/index.js";
import { revision } from "../src/evidence.js";

test("A09 ephemeral delegate and compare mask all configured profile values before generation", (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "worker mask ")));
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(tmp, "repo"),
    home = join(tmp, "home");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  // This variable deliberately misses the generic secret-name patterns.
  const marker = "synthetic-mask-sample-987654";
  const env: NodeJS.ProcessEnv = {
    DOVETAIL_HOME: home,
    DOVETAIL_SAMPLE: marker,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "PATHEXT",
    "ComSpec",
  ])
    if (process.env[key]) env[key] = process.env[key];
  execFileSync("git", ["init", "--template=", "-q"], { cwd: root, env });
  writeFileSync(join(root, "sample.txt"), "public-marker " + marker);
  const profile = {
    provider: "custom",
    protocol: "mask-fixture",
    model: "fixture",
    baseURL: "http://127.0.0.1:1",
  };
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "first",
      profiles: {
        first: profile,
        second: { ...profile, model: "second" },
        unused: { ...profile, apiKeyEnv: "DOVETAIL_SAMPLE" },
      },
    }),
  );
  writeFileSync(join(home, "settings.json"), JSON.stringify({ lang: "en" }));
  const shim = join(tmp, "adapter.mjs");
  writeFileSync(
    shim,
    `
    import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}"
    import { registerAdapter } from "${new URL("../src/providers/index.js", import.meta.url).href}"
    import { Config } from "${new URL("../src/config.js", import.meta.url).href}"
    import assert from "node:assert/strict"
    Object.defineProperty(process.stdin,"isTTY",{value:true})
    Object.defineProperty(process.stdout,"isTTY",{value:true})
    let masked = 0, workers = 0
    const trust = Config.prototype.trust
    Config.prototype.trust = function(on) {
      if (on && this.root !== process.cwd()) {
        assert.equal(this.settings.lang, "en")
        assert.equal(this.trusted, false)
        workers++
      }
      return trust.call(this, on)
    }
    registerAdapter("mask-fixture", () => ({
      estimate(){return {input:100,output:50}},
      async *generate(request) {
        const reply = request.messages.find(m => m.role === "tool")
        if (!reply) {
          yield {type:"tool.complete",call:{id:"read",name:"read_file",arguments:{path:"sample.txt"}}}
        } else {
          assert.ok(!JSON.stringify(request).includes(process.env.DOVETAIL_SAMPLE))
          assert.ok(reply.content.includes("public-marker [secret]"))
          masked++
          yield {type:"text.delta",text:"checked"}
        }
        yield {type:"usage", usage:{input:100,output:50}}
        yield {type:"completed"}
      }
    }))
    Terminal.prototype.run = async function(dispatch) {
      for (const [command, ...answers] of [
        ["/trust on","yes"], ["/delegate review inspect","yes"],
        ["/build"], ["/permissions workspace"], ["/compare first,second inspect","yes",""]
      ]) {
        this.ask = async () => {assert.ok(answers.length);return answers.shift()}
        await dispatch(command,new AbortController().signal)
        assert.equal(answers.length,0,command)
      }
      assert.equal(workers,3)
      assert.equal(masked,3)
    }
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(shim).href,
      cli,
      "--plain",
      "--ephemeral",
      "--max-steps",
      "2",
    ],
    { cwd: root, env, encoding: "utf8", timeout: 60000, windowsHide: true },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(!result.stdout.includes(marker));
});

// Only the model and keyboard are controlled. Worktrees, policy, verification,
// child processes, accounting and transport all run through the production CLI.
test("A22/A18 CLI /compare writes two conflicting patches, verifies selection and delegates read-only review under a shared ledger", async (t) => {
  const tmp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dovetail authors ")),
  );
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(tmp, "проект"),
    home = join(tmp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    DOVETAIL_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    PATH: dirname(process.execPath) + delimiter + process.env.PATH,
  };
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "PATHEXT",
    "ComSpec",
  ])
    if (process.env[key]) env[key] = process.env[key];
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd: root,
      env,
      windowsHide: true,
    });
  git("init", "--template=", "-q");
  const file = join(root, "sum.cjs");
  const original = "module.exports = (a,b) => a - b;\n";
  const dirty = original + "// preserve local edits\n";
  writeFileSync(file, original);
  writeFileSync(
    join(root, "sum.test.cjs"),
    `
 const test=require("node:test")
 const assert=require("node:assert/strict")
 const sum=require("./sum.cjs")
 test("signed addition",()=>{assert.equal(sum(2,3),5);assert.equal(sum(-1,4),3)})
 `,
  );
  git("add", "--", ".");
  const index = git("ls-files", "--stage");
  writeFileSync(file, dirty);
  const check = () =>
    spawnSync(process.execPath, ["--test", "sum.test.cjs"], {
      cwd: root,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
  const initial = check();
  assert.equal(initial.status, 1);
  assert.match(initial.stdout, /signed addition/);
  const seen: string[] = [];
  const errors: string[] = [];
  let release!: () => void;
  const bothStarted = new Promise<void>((r) => {
    release = r;
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  t.after(() => clearTimeout(timeout));
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const profile = body.model as string;
      assert.equal(req.url, "/" + profile + "/chat/completions");
      const review = profile === "reviewer";
      const n = seen.filter((x) => x === profile).length;
      seen.push(profile);
      const tools = body.tools.map(
        (x: { function: { name: string } }) => x.function.name,
      );
      assert.ok(tools.includes("read_file"));
      if (review) {
        assert.ok(!tools.includes("replace_text") && !tools.includes("test"));
        assert.doesNotMatch(raw, /writer-private|a \* b/);
        assert.match(raw, /Inspect chosen patch/);
      } else {
        assert.ok(tools.includes("replace_text"));
        assert.match(raw, /writer-private/);
        if (n === 0) {
          if (seen.length === 1) timeout = setTimeout(release, 15000);
          if (seen.length === 2) release();
          await bothStarted;
          assert.ok(
            seen.some((x) => x !== profile),
            "Writers must overlap before first reply",
          );
        }
      }
      const call = (name: string, args: Record<string, unknown>) => ({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: profile + "_" + n,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      const last = body.messages.at(-1);
      let message;
      if (n === 0) message = call("read_file", { path: "sum.cjs" });
      else if (n === 1) {
        assert.equal(last.role, "tool");
        assert.match(last.content, /preserve local edits/);
        if (review) {
          assert.match(last.content, /a \+ b/);
          assert.doesNotMatch(last.content, /a - b|a \* b/);
          message = {
            role: "assistant",
            content: "INDEPENDENT_REVIEW_OK sk-canaryFixture123456789",
          };
        } else {
          assert.match(last.content, /a - b/);
          message = call("replace_text", {
            path: "sum.cjs",
            old: "a - b",
            new: profile === "first" ? "a * b" : "a + b",
          });
        }
      } else {
        assert.equal(n, 2);
        assert.equal(last.role, "tool");
        // Host execution must be denied in autonomous workers without a sandbox.
        message = call("test", {
          executable: "node",
          argv: ["--test", "sum.test.cjs"],
        });
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message,
              finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
      );
    } catch (e) {
      errors.push(String(e));
      res.writeHead(400);
      res.end("Invalid fixture request");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const profiles = Object.fromEntries(
    ["first", "second", "reviewer"].map((id) => [
      id,
      {
        provider: "custom",
        protocol: "chat-completions",
        model: id,
        baseURL: "http://127.0.0.1:" + addr.port + "/" + id,
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 4096,
        },
        tariff: {
          currency: "EUR",
          input: id === "reviewer" ? 0 : 2,
          output: 8,
        },
      },
    ]),
  );
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({ version: 1, defaultProfile: "first", profiles }),
  );
  const steps = [
    ["/trust on", "yes"],
    ["/build"],
    ["/permissions workspace"],
    ["/budget 2 EUR"],
    [
      "/compare first,second writer-private fix arithmetic",
      "yes",
      "2",
      "yes",
      "node --test sum.test.cjs",
      "yes",
    ],
    ["/route review reviewer"],
    ["/delegate review Inspect chosen patch", "yes"],
    ["/usage"],
    // The reviewer needs a 32768 micro-EUR reservation. A fresh or reviewer-only
    // ledger could afford it under 33000. The shared ledger has already spent 1840.
    ["/budget 0.033 EUR"],
    ["/delegate review No funds left", "yes"],
  ];
  const shim = join(tmp, "keyboard.mjs");
  writeFileSync(
    shim,
    `
 import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}"
 import assert from "node:assert/strict"
 Object.defineProperty(process.stdin,"isTTY",{value:true})
 Object.defineProperty(process.stdout,"isTTY",{value:true})
 let answers=[]
 Terminal.prototype.write=function(text){console.log(text)}
 Terminal.prototype.ask=async function(label){
   assert.ok(answers.length,"Unexpected prompt: "+label)
   return answers.shift()
 }
 Terminal.prototype.run=async function(dispatch){
   for(const [command,...input] of ${JSON.stringify(steps)}){
     answers=input
     await dispatch(command,new AbortController().signal)
     assert.equal(answers.length,0,"Unused answers for "+command)
   }
 }
 `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", pathToFileURL(shim).href, cli, "--plain", "--root", root],
    { cwd: root, env, timeout: 60000 },
  ).catch((e) => {
    throw Error(JSON.stringify(errors) + "\n" + e.stdout + "\n" + e.stderr);
  });
  assert.deepEqual(errors, [], stdout);
  assert.match(stdout, /Conflict: sum\.cjs/);
  assert.match(stdout, /a \* b/);
  assert.match(stdout, /a \+ b/);
  assert.match(stdout, /INDEPENDENT_REVIEW_OK/);
  assert.match(stdout, /"exitCode":4/);
  assert.equal(readFileSync(file, "utf8"), dirty.replace("a - b", "a + b"));
  assert.deepEqual(git("ls-files", "--stage"), index);
  assert.equal(check().status, 0);
  const db = new Store(root, home);
  try {
    const { id } = db.resume();
    const events = db.events(id);
    const workers = events.filter((e) => e.type === "worker.result");
    assert.equal(workers.length, 3);
    assert.match(workers[0].data.preview, /Conflict: sum\.cjs/);
    assert.match(workers[1].data.preview, /INDEPENDENT_REVIEW_OK \[redacted\]/);
    assert.match(workers[2].data.preview, /"exitCode":4/);
    assert.doesNotMatch(stdout + JSON.stringify(events), /canaryFixture/);
    const checks = events.filter(
      (e) => e.type === "tool.result" && e.data.name === "test",
    );
    assert.equal(checks.length, 1, stdout);
    const verified = checks[0].data.check;
    assert.equal(verified.command, "node --test sum.test.cjs");
    assert.equal(verified.exitCode, 0);
    assert.match(verified.summary, /signed addition/);
    assert.equal(verified.revision, revision(root));
    const usage = db.usage(id);
    assert.equal(usage.calls, 8);
    assert.equal(usage.input, 800);
    assert.equal(usage.output, 80);
    assert.equal(usage.pending, 0);
    assert.equal(usage.byCurrency.EUR.spentMicros, 1840);
    assert.equal(seen.length, 8);
    const ledger = db.charges(id);
    assert.deepEqual(
      ledger.map((c) => (c as Record<string, unknown>).profile).sort(),
      [...seen].sort(),
    );
    assert.equal(new Set(ledger.map((c) => c.meta.stepId)).size, 8);
    assert.deepEqual(db.unknown(id), []);
  } finally {
    db.close();
  }
});
