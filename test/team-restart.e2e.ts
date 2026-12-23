import assert from "node:assert/strict";
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { GoalQueue } from "../src/queue.js";
import { Board } from "../src/runtime/board.js";
import { Store } from "../src/store/index.js";

type Packet = {
  model: string;
  messages: { role: string; content: string }[];
};

for (const parallel of [false, true]) test(
  "F241 hard exit during second worker: resume the same goal and board under fresh authority " +
    (parallel ? "(parallel)" : "(sequential)"),
  { timeout: 120000 },
  async (t) => {
    const tmp = realpathSync.native(
      mkdtempSync(join(tmpdir(), "dt-team-restart-")),
    );
    const root = join(tmp, "repo"),
      home = join(tmp, "state");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
    const env = {
      DOVETAIL_HOME: home,
      HOME: home,
      USERPROFILE: home,
      PATH: dirname(process.execPath) + delimiter + process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: tmp,
      TMP: tmp,
      TMPDIR: tmp,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    };
    execFileSync("git", ["init", "--template=", "-q"], {
      cwd: root,
      env,
      windowsHide: true,
    });
    const file = join(root, "report.txt"),
      suite = { executable: "node", argv: ["--test", "report.test.cjs"] };
    writeFileSync(
      join(root, "report.test.cjs"),
      `
    require("node:test")("report verified", () =>
      require("node:assert/strict").equal(require("node:fs").readFileSync("report.txt","utf8"),"North"));
  `,
    );
    function witness() {
      const { ino, mtimeNs } = statSync(file, { bigint: true });
      return { ino, mtimeNs, text: readFileSync(file, "utf8") };
    }
    const assignments = [
      {
        key: "route",
        agent: "architect",
        profile: "planner",
        objective: "Identify the route",
        paths: [],
        after: [],
      },
      {
        key: "audit",
        agent: parallel ? "researcher" : "reviewer",
        profile: "auditor",
        objective: parallel
          ? "Inspect report.txt independently"
          : "Check report.txt against route",
        paths: [],
        after: parallel ? [] : ["route"],
      },
    ];
    const packets: Packet[] = [];
    let child: ChildProcess;
    let bothStarted!: () => void;
    const auditorStarted = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    let phase: "start" | "denied" | "claim" | "resume" = "start";
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const packet: Packet = JSON.parse(body);
      const { model, messages } = packet;
      const n = packets.push(packet);
      if (model === "auditor" && phase === "start") {
        // Kill the actual CLI after dispatch, before usage or report settlement.
        if (parallel) bothStarted();
        else child.kill("SIGKILL");
        return;
      }
      if (parallel && model === "planner" && phase === "start")
        await auditorStarted;
      const tool = (name: string, args: object = {}) => ({
        role: "assistant",
        tool_calls: [
          {
            id: "call-" + n,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      const done = (content: string) => ({ role: "assistant", content });
      function answer() {
        const step = messages.filter((m) => m.role === "tool").length;
        if (model === "planner") return done("ROUTE_NORTH");
        if (model === "auditor")
          return step
            ? done("AUDIT_OK")
            : tool("read_file", { path: "report.txt" });
        if (phase === "start") {
          if (!step)
            return tool("create_file", {
              path: "report.txt",
              content: "North",
            });
          if (step === 1) return tool("test", suite);
          if (step === 2) return tool("team_plan", { assignments });
          if (step === 3) return tool("team_run");
        } else if (phase === "resume") {
          // A continuation can only find the interrupted member via the saved board.
          if (
            !step &&
            messages.some((m) =>
              m.content?.includes("Resume the existing board"),
            )
          )
            return tool("team_board");
          if (step === 1) {
            const jobs = JSON.parse(
              JSON.parse(messages.at(-1)!.content).content,
            );
            const job = jobs.find(
              (j: { state: string }) => j.state === "interrupted",
            );
            if (job)
              return tool("team_retry", {
                key: job.key,
                agent: job.agent,
                feedback: "VERIFY_EXISTING",
              });
          }
          if (step === 2) return tool("team_run");
          if (step === 3 && messages.at(-1)?.content.includes("AUDIT_OK"))
            return tool("test", suite);
        } else if (!step) return tool("test", suite);
        return done("Report complete.");
      }
      const message = answer();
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
                finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 10 },
          }),
        );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const cfg = new Config(home, root);
    cfg.trust(true);
    for (const model of ["lead", "planner", "auditor"])
      cfg.save(model, {
        model,
        provider: "custom",
        protocol: "chat-completions",
        baseURL: "http://127.0.0.1:" + address.port,
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 512,
        },
        tariff: { currency: "USD", input: 1, output: 2 },
      });
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const tty = join(tmp, "input.mjs");
    writeFileSync(
      tty,
      `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import {Store} from "${new URL("../src/store/index.js", import.meta.url).href}";
    if (${parallel}) {
      const append=Store.prototype.append;
      Store.prototype.append=function(...args){
        const event=append.apply(this,args);
        if(event.type==="worker.candidate" && event.data.profile==="planner")
          setImmediate(()=>console.log("PLANNER_SETTLED"));
        return event;
      };
    }
    for(const s of [process.stdin,process.stdout])Object.defineProperty(s,"isTTY",{value:true});
    Terminal.prototype.write=line=>console.log(String(line));
    Terminal.prototype.ask=async label=>{
      console.log("PROMPT",label);
      if(label.startsWith("Ограничения"))return "";
      if(label.startsWith("Проверки"))return "node --test report.test.cjs";
      if(label.startsWith("Источник"))return "fixture usage";
      if(label.includes("workspace") && process.env.DT_REFUSE==="1")return "no";
      return label.includes("workspace")?"workspace":"yes";
    };
    Terminal.prototype.run=async function(dispatch){
      for(const line of JSON.parse(process.env.DT_LINES)) await dispatch(line,new AbortController().signal);
    };
  `,
    );
    function launch(lines: string[], id?: string, cap?: number, refuse = false) {
      return new Promise<string>((resolve, reject) => {
        child = execFile(
          process.execPath,
          [
            "--import",
            pathToFileURL(tty).href,
            cli,
            ...(id ? ["resume", id] : ["--profile", "lead", "--mode", "build"]),
            "--root",
            root,
            "--plain",
            "--permissions",
            "workspace",
            "--verify-objective",
            ...(cap === undefined
              ? []
              : ["--max-cost", String(cap), "--currency", "USD"]),
          ],
          {
            cwd: root,
            env: {
              ...env,
              DT_LINES: JSON.stringify(lines),
              DT_REFUSE: refuse ? "1" : "0",
            },
            windowsHide: true,
            timeout: 40000,
          },
          (error, stdout, stderr) => {
            if (id ? !error : error?.signal === "SIGKILL") resolve(stdout);
            else
              reject(
                Error(String(error) + "\n" + stderr + stdout.slice(-2500)),
              );
          },
        );
        if (parallel && !id)
          createInterface({ input: child.stdout! }).on("line", (line) => {
            if (line === "PLANNER_SETTLED") child.kill("SIGKILL");
          });
      });
    }
    function inspect() {
      const db = new Store(root, home);
      try {
        const [{ id }] = db.list();
        const items = new GoalQueue(db, id, () => true).list();
        assert.equal(items.length, 1);
        return {
          id,
          item: items[0],
          jobs: new Board(db, id).list(),
          events: db.events(id),
          charges: db.charges(id),
          budget: db.budgetStatus(id)!,
        };
      } finally {
        db.close();
      }
    }
    await launch(
      ["/team team", "/goal Create report.txt containing the exact text North"],
      undefined,
      1,
    );
    const initial = inspect(),
      { id } = initial,
      written = witness();
    assert.equal(written.text, "North");
    const models = packets.map((p) => p.model);
    assert.deepEqual(models.slice(0, 4), ["lead", "lead", "lead", "lead"]);
    assert.deepEqual(
      parallel ? models.slice(4).sort() : models.slice(4),
      parallel ? ["auditor", "planner"] : ["planner", "auditor"],
    );
    assert.equal(initial.item.state, "active");
    assert.deepEqual(
      initial.jobs.map((j) => j.state),
      ["reported", "interrupted"],
    );
    const [route, audit] = initial.jobs;
    assert.equal(route.report?.summary, "ROUTE_NORTH");
    const held = initial.charges.find((c) => c.finished === null)!;
    assert.equal(held.finished, null);
    assert.equal(held.meta.goalId, initial.item.id);
    assert.equal(held.meta.agentId, audit.board + "-audit");
    assert(initial.budget.reservedMicros > 0);
    const old = initial.events.find(
      (e) => e.type === "tool.result" && e.data.name === "test",
    )!.data.check;
    assert.equal(old.revision, revision(root));
    writeFileSync(join(root, "note.txt"), "independent edit");
    assert.notEqual(revision(root), old.revision);
    phase = "denied";
    cfg.trust(false);
    assert.match(await launch(["/continue"], id), /\/trust on/);
    cfg.trust(true);
    assert.match(
      await launch(["/team team", "/continue"], id, 0),
      /Budget exhausted/,
    );
    const disabled = await launch(["/continue"], id);
    assert.equal(packets.length, 6, disabled.slice(-1600));
    assert.match(disabled, /\/team team/);
    assert.deepEqual(inspect().charges, initial.charges);
    if (parallel) {
      const declined = await launch(
        ["/team team", "/continue"],
        id,
        undefined,
        true,
      );
      assert.match(declined, /PROMPT .*workspace/);
      assert.equal(packets.length, 6);
      assert.deepEqual(inspect().jobs, initial.jobs);
      assert.deepEqual(inspect().charges, initial.charges);
    }
    phase = "claim";
    const premature = await launch(["/team team", "/continue"], id);
    const refused = inspect();
    assert.equal(refused.item.state, "paused", premature.slice(-1400));
    assert.deepEqual(refused.jobs, initial.jobs);
    const proof = refused.events.findLast(
      (e) => e.type === "goal.updated",
    )!.data;
    assert.equal(proof.doneEvidence.at(-1).exitCode, 0);
    assert.equal(proof.doneEvidence.at(-1).revision, revision(root));
    assert.match(
      proof.verification.missing.join(" "),
      /Unfinished assignments/,
    );
    assert.equal(refused.budget.reservedMicros, initial.budget.reservedMicros);
    phase = "resume";
    const resumed = await launch(
      ["/cost reconcile " + held.id + " 120 10", "/team team", "/continue"],
      id,
    );
    const end = inspect();
    assert.equal(end.item.state, "completed", resumed.slice(-2000));
    assert.equal(end.id, id);
    assert.equal(end.item.id, initial.item.id);
    assert.deepEqual(end.jobs[0], route);
    const retried = end.jobs[1];
    assert.equal(retried.board, audit.board);
    assert.equal(retried.key, audit.key);
    assert.equal(retried.tries, 2);
    assert.equal(retried.state, "reported");
    assert.equal(retried.goalId, initial.item.id);
    assert.notEqual(retried.attempt, audit.attempt);
    assert.deepEqual(witness(), written);
    assert.equal(packets.filter((p) => p.model === "planner").length, 1);
    const calls = packets.filter((p) => p.model === "auditor");
    assert.equal(calls.length, 3);
    assert.match(JSON.stringify(calls[1]), /VERIFY_EXISTING/);
    if (parallel) assert.doesNotMatch(JSON.stringify(calls[1]), /ROUTE_NORTH/);
    else assert.match(JSON.stringify(calls[1]), /ROUTE_NORTH/);
    assert.match(calls[2].messages.at(-1)!.content, /North/);
    assert.equal(end.budget.reservedMicros, 0);
    assert.equal(end.budget.spentMicros, packets.length * 140);
    assert(end.charges.every((c) => c.meta.goalId === initial.item.id));
    const checks = end.item.receipt!.checks;
    assert.deepEqual(checks[0], { ...old, stale: true });
    assert.equal(checks.filter((c) => !c.stale).length, 1);
    assert.equal(checks.at(-1)?.revision, revision(root));
    for (const name of ["create_file", "team_plan", "team_retry"])
      assert.equal(
        end.events.filter(
          (e) => e.type === "tool.started" && e.data.name === name,
        ).length,
        1,
      );
  },
);
