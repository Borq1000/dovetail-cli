import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Board } from "../src/runtime/board.js";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";

async function fixture(t: test.TestContext) {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-hooks-")));
  const root = join(tmp, "repo"),
    home = join(tmp, "state");
  const scratch = join(tmp, "scratch"),
    ready = join(tmp, "ready");
  for (const dir of [root, home, scratch]) mkdirSync(dir, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    DOVETAIL_HOME: home,
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    READY: ready,
  };
  for (const name of ["SystemRoot", "WINDIR", "PATHEXT", "ComSpec"])
    if (process.env[name]) env[name] = process.env[name];
  const options = { cwd: root, env, windowsHide: true };
  execFileSync("git", ["init", "--template=", "-q"], options);
  writeFileSync(join(root, "sample.txt"), "sample");
  const requests: string[] = [];
  let release!: () => void;
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const side = body.includes("LEFT_151")
      ? "left"
      : body.includes("RIGHT_151")
        ? "right"
        : "other";
    requests.push(side);
    if (requests.length === 2 || body.includes("CRASH_151"))
      writeFileSync(ready, "ready");
    if (side === "right" || body.includes("CRASH_151")) {
      res.once("close", release);
      return;
    }
    if (side === "left") await stopped;
    const read = body.includes("READ_148") && requests.length === 1;
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        choices: [
          {
            message: read
              ? {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      type: "function",
                      id: "worker_read",
                      function: {
                        name: "read_file",
                        arguments: JSON.stringify({ path: "sample.txt" }),
                      },
                    },
                  ],
                }
              : { role: "assistant", content: "Checked" },
            finish_reason: read ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
    );
  });
  t.after(() => {
    release();
    server.closeAllConnections();
    server.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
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
      maxOutputTokens: 512,
    },
    tariff: { currency: "USD", input: 1, output: 2 },
  });
  const seed = new Store(root, home);
  const { id } = seed.create("local", "plan");
  const budget = { maxCost: 1, currency: "USD" };
  try {
    seed.append(id, "budget", budget);
    new Board(seed, id).plan(
      ["left", "right"].map((key, i) => ({
        key,
        agent: i ? "critic" : "qa",
        objective: key.toUpperCase() + "_151",
        after: [],
        paths: [],
      })),
    );
  } finally {
    seed.close();
  }
  function policy(start: "deny" | "log" | "stop-only") {
    const rules =
      start === "stop-only"
        ? [{ event: "SubagentStop", action: "enqueue", message: "Follow up" }]
        : [
            { event: "SubagentStart", action: start },
            { event: "SubagentStop", action: "log" },
          ];
    writeFileSync(
      join(home, "hooks.json"),
      JSON.stringify({ version: 1, rules }),
    );
  }
  const tty = join(tmp, "keyboard.mjs");
  writeFileSync(
    tty,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}"
    import {Store} from "${new URL("../src/store/index.js", import.meta.url).href}"
    import {Broker} from "${new URL("../src/broker.js", import.meta.url).href}"
    import {existsSync,readdirSync,writeFileSync} from "node:fs"
    import {tmpdir} from "node:os"
    import {join} from "node:path"
    import {setTimeout as delay} from "node:timers/promises"
    import assert from "node:assert/strict"
    for(const s of [process.stdin,process.stdout])Object.defineProperty(s,"isTTY",{value:true})
    // Observe actual invocations and the private tree at receipt commit.
    const execute=Broker.prototype.execute
    Broker.prototype.execute=function(...args){
      writeFileSync(process.env.READY+".tool","called")
      return execute.apply(this,args)
    }
    const append=Store.prototype.appendHook
    Store.prototype.appendHook=function(...args){
      const event=append.apply(this,args)
      if(event.type==="hook.event" && event.data.event==="SubagentStop" && !event.data.recovered){
        const base=readdirSync(tmpdir()).find(d=>d.startsWith("dovetail-compare-"))
        const tree=event.data.role==="critic"?"worker-1":"worker-0"
        if(base && existsSync(join(tmpdir(),base,tree,"sample.txt")))
          console.log("before-cleanup",event.data.attemptId)
      }
      return event
    }
    Terminal.prototype.write=line=>console.log(line)
    Terminal.prototype.run=async function(dispatch){
      this.ask=async()=>"yes"
      for(const line of JSON.parse(process.env.LINES)){
        const run=dispatch(line,new AbortController().signal)
        if(line==="/board run" || line.includes("CRASH_151")){
          const end=Date.now()+20000
          while(!existsSync(process.env.READY)){
            assert.ok(Date.now()<end,"worker requests missing")
            await delay(20)
          }
          if(line.includes("CRASH_151")) process.exit(93)
          const live=this.options.dashboard().members.filter(m=>m.active)
          assert.equal(live.length,2)
          const right=live.find(m=>m.role==="critic")
          assert.ok(this.options.control("/agent "+right.id+" stop"))
        }
        await run
      }
    }
  `,
  );
  async function visit(lines: string[], session = id) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(tty).href,
        fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "resume",
        session,
        "--plain",
      ],
      {
        ...options,
        env: { ...env, LINES: JSON.stringify(lines) },
        timeout: 40000,
      },
    );
    return stdout;
  }
  function inspect(session = id) {
    const db = new Store(root, home);
    try {
      const events = db.events(session);
      const hooks = events.filter((e) => e.type === "hook.event");
      return {
        events,
        hooks,
        charges: db.charges(session),
        members: new Team(db, session).list(),
      };
    } finally {
      db.close();
    }
  }
  return {
    visit,
    inspect,
    requests,
    policy,
    scratch,
    budget,
    ready,
    root,
    home,
    id,
  };
}

test("F148 worker tool notification survives private journal cleanup and CLI resume", async (t) => {
  const { visit, inspect, requests, root, home } = await fixture(t);
  writeFileSync(join(root, "sample.txt"), "PRIVATE_RESULT_148");
  writeFileSync(
    join(home, "hooks.json"),
    JSON.stringify({
      version: 1,
      rules: [
        {
          event: "PostToolUse",
          tool: "read_file",
          action: "enqueue",
          message: "Check notes",
        },
      ],
    }),
  );
  const output = await visit([
    "/hooks enable user",
    "/delegate review READ_148",
  ]);
  const { events, hooks, members } = inspect();
  assert.equal(requests.length, 2, output);
  assert.equal(hooks.length, 1, output);
  const { data } = hooks[0];
  assert.equal(data.event, "PostToolUse");
  assert.equal(data.agent, members[0].id);
  // The provider adapter replaces wire IDs with local IDs.
  assert.match(data.callId, /^[0-9a-f-]{36}$/);
  assert.equal(data.status, "ok");
  const receipt = events.find(
    (e) => e.type === "permission.outcome" && e.turnId === data.operationId,
  );
  assert.equal(receipt?.data.agent, data.agent);
  assert.equal(receipt?.data.durationMs, data.durationMs);
  assert.doesNotMatch(
    JSON.stringify(hooks),
    /READ_148|PRIVATE_RESULT_148|sample\.txt/,
  );
  await visit(["/hooks log"]);
  const resumed = inspect();
  assert.deepEqual(resumed.hooks, hooks);
  assert.deepEqual(
    resumed.events
      .filter((e) => e.type === "task.queue")
      .map((e) => e.data.objective),
    ["Check notes"],
  );
});

test("F150 a denied CLI delegation never starts a member, tool or model", async (t) => {
  const { visit, inspect, requests, policy, ready } = await fixture(t);
  policy("deny");
  await visit(["/hooks enable user", "/delegate review DENIED_150"]);
  await visit(["/hooks log"]);
  const { hooks, members, charges } = inspect();
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].data.event, "SubagentStart");
  assert.equal(hooks[0].data.blocked, true);
  assert.ok(hooks[0].data.attemptId);
  assert.doesNotMatch(JSON.stringify(hooks), /DENIED_150/);
  assert.deepEqual(members, []);
  assert.deepEqual(charges, []);
  assert.deepEqual(requests, []);
  assert.equal(existsSync(ready + ".tool"), false);
});

test("F150 failed journal insert closes the gate before dispatch", async (t) => {
  const { visit, inspect, requests, policy, ready, home } = await fixture(t);
  policy("log");
  const db = new DatabaseSync(join(home, "history.sqlite"));
  try {
    db.exec(`
      CREATE TRIGGER reject_start BEFORE INSERT ON events
      WHEN NEW.type='hook.event' AND json_extract(NEW.data,'$.event')='SubagentStart'
      BEGIN SELECT RAISE(ABORT, 'fixture journal failure'); END;
    `);
  } finally {
    db.close();
  }
  const output = await visit([
    "/hooks enable user",
    "/delegate review FAILED_150",
  ]);
  const { events, hooks, members, charges } = inspect();
  assert.match(output + JSON.stringify(events), /Pre-action hook failed/);
  assert.deepEqual(hooks, []);
  assert.deepEqual(members, []);
  assert.deepEqual(charges, []);
  assert.deepEqual(requests, []);
  assert.equal(existsSync(ready + ".tool"), false);
});

test("F150 F151 concurrent CLI workers commit independent starts and stops before cleanup", async (t) => {
  const { visit, inspect, requests, policy, scratch, budget } =
    await fixture(t);
  policy("log");
  const output = await visit([
    "/hooks enable user",
    "/team team",
    "/board run",
  ]);
  const { events, hooks, charges } = inspect();
  assert.deepEqual(requests.sort(), ["left", "right"], output);
  assert.equal(hooks.length, 4, output);
  assert.equal(charges.length, 2);
  assert.doesNotMatch(JSON.stringify(hooks), /LEFT_151|RIGHT_151/);
  for (const [role, status] of [
    ["critic", "cancelled"],
    ["qa", "completed"],
  ]) {
    const [start, stop] = hooks.filter((e) => e.data.role === role);
    assert.equal(start.data.event, "SubagentStart");
    assert.equal(start.data.parentId, "main");
    assert.deepEqual(start.data.budget, budget);
    assert.ok(start.data.limits.maxSteps > 0);
    assert.deepEqual(start.data.scope, {
      mode: "review",
      readPaths: "workspace",
      writePaths: [],
    });
    const charge = charges.find((c) => c.meta?.role === role)!;
    const attempt = charge.meta!.attemptId;
    assert.ok(attempt);
    assert.equal(start.data.attemptId, attempt);
    const member = events.find(
      (e) => e.type === "runtime.member" && e.data.attempt === attempt,
    )!;
    assert.ok(start.seq < member.seq);
    const intent = events.find(
      (e) =>
        e.type === "provider.http" &&
        e.data.charge === charge.id &&
        e.data.result === "intent",
    )!;
    assert.ok(member.seq < intent.seq);
    assert.equal(member.data.id, start.data.agent);
    assert.equal(stop.data.event, "SubagentStop");
    assert.equal(stop.data.attemptId, attempt);
    assert.equal(stop.data.agent, start.data.agent);
    assert.equal(stop.data.status, status);
    assert.ok(output.includes("before-cleanup " + attempt));
  }
  assert.ok(
    !readdirSync(scratch).some((d) => d.startsWith("dovetail-compare-")),
  );
  await visit(["/hooks log"]);
  assert.deepEqual(inspect().hooks, hooks);
});

test("F151 a hard exit with only a stop rule recovers once in the owning session", async (t) => {
  const { visit, inspect, requests, policy, root, home, id } = await fixture(t);
  policy("stop-only");
  await assert.rejects(
    visit(["/hooks enable user", "/delegate review CRASH_151"]),
    { code: 93 },
  );
  const { members, hooks } = inspect();
  assert.deepEqual(hooks, []);
  assert.equal(members[0].state, "interrupted");
  const db = new Store(root, home);
  let fork: string;
  try {
    fork = db.fork(id).id;
  } finally {
    db.close();
  }
  await visit(["/hooks log"], fork);
  assert.deepEqual(inspect(fork).hooks, []);
  await visit(["/hooks log"]);
  await visit(["/hooks log"]);
  const result = inspect();
  assert.equal(result.hooks.length, 1);
  const stop = result.hooks[0].data;
  assert.equal(stop.event, "SubagentStop");
  assert.equal(stop.attemptId, members[0].attempt);
  assert.equal(stop.status, "interrupted");
  assert.equal(stop.recovered, true);
  assert.equal(result.members[0].state, "interrupted");
  assert.ok(!result.events.some((e) => e.type === "task.queue"));
  assert.equal(result.charges.length, 1);
  assert.equal(result.charges[0].actual, null);
  assert.deepEqual(requests, ["other"]);
});
