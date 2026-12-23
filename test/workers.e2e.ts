import { test, type TestContext } from "node:test";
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
    const bind = Config.prototype.bindChild
    Config.prototype.bindChild = function(child) {
      assert.notEqual(child.root, process.cwd())
      assert.equal(child.settings.lang, "en")
      assert.equal(child.trusted, false)
      bind.call(this, child)
      assert.equal(child.trusted, true)
      workers++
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
for (const isolated of [false, true])
  test(
    isolated
      ? "A22/A18 isolated CLI /compare verifies selected candidate and delegates independent review"
      : "F046 G09 A22/A18 blocked host tests leave only drafts before independent review",
    {
      skip:
        isolated && !process.env.DOVETAIL_WORKER_TEST_IMAGE
          ? "Set DOVETAIL_WORKER_TEST_IMAGE to a trusted local Linux Node image"
          : false,
    },
    (t) => runComparison(t, isolated),
  );
test(
  "F057 /compare replays identical test and build commands under separate worker and checkout rules (A22)",
  { skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE },
  (t) => runComparison(t, true, true),
);
test(
  "F043 ask mode keeps both writers, replay and checkout under individual operator approvals",
  { skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE },
  (t) => runComparison(t, true, true, true),
);
test(
  "F013 Enter after incompatible selection cancels both authors before integration",
  { skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE },
  (t) => runComparison(t, true, true, true, "cancel"),
);
for(const permission of ["auto","accept-edits"] as const)
  test((permission==="auto"?"F045":"F044")+" two authors, integration and root replay under "+permission,
    {skip:!process.env.DOVETAIL_WORKER_TEST_IMAGE},
    t=>runComparison(t,true,true,true,"apply",permission));
async function runComparison(
  t: TestContext,
  isolated: boolean,
  promptTests = false,
  ask = false,
  choice: "apply" | "cancel" = "apply",
  permission = ask ? "ask" : "workspace",
) {
  // The chosen author runs the same suite through two registered tools.
  // Both need approval in a private tree. Only test needs it in the checkout.
  const mixed = promptTests && !ask;
  const suite = { executable: "node", argv: ["--test", "sum.test.cjs"] };
  const classes = mixed ? ["test", "build"] : ["test"];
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
  if (isolated) {
    env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_WORKER_TEST_IMAGE;
    for (const key of [
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "ProgramFiles",
      "HOME",
    ])
      if (process.env[key]) env[key] = process.env[key];
  }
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
  // In the approval scenario either author could win. Keep the failed draft
  // in the other scenarios to exercise the separate refusal path.
  const other = promptTests ? "b + a" : "a * b";
  writeFileSync(file, original);
  writeFileSync(
    join(root, "sum.test.cjs"),
    `
 const test=require("node:test")
 const assert=require("node:assert/strict")
 const sum=require("./sum.cjs")
 const run=require("node:crypto").randomUUID()
 test("signed addition run "+run+" "+sum.toString(),()=>{assert.equal(sum(2,3),5);assert.equal(sum(-1,4),3)})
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
        assert.ok(!raw.includes("writer-private") && !raw.includes(other));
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
          assert.match(last.content, isolated ? /a \+ b/ : /a - b/);
          assert.doesNotMatch(
            last.content,
            isolated ? /a - b|a \* b/ : /a \+ b|a \* b/,
          );
          message = {
            role: "assistant",
            content: "INDEPENDENT_REVIEW_OK sk-canaryFixture123456789",
          };
        } else {
          assert.match(last.content, /a - b/);
          message = call("replace_text", {
            path: "sum.cjs",
            old: "a - b",
            new: profile === "first" ? other : "a + b",
          });
        }
      } else if (isolated && n >= 3) {
        if (n === 3 || (mixed && profile === "second" && n === 4)) {
          assert.equal(last.role, "tool");
          assert.match(last.content, /signed addition/);
        } else {
          assert.equal(profile, "first");
          assert.equal(n, 4);
          assert.match(last.content, /Missing|failed/i);
        }
        message = mixed && profile === "second" && n === 3
          ? call("build", suite)
          : { role: "assistant", content: "Writer summary" };
      } else {
        assert.equal(n, 2);
        assert.equal(last.role, "tool");
        // Host execution must be denied in autonomous workers without a sandbox.
        message = call("test", suite);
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
  server.keepAliveTimeout=120000;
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
  if (mixed)
    writeFileSync(join(home, "settings.json"), JSON.stringify({
      processRules: [
        { tool: "test", ...suite, decision: "ask" },
        { tool: "build", ...suite, decision: "allow", worker: "ask" },
      ],
    }));
  const steps = [
    ["/trust on", "yes"],
    ["/build"],
    ["/permissions " + permission],
    ["/budget 2 EUR"],
    [
      "/compare first,second writer-private fix arithmetic",
      "yes",
      ...(ask && permission !== "accept-edits" ? ["yes", "yes"] : []),
      ...(promptTests ? ["yes", "yes"] : []),
      ...(mixed ? ["yes"] : []),
      ...(promptTests ? ["1,2"] : []),
      ...(choice === "cancel" ? [""] : [
        "2",
        ...(promptTests ? ["yes"] : []),
        ...(mixed ? ["yes"] : []),
        ...(isolated ? ["yes"] : []),
        ...(promptTests ? ["yes"] : []),
      ]),
    ],
  ];
  if (choice === "apply") steps.push(
    ["/route review reviewer"],
    ["/delegate review Inspect chosen patch", "yes"],
    ["/usage"],
    // The reviewer needs a 32768 micro-EUR reservation. A fresh or reviewer-only
    // ledger could afford it under 33000. Shared spending is at least 1840.
    ["/budget 0.033 EUR"],
    ["/delegate review No funds left", "yes"],
  );
  const shim = join(tmp, "keyboard.mjs");
  writeFileSync(
    shim,
    `
 import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}"
 import assert from "node:assert/strict"
 Object.defineProperty(process.stdin,"isTTY",{value:true})
 Object.defineProperty(process.stdout,"isTTY",{value:true})
 let answers=[], displayed=""
 Terminal.prototype.write=function(text){displayed+=text;console.log(text)}
 Terminal.prototype.ask=async function(label){
   assert.ok(answers.length,"Unexpected prompt: "+label)
   if(answers[0]==="2"){
     const preview=displayed.slice(displayed.lastIndexOf("Conflict: sum.cjs"))
     const split=preview.indexOf("[2] ")
     assert.ok(preview.startsWith("Conflict: sum.cjs") && split>0, preview)
     const added="+module.exports = (a,b) => "
     assert.ok(preview.slice(0,split).includes(added+${JSON.stringify(other)}), preview)
     assert.ok(preview.slice(split).includes(added+"a + b"), preview)
   }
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
    { cwd: root, env, timeout: promptTests ? 180000 : 60000 },
  ).catch((e) => {
    throw Error(JSON.stringify(errors) + "\n" + e.stdout + "\n" + e.stderr);
  });
  assert.deepEqual(errors, [], stdout);
  assert.match(stdout, /Conflict: sum\.cjs/);
  assert.ok(stdout.includes(other));
  assert.match(stdout, /a \+ b/);
  if (choice === "cancel") {
    assert.equal(readFileSync(file, "utf8"), dirty);
    assert.deepEqual(git("ls-files", "--stage"), index);
    const db = new Store(root, home);
    try {
      const { id } = db.resume();
      const events = db.events(id);
      assert.equal(events.filter((e) => e.type === "worker.candidate").length, 2);
      assert.equal(events.find((e) => e.type === "worker.selection_rejected")?.data.reason, "conflict");
      assert.equal(events.find((e) => e.type === "worker.result")?.data.status, "not_applied");
      assert(!events.some((e) => ["worker.selected", "worker.verifying", "worker.applied"].includes(e.type)));
      assert.equal(db.usage(id).pending, 0);
    } finally {
      db.close();
    }
    return;
  }
  assert.match(stdout, /INDEPENDENT_REVIEW_OK/);
  assert.match(stdout, /"exitCode":4/);
  if (!isolated)
    assert.match(stdout, /Unavailable candidate: worker returned 3/);
  assert.equal(
    readFileSync(file, "utf8"),
    isolated ? dirty.replace("a - b", "a + b") : dirty,
  );
  assert.deepEqual(git("ls-files", "--stage"), index);
  assert.equal(check().status, isolated ? 0 : 1);
  const db = new Store(root, home);
  try {
    const { id } = db.resume();
    const events = db.events(id);
    if (ask) {
      const decisions = events.filter((e) => e.type === "runtime.approval" && e.data.approved);
      const editPrompts = permission !== "accept-edits";
      assert.equal(decisions.length, editPrompts ? 4 : 2);
      const receipts = events.filter(e=>e.type==="permission.worker" && e.data.permission===permission && e.data.approved);
      const writes = receipts.filter(e=>e.data.name==="replace_text");
      assert.equal(writes.length,2,JSON.stringify(receipts));
      assert(writes.every(e=>e.data.source===(editPrompts?"prompt":"policy")));
      if (permission==="auto"){
        assert(writes.every(e=>e.data.risk.level==="medium"));
        assert(receipts.some(e=>e.data.effect==="read" && e.data.risk.level==="low" && e.data.source==="policy"));
        assert.equal(receipts.filter(e=>e.data.effect==="process" && e.data.risk).length,2);
      }
      const authors = new Set(decisions.map(e => e.data.agent));
      assert.equal(authors.size, 2);
      for (const id of authors)
        assert.deepEqual(decisions.filter(e => e.data.agent === id).map(e => e.data.effect), editPrompts ? ["write", "process"] : ["process"]);
    }
    if (promptTests) {
      const prompts = events.filter((e) =>
        e.type === "runtime.approval" && e.data.effect === "process" && e.data.approved
      );
      assert.equal(new Set(prompts.map((entry) => entry.data.agent)).size, 2);
      assert.equal(prompts.length, mixed ? 3 : 2);
      assert.deepEqual(events.filter((e) => e.type === "permission.decision" &&
        e.data.effect === "process" && e.data.approved).map((e) => e.data.name),
        [...classes, "test"]);
    }
    const workers = events.filter((e) => e.type === "worker.result");
    assert.equal(workers.length, 3);
    assert.match(workers[0].data.preview, /Conflict: sum\.cjs/);
    assert.match(workers[1].data.preview, /INDEPENDENT_REVIEW_OK \[redacted\]/);
    assert.match(workers[2].data.preview, /"exitCode":4/);
    assert.doesNotMatch(stdout + JSON.stringify(events), /canaryFixture/);
    const checks = events.filter(
      (e) => e.type === "tool.result" && e.data.scope === "root",
    );
    if (isolated) {
      assert.equal(workers[0].data.status, "verified");
      const batch = workers[0].data.batch;
      const comparison = events.filter((e) => e.data.batch === batch);
      const selection = comparison.find((e) => e.type === "worker.selected");
      if (promptTests) {
        const conflict = comparison.find((e) => e.type === "worker.selection_rejected");
        assert(conflict && selection && conflict.seq < selection.seq);
        assert.equal(conflict.data.reason, "conflict");
        assert.deepEqual(conflict.data.paths, ["sum.cjs"]);
        assert.equal(comparison.filter((e) => e.type === "worker.selected").length, 1);
      }
      const approval = comparison.find((e) => e.type === "worker.approved");
      const applied = comparison.find((e) => e.type === "worker.applied");
      const merge = events.find(
        (e) => e.type === "operation.approved" && e.data.args.name === "merge",
      );
      const integrated = comparison.filter((e) => e.type === "worker.check");
      const integration = integrated[0];
      assert.deepEqual(integrated.map(e => e.data.name), classes);
      assert.deepEqual(checks.map(e => e.data.name), classes);
      assert.deepEqual(events.filter(e => e.type === "operation.approved" &&
        e.data.args.spec).map(e => [e.data.args.name, e.data.args.spec]),
        [...classes, ...classes].map(name => [name, suite]));
      const replay = events.filter(
        (e) => e.type === "operation.finished" && e.data.result?.check,
      );
      assert.equal(replay.length, classes.length * 2);
      assert.ok(replay.every((e) => e.data.result.isolatedUnchanged));
      assert.ok(
        selection &&
          integration &&
          merge &&
          approval &&
          applied &&
          selection.seq < replay[0].seq &&
          replay[0].seq < integration.seq &&
          integrated.at(-1)!.seq < approval.seq &&
          approval.seq < merge.seq &&
          merge.seq < applied.seq &&
          applied.seq < replay[classes.length].seq &&
          replay[classes.length].seq < checks[0].seq &&
          checks.at(-1)!.seq < workers[0].seq,
      );
      assert.deepEqual(selection.data.selected, [2]);
      assert.deepEqual(workers[0].data.selected, [2]);
      assert.equal(integration.data.scope, "integration");
      assert.equal(checks[0].data.scope, "root");
      assert.equal(checks[0].data.batch, batch);
      assert.equal(integration.data.check.exitCode, 0);
      const verified = checks[0].data.check;
      assert.deepEqual(
        replay.map((e) => e.data.result.check.summary),
        [...integrated, ...checks].map(e => e.data.check.summary),
      );
      assert.equal(verified.command, "node --test sum.test.cjs");
      assert.equal(integration.data.check.command, verified.command);
      assert.equal(verified.exitCode, 0);
      assert.equal(verified.revision, revision(root));
      const authors = comparison.filter((e) => e.type === "worker.candidate");
      assert.deepEqual(
        authors.map((e) => e.data.profile).sort(),
        ["first", "second"],
      );
      const runs = authors.flatMap((e) => {
        assert.ok(e.seq < selection.seq);
        assert.deepEqual(e.data.paths, ["sum.cjs"]);
        const chosen = e.data.profile === "second";
        assert.equal(e.data.checks.length, chosen ? classes.length : 1);
        if (chosen || promptTests)
          assert.ok(
            e.data.code === 0 ||
              (e.data.code === 6 && e.data.confirmation?.length),
          );
        for (const check of e.data.checks) {
          assert.equal(check.exitCode, chosen || promptTests ? 0 : 1);
          assert.ok(check.summary.includes("=> " + (chosen ? "a + b" : other)));
        }
        return e.data.checks;
      });
      assert.match(integration.data.check.summary, /=> a \+ b/);
      assert.match(verified.summary, /=> a \+ b/);
      // Each test process creates its own marker, so re-emitting a worker
      // receipt as an integration or checkout check cannot satisfy A22.
      runs.push(...[...integrated, ...checks].map(e => e.data.check));
      const markers = runs.map(({ summary }) => {
        const match = /signed addition run ([\da-f-]{36})/.exec(summary);
        assert.ok(match, summary);
        return match[1];
      });
      assert.equal(new Set(markers).size, 1 + classes.length * 3);
    } else {
      assert.equal(workers[0].data.status, "blocked");
      const candidates = events.filter((e) => e.type === "worker.candidate" &&
        e.data.batch === workers[0].data.batch);
      assert.equal(candidates.length, 2);
      for (const { data } of candidates) {
        assert.equal(data.code, 3);
        assert.match(data.outcome, /verified isolation.*DOVETAIL_SANDBOX_IMAGE/);
        assert.ok(workers[0].data.preview.includes(data.outcome));
      }
      assert.equal(
        events.some(
          (e) =>
            e.type === "operation.approved" && e.data.args.name === "merge",
        ),
        false,
      );
      assert.equal(checks.length, 0);
    }
    const requests = ask ? 10 : isolated ? 11 : 8;
    const usage = db.usage(id);
    assert.equal(usage.calls, requests);
    assert.equal(usage.input, requests * 100);
    assert.equal(usage.output, requests * 10);
    assert.equal(usage.pending, 0);
    assert.equal(
      usage.byCurrency.EUR.spentMicros,
      ask ? 2400 : isolated ? 2680 : 1840,
    );
    assert.equal(seen.length, requests);
    const ledger = db.charges(id);
    assert.deepEqual(
      ledger.map((c) => (c as Record<string, unknown>).profile).sort(),
      [...seen].sort(),
    );
    assert.equal(new Set(ledger.map((c) => c.meta.stepId)).size, requests);
    assert.deepEqual(db.unknown(id), []);
  } finally {
    db.close();
  }
}
