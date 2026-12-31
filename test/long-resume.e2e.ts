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

test("F001 F238 long CLI run resumes after its step limit, preserves history and retests the edit", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-long-")));
  const root = join(tmp, "repo"),
    home = join(tmp, "home");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const objective = "Create report.txt containing the exact text North";
  const suite = "report.test.cjs";
  const command = "node --test " + suite;
  const report = join(root, "report.txt");
  writeFileSync(report, "South");
  writeFileSync(
    join(root, suite),
    `
    const value = require("node:fs").readFileSync("report.txt", "utf8");
    require("node:test")("valid direction " + value, () =>
      require("node:assert/strict").match(value, /^(North|South)$/));
  `,
  );
  const traces = Array.from({ length: 24 }, (_, i) => "trace-" + i + ".txt");
  for (const path of traces)
    writeFileSync(
      join(root, path),
      path + "a".repeat(9000) + "FULL_TRACE" + "b".repeat(9000),
    );
  const oldRevision = revision(root);
  const run = [
    "test",
    { executable: "node", argv: ["--test", suite] },
  ] as const;
  const actions: (readonly [string, object])[] = [
    run,
    ...traces.map((path) => ["read_file", { path }] as const),
    ["read_file", { path: "report.txt" }],
    ["replace_text", { path: "report.txt", old: "South", new: "North" }],
  ];
  type Packet = {
    messages: { role: string; content: string }[];
    tools?: unknown[];
  };
  const requests: Packet[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request: Packet = JSON.parse(body);
    requests.push(request);
    // On resume claim success first. Only the runtime can demand a fresh
    // run, and the original suite passes on both versions of the file.
    const last = request.messages.at(-1)!.content;
    const action =
      last.startsWith("Missing or failed verification:") &&
      last.includes(command)
        ? run
        : actions[requests.length - 1];
    const message = action
      ? {
          role: "assistant",
          tool_calls: [
            {
              type: "function",
              id: "local-" + requests.length,
              function: {
                name: action[0],
                arguments: JSON.stringify(action[1]),
              },
            },
          ],
        }
      : { role: "assistant", content: "Updated report.txt." };
    res
      .writeHead(200, {
        "content-type": "application/json",
        Connection: "close",
      })
      .end(
        JSON.stringify({
          choices: [{ message, finish_reason: action ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 10 },
        }),
      );
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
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

  // Only terminal input and provider replies are simulated. The actual CLI,
  // process runner and SQLite store are recreated for every launch.
  const input = join(tmp, "input.mjs");
  writeFileSync(
    input,
    `
    import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import assert from "node:assert/strict";
    for (const stream of [process.stdin, process.stdout])
      Object.defineProperty(stream, "isTTY", {value:true});
    Terminal.prototype.write=line=>console.log(String(line));
    Terminal.prototype.run=async function(dispatch){
      const [command,...answers] = JSON.parse(process.env.DT_INPUT);
      this.ask=async label=>{assert(answers.length,"Unexpected prompt "+label);return answers.shift()};
      await dispatch(command,new AbortController().signal);
      assert.equal(answers.length,0,command);
    };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  async function launch(id?: string) {
    // The report-only turn changes the tool schema, so its transmission
    // requires a separate grant from the earlier workspace requests.
    const answers = id
      ? ["/continue", "workspace", "yes", "workspace"]
      : ["/goal " + objective, "", command, "yes", "workspace", "yes"];
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(input).href,
        cli,
        ...(id ? ["resume", id] : ["--profile", "local", "--mode", "build"]),
        "--root",
        root,
        "--plain",
        "--permissions",
        "workspace",
        "--max-steps",
        String(id ? 3 : actions.length),
      ],
      {
        cwd: root,
        timeout: 90000,
        windowsHide: true,
        env: {
          PATH: dirname(process.execPath) + delimiter + process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          USERPROFILE: home,
          HOME: home,
          DOVETAIL_HOME: home,
          DT_INPUT: JSON.stringify(answers),
        },
      },
    );
    const db = new Store(root, home);
    try {
      const session = db.resume().id;
      const items = new GoalQueue(db, session, () => true).list();
      assert.equal(items.length, 1, stdout.slice(-1000));
      return {
        session,
        stdout,
        item: items[0],
        events: db.events(session),
        goal: db.currentGoal(session, items[0].id),
      };
    } finally {
      db.close();
    }
  }
  const first = await launch();
  assert.match(first.stdout, /Step limit .*Unverified:.*node --test/);
  assert.equal(first.item.state, "paused");
  assert.equal(first.item.receipt, undefined);
  assert.equal(requests.length, actions.length);
  assert.equal(readFileSync(report, "utf8"), "North");
  assert.equal(first.goal?.doneEvidence.length, 1);
  const old = first.goal!.doneEvidence[0];
  assert.equal(old.revision, oldRevision);
  assert.equal(old.exitCode, 0);
  assert.equal(old.stale, true);
  assert.match(old.summary, /valid direction South/);
  assert(
    first.events.some(
      (e) => e.type === "context.pressure" && e.data.folded > 0,
    ),
  );
  const end = await launch(first.session);
  assert.equal(end.session, first.session);
  assert.equal(end.item.id, first.item.id);
  assert.equal(end.item.state, "completed", end.stdout.slice(-4000));
  assert.equal(requests.length, actions.length + 3);
  const history = requests[actions.length].messages
    .filter((msg) => msg.role === "user")
    .map((msg) => msg.content)
    .join("\n");
  assert(history.includes(createHash("sha256").update("North").digest("hex")));
  assert.match(history, /"stale":true/);
  assert.match(
    requests[actions.length].messages.at(-1)!.content,
    /Continue after checking existing effects/,
  );
  assert.match(
    requests[actions.length + 1].messages.at(-1)!.content,
    /Missing or failed verification:.*node --test/,
  );
  assert.equal(requests.at(-1)!.tools, undefined);
  assert.deepEqual(end.events.slice(0, first.events.length), first.events);
  const results = end.events.filter((e) => e.type === "tool.result");
  assert.deepEqual(
    results.map((e) => e.data.name),
    [...actions.map(([name]) => name), "test"],
  );
  assert.equal(
    results.filter((e) => e.data.content.includes("FULL_TRACE")).length,
    traces.length,
  );
  assert.notEqual(first.goal?.attemptId, end.goal?.attemptId);
  const receipt = end.item.receipt!;
  assert.equal(receipt.checks.length, 2);
  assert.deepEqual(receipt.checks[0], old);
  const fresh = receipt.checks[1];
  assert.equal(fresh.command, command);
  assert.equal(fresh.exitCode, 0);
  assert(!fresh.stale);
  assert.match(fresh.summary, /valid direction North/);
  assert.notEqual(fresh.revision, oldRevision);
  assert.equal(fresh.revision, revision(root));
  assert.equal(receipt.evaluation.revision, fresh.revision);
  assert.deepEqual(receipt.evaluation.passed, [0, 1]);
});
