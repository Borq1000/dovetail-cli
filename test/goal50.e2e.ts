import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { GoalQueue } from "../src/queue.js";
import { Store } from "../src/store/index.js";

test("F001 F234 F238 resume keeps a verified test edit but demands fresh evidence and approval", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-goal50-")));
  const root = join(tmp, "repo"),
    home = join(tmp, "state");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const write = (name: string, value: string) =>
    writeFileSync(join(root, name), value);
  const read = (name: string) => readFileSync(join(root, name), "utf8");
  const digest = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const source = "range.cjs",
    suite = "boundary.test.cjs",
    smoke = "smoke.test.cjs";
  const command = "node --test " + suite;
  const original = "module.exports = x => x > 0 && x < 10;\n";
  const fixed = "module.exports = x => x >= 0 && x <= 10;\n";
  const regression = [
    'const inRange = require("./range.cjs"), assert = require("node:assert/strict");',
    'require("node:test")("upper endpoint", () => {',
    "  assert.equal(inRange(10), true);",
    "  assert.equal(inRange(11), false);",
    "});",
  ].join("\n");
  write(source, original);
  write(
    smoke,
    'require("node:test")("lower endpoint", () => require("node:assert/strict").equal(require("./range.cjs")(0), true));',
  );
  const objective =
    "Include both endpoints in range.cjs. Add a regression test.";
  const review = "Check that the boundary example is readable";
  const checks = [
    "sha256:" + source + "=" + digest(fixed),
    "sha256:" + suite + "=" + digest(regression),
    "regression:" + command,
    "human:" + review,
  ];

  // Only model replies and terminal input are scripted. The broker reads,
  // writes, invokes Node and records all results in the real CLI process.
  const action = (name: string, args: object) => ({
    name,
    arguments: JSON.stringify(args),
  });
  const run = (path: string) =>
    action("test", { executable: "node", argv: ["--test", path] });
  const edit = (old: string, replacement: string) =>
    action("replace_text", { path: source, old, new: replacement });
  const inspectSource = action("read_file", { path: source });
  type Action = ReturnType<typeof action>;
  const missingSuite = (last: string) =>
    last.startsWith("Missing or failed verification:") &&
    last.includes("regression: " + command)
      ? run(suite)
      : undefined;
  const inspectFailure = (last: string) => {
    if (!last.startsWith("{")) return;
    const result = JSON.parse(last);
    if (result.ok === false && result.content?.includes("upper endpoint"))
      return inspectSource;
  };
  let script: (Action | "claim" | ((last: string) => Action | undefined))[] = [
    inspectSource,
    edit("x > 0", "x >= 0"),
    action("create_file", { path: suite, content: regression }),
    run(smoke),
    "claim",
    missingSuite,
    inspectFailure,
    edit("x < 10", "x <= 10"),
    run(suite),
    "claim",
  ];
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    prompts.push(JSON.parse(text).messages.at(-1).content);
    const next = script.shift();
    const call =
      typeof next === "function"
        ? next(prompts.at(-1)!)
        : next === "claim"
          ? undefined
          : next;
    const message = call
      ? {
          role: "assistant",
          tool_calls: [
            { type: "function", id: "step" + prompts.length, function: call },
          ],
        }
      : { role: "assistant", content: "Both endpoints are fixed." };
    res
      .writeHead(200, {
        "content-type": "application/json",
        Connection: "close",
      })
      .end(
        JSON.stringify({
          choices: [{ message, finish_reason: call ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 10 },
        }),
      );
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  assert(address && typeof address !== "string");
  const config = new Config(home, root);
  config.trust(true);
  config.save("local", {
    provider: "custom",
    protocol: "chat-completions",
    model: "fixture",
    baseURL: "http://127.0.0.1:" + address.port,
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 1024,
    },
  });
  const input = join(tmp, "input.mjs");
  writeFileSync(
    input,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import assert from "node:assert/strict";
    for (const stream of [process.stdin, process.stdout])
      Object.defineProperty(stream, "isTTY", {value:true});
    Terminal.prototype.write=line=>console.log(String(line));
    Terminal.prototype.run=async function(dispatch){
      for (const [command,...answers] of JSON.parse(process.env.DT_INPUT)){
        this.ask=async label=>{assert(answers.length,"Unexpected prompt "+label);return answers.shift()};
        await dispatch(command,new AbortController().signal);
        assert.equal(answers.length,0,command);
      }
    };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  let session = "";
  async function launch(...commands: string[][]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(input).href,
        cli,
        ...(session
          ? ["resume", session]
          : ["--profile", "local", "--mode", "build"]),
        "--root",
        root,
        "--plain",
        "--permissions",
        "workspace",
      ],
      {
        cwd: root,
        timeout: 60000,
        windowsHide: true,
        env: {
          PATH: dirname(process.execPath) + delimiter + process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          USERPROFILE: home,
          HOME: home,
          DOVETAIL_HOME: home,
          DT_INPUT: JSON.stringify(commands),
        },
      },
    );
    assert.deepEqual(script, [], stdout);
    const db = new Store(root, home);
    try {
      session ||= db.resume().id;
      const items = new GoalQueue(db, session, () => true).list();
      assert.equal(items.length, 1);
      const item = items[0];
      assert.deepEqual(item.acceptanceChecks, checks);
      return {
        item,
        stdout,
        events: db.events(session),
        verification: db.currentGoal(session, item.id)?.verification,
      };
    } finally {
      db.close();
    }
  }
  const first = await launch([
    "/goal " + objective,
    "",
    checks.join("|"),
    "yes",
    "workspace",
    "yes",
    "yes",
    "yes",
  ]);
  const created = first.events.findIndex(
    (e) => e.type === "tool.result" && e.data.name === "create_file",
  );
  assert(created > 0);
  assert.equal(first.events[created + 1].type, "goal.updated");
  assert.deepEqual(first.events[created + 1].data.testEdits, [
    { path: suite, sha256: digest(regression) },
  ]);
  assert.match(
    prompts[5],
    /Missing or failed verification: .*sha256: range.cjs.*regression: node --test boundary.test.cjs/,
  );
  assert.match(prompts[6], /upper endpoint/);
  assert.equal(first.item.state, "awaiting_confirmation", first.stdout);
  const receipt = first.item.receipt!;
  assert.deepEqual(receipt.evaluation.artifacts, [
    { path: source, sha256: digest(fixed), bytes: Buffer.byteLength(fixed) },
    {
      path: suite,
      sha256: digest(regression),
      bytes: Buffer.byteLength(regression),
    },
  ]);
  assert.deepEqual(
    receipt.checks.map((c) => [c.command, c.exitCode]),
    [
      ["node --test " + smoke, 0],
      [command, 1],
      [command, 0],
    ],
  );
  assert.equal(receipt.checks[0].revision, receipt.checks[1].revision);
  assert.notEqual(receipt.checks[1].revision, receipt.checks[2].revision);
  assert.equal(receipt.checks[2].revision, revision(root));
  assert.deepEqual(receipt.evaluation.pending, [
    "human: " + review,
    "human: " + objective,
  ]);
  assert.equal(read(source), fixed);
  assert.equal(read(suite), regression);

  const approve = "/goal approve " + first.item.id;
  write(source, fixed + "\n");
  script = [run(smoke), "claim"];
  const wrong = await launch([approve], ["/continue", "workspace", "yes"]);
  assert.match(wrong.stdout, /No current verification awaits approval/);
  assert.deepEqual(wrong.verification?.missing, [
    "Missing, inaccessible or incorrect sha256: " + source,
    "regression: " + command + " (fail then pass)",
  ]);
  assert.equal(wrong.item.state, "paused");
  assert.equal(wrong.item.receipt, undefined);

  // An external edit to the test itself must also invalidate the original
  // edit observation, even if a real run still passes.
  write(source, fixed);
  write(suite, regression + "\n");
  script = [run(suite), "claim"];
  const changed = await launch(["/continue", "workspace", "yes"]);
  assert.deepEqual(changed.verification?.passed, [0, 2]);
  assert.equal(
    changed.verification?.missing[0],
    "Missing, inaccessible or incorrect sha256: " + suite,
  );
  assert.match(changed.verification!.missing[1], /No observed edit/);
  assert.equal(changed.item.state, "paused");
  assert.equal(changed.item.receipt, undefined);

  write(suite, regression);
  write("unrelated.txt", "a new revision");
  script = [run(smoke), "claim", missingSuite, "claim"];
  const resumed = prompts.length;
  const next = await launch(["/continue", "workspace", "yes", "yes"]);
  assert.match(
    prompts[resumed + 2],
    /Missing or failed verification: regression: node --test boundary.test.cjs/,
  );
  assert.equal(next.item.state, "awaiting_confirmation", next.stdout);
  const latest = next.item.receipt!;
  assert.notEqual(latest.attemptId, receipt.attemptId);
  assert.notEqual(latest.evaluation.revision, receipt.evaluation.revision);
  assert.equal(latest.evaluation.revision, revision(root));
  assert.deepEqual(latest.evaluation.passed, [0, 1, 2]);
  assert(latest.checks.slice(0, -2).every((c) => c.stale));
  assert.equal(latest.checks.at(-2)!.command, "node --test " + smoke);
  assert.equal(latest.checks.at(-2)!.revision, revision(root));
  assert.equal(latest.checks.at(-2)!.exitCode, 0);
  assert.equal(latest.checks.at(-1)!.command, command);
  assert.equal(latest.checks.at(-1)!.revision, revision(root));
  assert.equal(latest.checks.at(-1)!.exitCode, 0);
  assert(!latest.checks.at(-1)!.stale);
  const before = prompts.length;
  const accepted = await launch([approve, "yes"]);
  assert.match(
    accepted.stdout,
    /human: Check that the boundary example is readable/,
  );
  assert.equal(prompts.length, before);
  assert.equal(accepted.item.state, "completed");
  assert(accepted.item.receipt!.approvedAt);
  assert.equal(accepted.item.receipt!.attemptId, latest.attemptId);
  assert.deepEqual(
    accepted.events
      .filter((e) => e.type === "tool.result" && e.data.paths?.length)
      .map((e) => [e.data.name, e.data.paths]),
    [
      ["replace_text", [source]],
      ["create_file", [suite]],
      ["replace_text", [source]],
    ],
  );
});
