import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
import { open as openHistory } from "../src/store/schema.js";
import { Journal, sha } from "../src/tools/files.js";

test("F225 abrupt CLI exit after write: recover, reconcile once, recheck, settle separately", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-f225-")));
  const root = join(tmp, "first"),
    other = join(tmp, "second"),
    home = join(tmp, "state");

  for (const path of [root, other, home]) mkdirSync(path, { mode: 0o700 });
  const path = "report.txt",
    content = "North";

  const witness = (dir: string) => {
    const file = join(dir, path);
    const { ino, mtimeNs } = statSync(file, { bigint: true });
    return { ino, mtimeNs, bytes: readFileSync(file, "utf8") };
  };
  writeFileSync(join(other, path), "SECOND_PRIVATE");
  const second = new Store(other, home);
  t.after(() => second.close());
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const sibling = second.create("demo", "build").id;
  second.append(sibling, "message.user", { content: "SECOND_PRIVATE" });
  const tariff = { currency: "USD", input: 1, output: 2 };
  const otherHold = second.reserve(
    sibling,
    "fixture",
    { input: 30, output: 10 },
    tariff,
  );
  second.markChargeUnknown(sibling, otherHold);
  second.begin(sibling, "other-op", { name: "create_file", paths: [path] });
  const snapshot = () => ({
    events: second.events(sibling),
    unknown: second.unknown(sibling),
    spend: second.projectSpend(sibling),
    file: witness(other),
  });
  const unrelated = snapshot();

  const check = "node --test smoke.test.cjs";
  writeFileSync(
    join(root, "smoke.test.cjs"),
    `
    const fs=require("node:fs");
    require("node:test")("valid report if present",()=>{
      if(fs.existsSync("report.txt"))
        require("node:assert/strict").equal(fs.readFileSync("report.txt","utf8"),"North");
    });
  `,
  );
  const original = revision(root);
  const packets: { messages: { role: string; content: string }[] }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const packet = JSON.parse(body);
    const round = packets.push(packet);
    const tool = (name: string, args: object) => ({
      role: "assistant",
      tool_calls: [
        {
          id: "call-" + round,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    const runTest = () =>
      tool("test", { executable: "node", argv: ["--test", "smoke.test.cjs"] });
    function answer() {
      if (round === 1) return runTest();
      // On restart, the operator decision must identify which action to skip.
      if (
        round === 2 ||
        (round === 3 &&
          !packet.messages.some((m: { content?: string }) =>
            m.content
              ?.split("\n")
              .some(
                (line) =>
                  line.includes("CONFIRMED_NORTH") &&
                  line.includes("create_file") &&
                  line.includes(path) &&
                  line.includes("Never repeat"),
              ),
          ))
      )
        return tool("create_file", { path, content });
      if (
        round === 4 &&
        packet.messages
          .at(-1)
          ?.content?.includes("Missing or failed verification:")
      )
        return runTest();
      return { role: "assistant", content: "Report complete." };
    }
    const message = answer();
    res.writeHead(200, {
      "content-type": "application/json",
      Connection: "close",
    });
    res.end(
      JSON.stringify({
        choices: [
          {
            message,
            finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
          },
        ],
        // A valid tool call without accounting leaves its own real reservation.
        ...(round === 2
          ? {}
          : { usage: { prompt_tokens: 120, completion_tokens: 10 } }),
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const cfg = new Config(home, root);
  cfg.trust(true);
  cfg.save("fixture", {
    provider: "custom",
    protocol: "chat-completions",
    model: "fixture",
    baseURL: "http://127.0.0.1:" + address.port,
    tariff,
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
    import {Journal} from "${new URL("../src/tools/files.js", import.meta.url).href}";
    import assert from "node:assert/strict";
    import {readFileSync} from "node:fs";
    if(process.env.DT_FAULT) Journal.prototype.finalize=function(){
      assert.equal(readFileSync("report.txt","utf8"),"North");
      process.exit(93);
    };
    for(const s of [process.stdin,process.stdout])
      Object.defineProperty(s,"isTTY",{value:true});
    Terminal.prototype.write=line=>console.log(String(line));
    Terminal.prototype.run=async function(dispatch){
      for(const [command,...answers] of JSON.parse(process.env.DT_INPUT)){
        this.ask=async label=>{
          assert(answers.length,"Unexpected prompt "+label);
          return answers.shift();
        };
        await dispatch(command,new AbortController().signal);
        assert.equal(answers.length,0,command);
      }
    };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  async function launch(commands: string[][], id?: string) {
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          pathToFileURL(input).href,
          cli,
          ...(id
            ? ["resume", id]
            : [
                "--profile",
                "fixture",
                "--mode",
                "build",
                "--max-cost",
                "1",
                "--currency",
                "USD",
              ]),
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
            HOME: home,
            USERPROFILE: home,
            DOVETAIL_HOME: home,
            DT_INPUT: JSON.stringify(commands),
            DT_FAULT: id ? "" : "write",
          },
        },
      );
      assert(id, stdout);
      return stdout;
    } catch (error) {
      if (!id && (error as { code: number }).code === 93) return "";
      throw error;
    }
  }
  function inspect() {
    const db = new Store(root, home);
    try {
      // Only a restarted CLI may acquire the dead writer's session.
      const [{ id }] = db.list();
      return {
        id,
        events: db.events(id),
        pending: db.unknown(id),
        charges: db.charges(id),
        budget: db.budgetStatus(id),
        task: new GoalQueue(db, id, () => true).active(),
        history: new Journal(root, home, id).history(),
      };
    } finally {
      db.close();
    }
  }
  await launch([
    [
      "/goal Create report.txt containing the exact text North",
      "",
      check,
      "yes",
      "workspace",
      "yes",
    ],
  ]);
  const crashed = inspect();
  const { id } = crashed;
  const written = witness(root);
  assert.equal(written.bytes, content);
  assert.notEqual(revision(root), original);
  assert.equal(packets.length, 2);
  assert.equal(crashed.pending.length, 1);
  const op = crashed.pending[0];
  assert.equal(op.args.name, "create_file");
  // The policy receipt commits before the write. A crash cannot synthesize
  // a successful outcome, nor can manual reconciliation authorize a retry.
  const permission = crashed.events.filter(
    e => e.type === "permission.automatic" && e.data.operationId === op.operationId,
  );
  assert.equal(permission.length, 1);
  assert.equal(permission[0].data.name, op.args.name);
  assert.equal(permission[0].data.source, "policy");
  assert.equal(permission[0].data.approved, true);
  assert.equal(permission[0].data.decision, "allow");
  assert.deepEqual(op.args.paths, [path]);
  assert.equal(crashed.history.done.length, 0);
  const tx = crashed.history.pending!.tx;
  assert.equal(tx.changes[0].after?.hash, sha(content));
  const held = crashed.charges[1];
  assert.equal(held.finished, null);
  assert(crashed.budget!.reservedMicros > 0);
  assert.equal(
    held.estimate.input + 2 * held.estimate.output,
    crashed.budget!.reservedMicros,
  );
  const old = crashed.events.find((e) => e.type === "tool.result")!.data.check;
  assert.equal(old.revision, original);
  assert.equal(old.exitCode, 0);
  // F240 and F246 also cover explicit resume by ID at both recovery boundaries.
  const task = crashed.task!;
  const goal = crashed.events.findLast((e) => e.type === "goal.updated")!.data;
  assert.equal(goal.queueId, task.id);
  assert.deepEqual(goal.acceptanceChecks, [check]);
  assert(goal.attemptId && goal.plan.length);
  const resume = "/goal resume " + task.id;
  const reject = await launch([[resume], ["/continue"], ["/recover", "no"]], id);
  assert.match(reject, /An effect is unknown/);
  assert.match(reject, /\/recover first/);
  assert.match(reject, /устарели/);
  assert.deepEqual(inspect().history, crashed.history);
  const recovered = await launch([["/recover", "yes"], [resume]], id);
  assert.match(recovered, /An effect is unknown/);
  const refused = await launch(
    [
      ["/continue", "no"],
      ["/continue", "yes", "  "],
      ["/undo", "yes"],
    ],
    id,
  );
  assert.match(refused, /Эффект проверен вручную/);
  assert.match(refused, /An effect is unknown/);
  const open = inspect();
  // Neither opening the session nor accepting the patch reconciles the
  // operation. A rejected resume must not even start a new queue attempt.
  assert.deepEqual(open.task, task);
  assert.deepEqual(
    open.events.filter(
      (e) => e.type === "task.queue" || e.type === "goal.updated",
    ),
    crashed.events.filter(
      (e) => e.type === "task.queue" || e.type === "goal.updated",
    ),
  );
  assert.deepEqual(open.pending, crashed.pending);
  assert.equal(open.history.pending, undefined);
  assert.deepEqual(
    open.history.done.map((t) => t.id),
    [tx.id],
  );
  assert.equal(packets.length, 2);
  assert.deepEqual(open.charges, crashed.charges);

  // Fault the second event, after the ops update and operation.finished.
  // Losing the manual decision must leave the effect unresolved.
  const fault = openHistory(root, home);
  try {
    fault.exec(
      "CREATE TRIGGER reject_decision BEFORE INSERT ON events WHEN NEW.type='decision' BEGIN SELECT RAISE(ABORT,'decision storage fault'); END",
    );
    const refused = await launch([["/continue", "yes", "UNCOMMITTED"]], id);
    assert.match(refused, /decision storage fault/);
    const failed = inspect();
    assert.deepEqual(failed.pending, crashed.pending);
    assert(
      !failed.events.some(
        (e) =>
          e.type === "operation.finished" &&
          e.data.operationId === op.operationId,
      ),
    );
  } finally {
    fault.exec("DROP TRIGGER IF EXISTS reject_decision");
    fault.close();
  }
  const evidence = "CONFIRMED_NORTH";
  await launch([["/continue", "yes", evidence]], id);
  const reconciled = inspect();
  assert.equal(packets.length, 2);
  assert.deepEqual(reconciled.pending, []);
  assert.deepEqual(reconciled.charges, crashed.charges);
  assert.deepEqual(reconciled.budget, crashed.budget);
  assert.deepEqual(witness(root), written);
  const final = await launch([["/continue", "workspace", "yes"]], id);
  assert.equal(packets.length, 5, final);
  const context = packets[2].messages.map((m) => m.content).join("\n");
  assert.equal(context.match(/CONFIRMED_NORTH/g)?.length, 1);
  assert.doesNotMatch(context, /UNCOMMITTED/);
  const decision = reconciled.events.find(
    (e) => e.type === "decision" && e.data.operationId === op.operationId,
  )!.data;
  assert.equal(decision.name, "create_file");
  assert.deepEqual(decision.paths, [path]);
  assert.match(context, /Never repeat/);
  assert.match(context, /"stale":true/);
  assert.match(
    packets[3].messages.at(-1)!.content,
    /Missing or failed verification:/,
  );
  assert.doesNotMatch(JSON.stringify(packets), /SECOND_PRIVATE|other-op/);
  const checked = inspect();
  assert.deepEqual(
    checked.events.slice(0, crashed.events.length),
    crashed.events,
  );
  const events = checked.events;
  assert.deepEqual(
    events.filter((e) => e.type === "tool.started").map((e) => e.data.name),
    ["test", "create_file", "test"],
  );
  assert.deepEqual(
    events
      .filter((e) => e.data.operationId === op.operationId)
      .map((e) => e.type),
    [
      "permission.automatic",
      "operation.approved",
      "operation.started",
      "operation.finished",
      "decision",
    ],
  );
  const receipt = events.findLast((e) => e.type === "task.queue")!.data;
  const completed = events.findLast((e) => e.type === "goal.updated")!.data;
  assert.notEqual(completed.attemptId, goal.attemptId);
  assert.deepEqual(completed.plan, goal.plan);
  assert.deepEqual(completed.constraints, goal.constraints);
  assert.deepEqual(completed.acceptanceChecks, goal.acceptanceChecks);
  assert.equal(receipt.id, crashed.task!.id);
  assert.equal(receipt.state, "completed", final);
  const checks = receipt.receipt.checks;
  assert.deepEqual(checks[0], { ...old, stale: true });
  assert.equal(checks.length, 2);
  assert.equal(checks[1].revision, revision(root));
  assert.equal(checks[1].exitCode, 0);
  assert.equal(checked.budget!.reservedMicros, crashed.budget!.reservedMicros);
  await launch(
    [["/cost reconcile " + held.id + " 120 10", "fixture invoice", "yes"]],
    id,
  );
  const settled = inspect();
  assert.equal(settled.budget!.reservedMicros, 0);
  assert.equal(settled.budget!.spentMicros, 5 * 140);
  assert.deepEqual(settled.history, open.history);
  assert.deepEqual(witness(root), written);
  assert.deepEqual(snapshot(), unrelated);
});
