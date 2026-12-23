import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { GoalQueue } from "../src/queue.js";
import { Store } from "../src/store/index.js";

test("F237 compare a failure, a fix and a relapse after restarting the CLI", async (t) => {
  const tmp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-experiment-")),
  );
  const root = join(tmp, "repo"),
    home = join(tmp, "home");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const objective = "Round half cents upwards";
  const command = "node --test price.test.cjs";
  writeFileSync(
    join(root, "price.test.cjs"),
    'require("node:test")("half cent", () => require("node:assert/strict").equal(require("./price.cjs")(105), 11));',
  );
  const price = (fn: string) => {
    writeFileSync(
      join(root, "price.cjs"),
      "module.exports = x => Math." + fn + "(x/10);",
    );
    return revision(root);
  };
  const original = price("floor");
  const prompts: string[] = [];
  let requests = 0;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    const body = JSON.parse(text);
    requests++;
    const first = !body.messages.some(
      (m: { role: string }) => m.role === "tool",
    );
    if (first) prompts.push(body.messages.at(-1).content);
    const message = first
      ? {
          role: "assistant",
          tool_calls: [
            {
              id: "call-" + requests,
              type: "function",
              function: {
                name: "test",
                arguments: JSON.stringify({
                  executable: "node",
                  argv: ["--test", "price.test.cjs"],
                }),
              },
            },
          ],
        }
      : { role: "assistant", content: "All done." };
    res.writeHead(200, {
      "content-type": "application/json",
      Connection: "close",
    });
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: first ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const config = new Config(home, root);
  config.trust(true);
  config.save("fixture", {
    model: "fixture",
    provider: "custom",
    protocol: "chat-completions",
    baseURL: "http://127.0.0.1:" + addr.port,
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 1024,
    },
    tariff: { currency: "USD", input: 1, output: 2 },
  });
  // Only terminal keystrokes and provider replies are scripted.
  const input = join(tmp, "input.mjs");
  writeFileSync(
    input,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import assert from "node:assert/strict";
    for(const s of [process.stdin,process.stdout]) Object.defineProperty(s,"isTTY",{value:true});
    Terminal.prototype.write=line=>console.log(JSON.stringify(String(line)));
    Terminal.prototype.run=async function(dispatch){
      const [cmd,...answers]=JSON.parse(process.env.DT_INPUT);
      this.ask=async label=>{assert(answers.length,"Unexpected prompt "+label);return answers.shift()};
      await dispatch(cmd,new AbortController().signal);
      assert.equal(answers.length,0);
    };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  let session = "";
  async function launch(...answers: string[]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(input).href,
        cli,
        ...(session
          ? ["resume", session]
          : ["--profile", "fixture", "--mode", "build"]),
        "--root",
        root,
        "--plain",
        "--permissions",
        "workspace",
      ],
      {
        cwd: root,
        timeout: 30000,
        windowsHide: true,
        env: {
          PATH: dirname(process.execPath) + delimiter + process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          DOVETAIL_HOME: home,
          DT_INPUT: JSON.stringify(answers),
        },
      },
    );
    return stdout
      .trim()
      .split(/\r?\n/)
      .map((s) => JSON.parse(s) as string);
  }
  function inspect() {
    const db = new Store(root, home);
    try {
      session = db.list()[0].id;
      const items = new GoalQueue(db, session, () => true).list();
      assert.equal(items.length, 1);
      assert.equal(items[0].objective, objective);
      assert.deepEqual(items[0].acceptanceChecks, ["regression:" + command]);
      return items[0];
    } finally {
      db.close();
    }
  }
  await launch("/goal " + objective, "", "regression:" + command, "no");
  const { id } = inspect();
  const hypotheses = [
    "Floor drops the half cent",
    "Round keeps the cent",
    "Truncation also drops it",
  ];
  const run = (i: number) =>
    launch("/goal experiment " + id + " " + hypotheses[i], "workspace", "yes");
  await run(0);
  assert.equal(inspect().state, "paused");
  const fixed = price("round");
  await run(1);
  assert.equal(inspect().state, "awaiting_confirmation");
  await launch("/goal approve " + id, "yes");
  assert.equal(inspect().state, "completed");
  const broken = price("trunc");
  assert.equal(inspect().state, "stale");
  await run(2);
  assert.equal(inspect().state, "paused");
  assert.equal(prompts.length, 3);
  prompts.forEach((s, i) => {
    assert(s.includes(objective));
    assert(s.includes(hypotheses[i]));
  });
  const before = requests;
  const lines = await launch("/goal compare " + id);
  assert.equal(requests, before);
  const report = JSON.parse(
    lines.find((s) => s.startsWith("{") && s.includes('"attempts"'))!,
  );
  assert.equal(report.state, "paused");
  assert.equal(report.objective, objective);
  assert.equal(report.attempts.length, 3);
  for (const [i, attempt] of report.attempts.entries()) {
    assert.equal(attempt.hypothesis, hypotheses[i]);
    assert.equal(
      attempt.outcome,
      i === 1 ? "awaiting_confirmation" : "blocked",
    );
    assert.equal(attempt.checks.length, 1);
    const [check] = attempt.checks;
    assert.equal(check.command, command);
    assert.equal(check.exitCode, i === 1 ? 0 : 1);
    assert.equal(check.revision, [original, fixed, broken][i]);
    assert.equal(check.revisionChanged, i === 0 ? undefined : true);
    assert.equal(check.change, ["baseline", "fail-to-pass", "pass-to-fail"][i]);
    assert.equal(attempt.usage.calls, i === 1 ? 2 : 3);
    assert.equal(
      attempt.usage.byCurrency.USD.spentMicros,
      attempt.usage.calls * 120,
    );
  }
});
