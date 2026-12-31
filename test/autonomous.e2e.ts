import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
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
import { Store } from "../src/store/index.js";
import { Board } from "../src/runtime/board.js";
import { GoalQueue } from "../src/queue.js";

test(
  "autonomous CLI recovers a silent lease, reassigns it, repairs reviewed changes and respects a shared strict cap",
  { timeout: 90000 },
  async (t) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-cycles-")));
    const root = join(dir, "repo"),
      home = join(dir, "home");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
    const env = {
      PATH: dirname(process.execPath) + delimiter + process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      WINDIR: process.env.WINDIR,
      SystemRoot: process.env.SystemRoot,
      TEMP: dir,
      TMP: dir,
      TMPDIR: dir,
      DOVETAIL_HOME: home,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    execFileSync("git", ["init", "--template=", "-q"], {
      cwd: root,
      env,
      windowsHide: true,
    });
    const file = "report.txt",
      other = "preserve.txt";
    writeFileSync(join(root, file), "South");
    writeFileSync(join(root, other), "original");
    writeFileSync(
      join(root, "direction.test.cjs"),
      'require("node:test")("direction",()=>require("node:assert/strict").equal(require("node:fs").readFileSync("report.txt","utf8"),"North"))',
    );
    const suite = [
      "test",
      { executable: "node", argv: ["--test", "direction.test.cjs"] },
    ];
    const objective = "Create report.txt containing the exact text North";
    const large = ["trace-A.txt", "trace-B.txt", "trace-C.txt"];
    for (const path of large)
      writeFileSync(join(root, path), path + "x".repeat(28000));
    const trace: string[] = [];
    let main = 0,
      stuck = 0,
      reviews = 0,
      restored = false,
      feedback = false;
    const read = (path: string) => ["read_file", { path }];
    const edit = (path: string, old: string, value: string) => [
      "replace_text",
      { path, old, new: value },
    ];
    const plan = [
      "team_plan",
      {
        assignments: [
          {
            key: "scan",
            agent: "researcher",
            objective: "INSPECT_FIRST",
            paths: [],
            after: [],
          },
          {
            key: "follow",
            agent: "qa",
            objective: "CHECK_SECOND",
            paths: [],
            after: ["scan"],
          },
        ],
      },
    ];
    const actions = [
      [
        "save_progress",
        {
          decisions: ["Preserve prior data"],
          remaining: ["Inspect direction"],
        },
      ],
      plan,
      ["team_run", {}],
      ...large.map(read),
      read(file),
      edit(file, "South", "North"),
      read(other),
      edit(other, "original", "unexpected"),
      suite,
      "Completed",
      "Completed",
      read(other),
      edit(other, "unexpected", "original"),
      suite,
      "Repaired",
    ];
    let scenario = "recovery";
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      const packet = JSON.parse(raw);
      const system = packet.messages[0].content;
      let action: any;
      if (scenario !== "recovery") {
        const auditing = system.includes("Independent acceptance review");
        if (!auditing) action = "Candidate ready";
        else if (!packet.messages.some((m: any) => m.role === "tool"))
          action = read(file);
        else {
          const one = {
            id: 1,
            source: file,
            pass: true,
            finding: "Exact match",
          };
          if (scenario === "stale")
            writeFileSync(join(root, file), "changed externally");
          action = JSON.stringify({
            checks: scenario === "multiple" ? [one, { ...one, id: 2 }] : [one],
          });
        }
      } else if (system.includes("Independent acceptance review")) {
        trace.push("audit");
        const reads = packet.messages.filter(
          (m: any) => m.role === "tool",
        ).length;
        if (reads < 2) action = read(reads ? other : file);
        else {
          const clean = readFileSync(join(root, other), "utf8") === "original";
          reviews++;
          action = JSON.stringify({
            checks: [
              {
                id: 1,
                source: other,
                pass: clean,
                finding: clean
                  ? "Original preserved"
                  : "Restore preserve.txt to original",
              },
            ],
          });
        }
      } else if (
        !packet.tools.some((x: any) => x.function.name === "team_plan") &&
        raw.includes("INSPECT_FIRST")
      ) {
        if (system.includes("Trace the requested behaviour")) {
          trace.push("silent");
          if (stuck++ === 0) action = read(file);
          else {
            restored ||= raw.includes("South");
            return;
          }
        } else {
          trace.push("replacement");
          action = "Scanned";
        }
      } else if (
        !packet.tools.some((x: any) => x.function.name === "team_plan") &&
        raw.includes("CHECK_SECOND")
      ) {
        trace.push("dependent");
        action = "Checked";
      } else {
        trace.push("main" + main);
        if (main === 13)
          feedback =
            raw.includes("Restore preserve.txt") &&
            raw.includes("Preserve prior data");
        action = actions[main++] ?? "Unexpected";
      }
      const message =
        typeof action === "string"
          ? { role: "assistant", content: action }
          : {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "id" + trace.length,
                  type: "function",
                  function: {
                    name: action[0],
                    arguments: JSON.stringify(action[1]),
                  },
                },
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
              {
                message,
                finish_reason:
                  typeof action === "string" ? "stop" : "tool_calls",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          }),
        );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const target = {
      protocol: "chat-completions" as const,
      model: "fixture",
      baseURL: "http://127.0.0.1:" + addr.port,
    };
    const config = new Config(home, root);
    config.trust(true);
    config.save("local", {
      ...target,
      provider: "custom",
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 1024,
      },
      tariff: {
        input: 1,
        output: 2,
        source: "fixture",
        currency: "USD",
        version: "1",
        ceiling: {
          ...target,
          maxRequestMicros: 100000,
          expiresAt: "2099-01-01T00:00:00Z",
        },
      },
    });
    const db = new Store(root, home);
    const { id } = db.create("local", "build");
    db.close();
    const keyboard = join(dir, "keyboard.mjs");
    writeFileSync(
      keyboard,
      [
        'import {Terminal} from "' +
          new URL("../src/tui/index.js", import.meta.url).href +
          '";',
        'for(const s of [process.stdin,process.stdout])Object.defineProperty(s,"isTTY",{value:true});',
        'Terminal.prototype.run=async function(dispatch){ this.ask=async()=> "yes"; for(const line of JSON.parse(process.env.DT_LINES))await dispatch(line,new AbortController().signal); };',
      ].join("\n"),
    );
    async function visit(...lines: string[]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          pathToFileURL(keyboard).href,
          fileURLToPath(new URL("../src/cli.js", import.meta.url)),
          "resume",
          id,
          "--plain",
        ],
        {
          env: {
            ...env,
            DT_LINES: JSON.stringify([
              "/permissions workspace",
              "/team team",
              "/limits 5 6 1",
              ...lines,
            ]),
          },
          cwd: root,
          windowsHide: true,
          timeout: 38000,
          maxBuffer: 8000000,
        },
      );
      const after = new Store(root, home);
      try {
        const events = after.events(id);
        const debug = JSON.stringify({
          trace,
          states: events
            .filter(
              (e) =>
                e.type === "state.changed" ||
                e.type === "autonomy.review" ||
                e.type === "autonomy.cycle",
            )
            .map((e) => e.data.reason ?? e.data.accepted)
            .slice(-20),
          output: stdout.slice(-1250),
        });
        return {
          events,
          debug,
          goal: new GoalQueue(after, id, () => true).list()[0],
          board: new Board(after, id).list(),
          charges: after.charges(id),
          budget: after.budgetStatus(id),
        };
      } finally {
        after.close();
      }
    }
    const first = await visit(
      "/autonomous 0.30 USD --idle-seconds=1 " + objective,
    );
    assert.equal(first.goal?.state, "paused", first.debug);
    assert.equal(main, 1, first.debug);
    assert.equal(first.budget?.completionMicros, undefined);
    assert.equal(first.charges.length, 1);
    const second = await visit(
      "/budget 3 USD strict",
      "/autonomous resume " + first.goal.id,
    );
    const { events, debug, board } = second;
    assert.equal(second.goal?.state, "completed", debug);
    assert.equal(second.goal.id, first.goal.id);
    assert.ok(restored && feedback, debug);
    assert.equal(stuck, 3, debug);
    assert.equal(reviews, 2, debug);
    assert.ok(
      second.goal.receipt?.checks.some((c) => c.stale),
      debug,
    );
    assert.ok(
      second.goal.receipt?.checks.some((c) => !c.stale && c.exitCode === 0),
      debug,
    );
    assert.deepEqual(
      board.map((j) => [j.key, j.state, j.tries]),
      [
        ["scan", "reported", 2],
        ["follow", "reported", 1],
      ],
      debug,
    );
    assert.ok(trace.indexOf("replacement") < trace.indexOf("dependent"), debug);
    assert.equal(readFileSync(join(root, other), "utf8"), "original");
    assert.equal(readFileSync(join(root, file), "utf8"), "North");
    assert.ok(
      events.some(
        (e) => e.type === "autonomy.cycle" && e.data.retained < e.data.previous,
      ),
    );
    assert.ok(
      events.some(
        (e) => e.type === "autonomy.reassigned" && e.data.from !== e.data.to,
      ),
    );
    assert.deepEqual(
      events
        .filter((e) => e.type === "autonomy.review")
        .map((e) => e.data.accepted),
      [false, true],
    );
    assert.ok(
      events.some((e) => e.type === "context.pressure" && e.data.folded > 0),
      debug,
    );
    assert.ok(
      !events.some(
        (e) => e.type === "message.assistant" && e.data.content === "Completed",
      ),
    );
    assert.equal(second.budget?.reservedMicros, 200000, debug);
    assert.equal(second.charges.length, trace.length);
    assert.equal(second.budget?.completionMicros, undefined);
    assert.ok(second.charges.every((c) => c.meta?.goalId === first.goal.id));
    const latest = (result: typeof second) =>
      result.events.filter((e) => e.type === "task.queue").at(-1)?.data;
    scenario = "missing";
    const partial = await visit(
      "/limits 1 1 1",
      "/autonomous 3 USD Check direction | Check capitalization",
    );
    assert.equal(latest(partial).state, "paused", partial.debug);
    assert.equal(latest(partial).receipt, undefined);
    assert.ok(partial.events.some((e) => e.type === "autonomy.reviewCycle"));
    scenario = "multiple";
    const accepted = await visit(
      "/limits 1 1 1",
      "/autonomous resume " + latest(partial).id,
    );
    assert.equal(
      latest(accepted).state,
      "awaiting_confirmation",
      accepted.debug,
    );
    assert.equal(
      accepted.events.filter((e) => e.type === "autonomy.review").at(-1)?.data
        .checks.length,
      2,
    );
    scenario = "stale";
    const stale = await visit("/autonomous 3 USD " + objective);
    assert.equal(latest(stale).state, "paused", stale.debug);
    assert.equal(latest(stale).receipt, undefined);
    assert.equal(stale.budget?.completionMicros, undefined);
  },
);
