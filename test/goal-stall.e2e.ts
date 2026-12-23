import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { GoalQueue } from "../src/queue.js";
import { Store } from "../src/store/index.js";

for (const scenario of ["failure", "alternating", "fresh", "pause", "stop"]) {
  test("F235 F236 CLI crash and resume during " + scenario, async (t) => {
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-stall-")));
    const root = join(tmp, "repo"),
      home = join(tmp, "home");
    t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(root, "row.txt"), "PRIVATE_FIRST");
    const failure = scenario === "failure";
    const repeated = [
      "read_file",
      "list_files",
      "read_file",
      "list_files",
      "read_file",
      "list_files",
    ];
    const script = failure ? Array(3).fill("read_file") : [...repeated];
    if (scenario === "fresh") script.push("read_file");
    const packets: {
      messages: { content?: string }[];
      tools: { function: { name: string } }[];
    }[] = [];
    const server = createServer(async (req, res) => {
      let text = "";
      for await (const part of req) text += part;
      const i = packets.push(JSON.parse(text)) - 1;
      const name = script[i];
      const args =
        name === "read_file"
          ? { path: failure ? "missing.txt" : "row.txt" }
          : {};
      const message = name
        ? {
            role: "assistant",
            tool_calls: [
              {
                id: "call-" + i,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          }
        : { role: "assistant", content: "No changes. Waiting for review." };
      res.writeHead(200, {
        "content-type": "application/json",
        Connection: "close",
      });
      res.end(
        JSON.stringify({
          choices: [{ message, finish_reason: name ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 130, completion_tokens: 10 },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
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
    });
    const input = join(tmp, "input.mjs");
    // End the process after the journal transaction, before the next request.
    writeFileSync(
      input,
      `
      import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
      import {Store} from "${new URL("../src/store/index.js", import.meta.url).href}";
      import assert from "node:assert/strict";
      const append=Store.prototype.append;
      const controller=new AbortController();
      let seen=0;
      const appendStep=Store.prototype.appendStep;
      Store.prototype.appendStep=function(...args){
        const result=appendStep.apply(this,args);
        if(++seen===Number(process.env.DT_AFTER)) process.exit(93);
        return result;
      };
      Store.prototype.append=function(...args){
        const result=append.apply(this,args);
        if(args[1]==="state.changed" && args[2].state==="generating" && process.env.DT_INTERRUPT)
          controller.abort(process.env.DT_INTERRUPT);
        return result;
      };
      for(const s of [process.stdin,process.stdout]) Object.defineProperty(s,"isTTY",{value:true});
      Terminal.prototype.write=line=>console.log(String(line));
      Terminal.prototype.run=async function(dispatch){
        const [cmd,...answers]=JSON.parse(process.env.DT_INPUT);
        this.ask=async label=>{assert(answers.length,"Unexpected prompt "+label);return answers.shift()};
        await dispatch(cmd,controller.signal);
        assert.equal(answers.length,0);
      };
    `,
    );
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    async function launch(id?: string, after = 0, interrupt = "") {
      const answers = id
        ? [
            interrupt ? "/goal resume" : "/continue",
            ...(scenario === "stop" && !after && !interrupt
              ? []
              : ["workspace"]),
            ...(scenario === "fresh" && !after ? ["workspace"] : []),
          ]
        : [
            "/goal Create report.txt containing the exact text North",
            "",
            "node --test",
            "yes",
            "workspace",
          ];
      try {
        const { stdout } = await promisify(execFile)(
          process.execPath,
          [
            "--import",
            pathToFileURL(input).href,
            cli,
            ...(id
              ? ["resume", id]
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
              DT_AFTER: String(after),
              DT_INTERRUPT: interrupt,
            },
          },
        );
        assert.equal(after, 0, stdout);
        return stdout;
      } catch (error) {
        if (after && (error as { code: number }).code === 93) return "";
        throw error;
      }
    }
    function inspect() {
      const db = new Store(root, home);
      try {
        const [{ id }] = db.list();
        const queue = new GoalQueue(db, id, () => true).list();
        assert.equal(queue.length, 1);
        return {
          id,
          item: queue[0],
          events: db.events(id),
          goal: db.currentGoal(id),
        };
      } finally {
        db.close();
      }
    }
    await launch(undefined, failure ? 2 : 4);
    const { id, item, goal } = inspect();
    assert.equal(item.state, "active");
    assert.equal(packets.length, failure ? 2 : 4);
    if (failure) {
      assert.deepEqual(Object.values(goal!.failures!), [2]);
      assert.match(await launch(id), /Repeated failure/);
      assert.equal(packets.length, 3);
      assert.deepEqual(Object.values(inspect().goal!.failures!), [3]);
      assert(
        packets[2].messages.some((m) => m.content?.includes("Change approach")),
      );
    } else {
      await launch(id, 1);
      assert.equal(packets.length, 5);
      if (scenario === "pause" || scenario === "stop") {
        await launch(id, 0, scenario);
        const interrupted = inspect();
        assert.equal(packets.length, 5);
        assert.equal(interrupted.item.id, item.id);
        assert.equal(
          interrupted.item.state,
          scenario === "pause" ? "paused" : "cancelled",
        );
        if (scenario === "stop") {
          assert.match(await launch(id), /already closed/);
          assert.equal(packets.length, 5);
          assert.equal(inspect().item.state, "cancelled");
          return;
        }
        assert.equal(interrupted.goal?.readProgress?.pivot, "read_file");
      }
      if (scenario === "fresh") writeFileSync(join(root, "new.txt"), "NEW");
      const out = await launch(id);
      const diagnostics = inspect().events.filter(
        (e) => e.type === "strategy.pivot",
      );
      assert.equal(diagnostics.length, scenario === "pause" ? 2 : 1, out);
      assert.equal(diagnostics[0].data.repeated, "read_file");
      assert.ok(
        packets[5].messages.some((m) => m.content?.includes("Diagnostic turn")),
      );
      assert(!packets[5].tools.some((t) => t.function.name === "read_file"));
      if (scenario === "fresh") {
        assert(
          packets.length > 6,
          JSON.stringify(
            inspect()
              .events.filter(
                (e) => e.type === "tool.result" || e.type === "state.changed",
              )
              .map((e) => e.data)
              .slice(-8),
          ),
        );
        assert(packets[6].tools.some((t) => t.function.name === "read_file"));
        assert(JSON.stringify(packets[6].messages).includes("new.txt"));
        assert.doesNotMatch(out, /Repeated read/);
      } else {
        assert.match(out, /Repeated read/);
        assert.equal(packets.length, 6);
      }
    }
    assert.doesNotMatch(
      JSON.stringify(packets),
      /"readProgress"|\\"readProgress\\"|\\"failures\\":\\?\{/,
    );
    const last = inspect();
    assert.equal(last.item.id, item.id);
    assert.equal(last.item.state, "paused");
    assert(
      !last.events.some(
        (e) => e.type === "task.queue" && e.data.state === "completed",
      ),
    );
    t.diagnostic(scenario + " requests " + packets.length);
  });
}

test("F235 kill between tool and snapshot inserts rolls back both rows", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-step-")));
  const root = join(tmp, "repo"),
    home = join(tmp, "home");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const init = new Store(root, home);
  const { id } = init.create("fixture", "build");
  init.append(id, "goal.updated", { objective: "prior" });
  init.close();
  const child = join(tmp, "interrupt.mjs");
  writeFileSync(
    child,
    `
    import {Store} from "${new URL("../src/store/index.js", import.meta.url).href}";
    const [root,home,id]=process.argv.slice(2);
    const db=new Store(root,home);
    db.resume(id);
    const record=db.record;
    db.record=function(...args){
      const event=record.apply(this,args);
      if(event.type==="tool.result") process.exit(93);
      return event;
    };
    db.appendStep(id,"crash",{name:"read_file",ok:false,content:"not_found"},{objective:"not committed"});
  `,
  );
  await assert.rejects(
    promisify(execFile)(process.execPath, [child, root, home, id], {
      windowsHide: true,
      timeout: 20000,
    }),
    { code: 93 },
  );
  const db = new Store(root, home);
  try {
    db.resume(id);
    assert(!db.events(id).some((e) => e.turnId === "crash"));
    assert.equal(db.currentGoal(id)?.objective, "prior");
    const goal = db.currentGoal(id)!;
    const { observation, snapshot } = db.appendStep(
      id,
      "retry",
      { name: "read_file", ok: false, content: "not_found" },
      { ...goal, failures: { marker: 1 } },
    );
    assert.equal(observation.seq + 1, snapshot.seq);
    assert.deepEqual(
      db
        .events(id)
        .filter((e) => e.turnId === "retry")
        .map((e) => e.type),
      ["tool.result", "goal.updated"],
    );
    assert.equal(db.currentGoal(id)?.failures?.marker, 1);
  } finally {
    db.close();
  }
});
