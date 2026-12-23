import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, delimiter } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { GoalQueue } from "../src/queue.js";

test("F143 F305 real CLI event → branch writes → abrupt exit → retry → join and a second run", async (t) => {
  const tmp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-workflow-cli-")),
  );
  const home = join(tmp, "home"),
    root = join(tmp, "project");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(join(root, ".agents", "workflows"), { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(
    join(root, "smoke.test.cjs"),
    'require("node:test")("check",()=>{});',
  );
  const products = ["left", "right", "join"];
  writeFileSync(
    join(root, ".agents", "workflows", "build.json"),
    JSON.stringify({
      version: 1,
      steps: products.map((name) => ({
        id: name,
        objective: "Create " + name + ".txt",
        checks: ["file:" + name + ".txt=checked"],
        attempts: name === "right" ? 3 : 1,
        after: name === "join" ? ["left", "right"] : [],
      })),
    }),
  );
  writeFileSync(
    join(root, ".agents", "hooks.json"),
    JSON.stringify({
      version: 1,
      rules: [
        { event: "PostToolUse", action: "log", tool: "test" },
        { event: "TaskCompleted", action: "log" },
      ],
    }),
  );

  const call = (name: string, args: object) => ({
    name,
    arguments: JSON.stringify(args),
  });
  const create = (name: string) =>
    call("create_file", { path: name + ".txt", content: "checked" });
  const script: (ReturnType<typeof call> | "done")[] = [];
  let requests = 0;
  let unexpected = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    const next = script.shift();
    ++requests;
    if (!next) {
      ++unexpected;
      res.writeHead(400).end("Unexpected request");
      return;
    }
    const message =
      next === "done"
        ? { role: "assistant", content: "File ready." }
        : {
            role: "assistant",
            tool_calls: [
              { type: "function", id: "call" + requests, function: next },
            ],
          };
    res
      .writeHead(200, {
        "content-type": "application/json",
        Connection: "close",
      })
      .end(
        JSON.stringify({
          choices: [
            { message, finish_reason: next === "done" ? "stop" : "tool_calls" },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 10 },
        }),
      );
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const config = new Config(home, root);
  config.trust(true);
  config.save("fixture", {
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
  // Supply terminal input and cut power immediately after the second write
  // and its goal snapshot commit. Keep the actual CLI, tools and store.
  const input = join(tmp, "input.mjs");
  writeFileSync(
    input,
    `
  import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}";
  import { Store } from "${new URL("../src/store/index.js", import.meta.url).href}";
  import { existsSync } from "node:fs";
  const append=Store.prototype.appendStep;
  Store.prototype.appendStep=function(...args){
    const value=append.apply(this,args);
    if(process.env.DT_FAULT && args[2].name==="create_file" && existsSync("right.txt")) process.exit(93);
    return value;
  };
  for (const stream of [process.stdin,process.stdout])
    Object.defineProperty(stream,"isTTY",{value:true});
  Terminal.prototype.write=line=>console.log(String(line));
  Terminal.prototype.run=async function(dispatch){
    this.ask=async label=>label.includes("workspace")?"workspace":"yes";
    for(const cmd of JSON.parse(process.env.DT_INPUT))await dispatch(cmd,new AbortController().signal);
  };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  let session = "";
  async function launch(...commands: string[]) {
    let output = "";
    try {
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
            DT_INPUT: JSON.stringify(commands),
            DT_FAULT: session ? "" : "write",
          },
        },
      );
      assert.ok(session, stdout);
      output = stdout;
    } catch (error) {
      if (session || (error as { code: number }).code !== 93) throw error;
    }
    const db = new Store(root, home);
    try {
      session ||= db.list()[0].id;
      const events = db.events(session);
      assert.equal(unexpected, 0, output);
      assert.deepEqual(script, [], output);
      return {
        events,
        output,
        plans: events
          .filter((e) => e.type === "workflow.plan")
          .map((e) => e.data),
        items: new GoalQueue(db, session, () => true).list(),
        writes: events.filter(
          (e) => e.type === "tool.result" && e.data.name === "create_file",
        ),
      };
    } finally {
      db.close();
    }
  }
  script.push(create("left"), "done", create("right"));
  const stopped = await launch(
    "/hooks enable project",
    "/workflow on project:build PostToolUse",
    "/test node --test smoke.test.cjs",
  );
  const key = stopped.plans[0].workflowId;
  assert.equal(stopped.writes.length, 2);
  assert.equal(stopped.items[1].state, "active");
  assert(!existsSync(join(root, "join.txt")));
  const blocked = await launch(
    "/test node --test smoke.test.cjs",
    "/continue",
    "/tasks start " + stopped.items[1].id,
  );
  assert.match(blocked.output, /Workflow stage/);
  assert.equal(requests, 3);
  assert.equal(blocked.writes.length, 2);
  // A stale branch cannot release the join, even if the provider claims success.
  writeFileSync(join(root, "right.txt"), "bad");
  script.push(call("read_file", { path: "right.txt" }), "done", "done");
  const failed = await launch("/workflow run " + key);
  assert.match(failed.output, /"status": "blocked"/);
  assert.equal(failed.items[1].state, "paused");
  assert.equal(failed.writes.length, 2);
  assert(!existsSync(join(root, "join.txt")));
  script.push(
    call("read_file", { path: "right.txt" }),
    call("replace_text", { path: "right.txt", old: "bad", new: "checked" }),
    "done",
    create("join"),
    "done",
  );
  const recovered = await launch(
    "/workflow run " + key,
    "/workflow run " + key,
  );
  assert.match(recovered.output, /"status": "completed"/);
  assert.equal(recovered.writes.length, 3);
  assert.equal(
    recovered.events.filter(
      (e) =>
        e.type === "tool.result" && e.data.name === "replace_text" && e.data.ok,
    ).length,
    1,
  );
  assert.deepEqual(
    recovered.events
      .filter((e) => e.type === "workflow.dispatch")
      .map((e) => e.data.stage),
    ["left", "right", "right", "right", "join"],
  );
  const triggers = recovered.events.filter(
    (e) => e.type === "workflow.trigger",
  );
  assert.equal(triggers.length, 1);
  assert.equal(
    triggers[0].data.hookSeq,
    recovered.events.find(
      (e) => e.type === "hook.event" && e.data.event === "PostToolUse",
    )!.seq,
  );
  assert.equal(
    recovered.events.filter(
      (e) => e.type === "hook.event" && e.data.event === "TaskCompleted",
    ).length,
    3,
  );
  for (const name of products) {
    const path = join(root, name + ".txt");
    assert.equal(readFileSync(path, "utf8"), "checked");
    unlinkSync(path);
  }

  script.push(
    create("left"),
    "done",
    create("right"),
    "done",
    create("join"),
    "done",
  );
  const again = await launch(
    "/workflow on project:build PostToolUse",
    "/test node --test smoke.test.cjs",
    "/test node --test smoke.test.cjs",
  );
  assert.equal(again.plans.length, 2);
  assert.notEqual(again.plans[0].workflowId, again.plans[1].workflowId);
  assert.equal(again.plans[0].digest, again.plans[1].digest);
  assert.equal(again.writes.length, 6);
  assert.equal(
    again.events.filter((e) => e.type === "workflow.trigger").length,
    2,
  );
  const attempts = again.events.filter(
    (e) => e.type === "task.queue" && e.data.state === "active",
  );
  assert.equal(new Set(attempts.map((e) => e.turnId)).size, 8);
  for (const name of products)
    assert.equal(readFileSync(join(root, name + ".txt"), "utf8"), "checked");
});
