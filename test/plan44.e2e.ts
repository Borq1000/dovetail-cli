import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";

test("F042 versioned planning, isolated worker and current consent after restart", async (t) => {
  const tmp = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt-plan-")),
  );
  const root = join(tmp, "repo"),
    home = join(tmp, "state");
  fs.mkdirSync(root);
  fs.mkdirSync(home, { mode: 0o700 });
  t.after(() =>
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }),
  );
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: tmp,
    TMP: tmp,
    DOVETAIL_HOME: home,
    USERPROFILE: home,
    HOME: home,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  execFileSync("git", ["init", "--template=", "-q"], {
    cwd: root,
    env,
    windowsHide: true,
  });
  const file = join(root, "marker.txt");
  fs.writeFileSync(file, "source-42");
  const seen: string[] = [],
    errors: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { messages, tools } = JSON.parse(raw);
      const names = tools.map((x: any) => x.function.name);
      const last = messages.at(-1);
      const continuing =
        last.role === "user" &&
        last.content.includes("Continue after rechecking");
      if (!continuing) assert.ok(names.includes("read_file"));
      for (const name of [
        "create_file",
        "edit_file",
        "run_process",
        "test",
        "start_process",
      ])
        assert.ok(!names.includes(name), name);
      const child = !continuing && raw.includes("CHILD_42");
      if (child) assert.doesNotMatch(raw, /PARENT_42/);
      const reading = last.role === "tool";
      if (reading) assert.match(last.content, /source-42/);
      seen.push(
        continuing
          ? "parent:continued"
          : (child ? "child" : "parent") + (reading ? ":answer" : ":read"),
      );
      const done = reading || continuing;
      const message = done
        ? {
            role: "assistant",
            content:
              (continuing ? "Revised" : child ? "Worker" : "Main") +
              " steps\n1. Update marker.\n2. Recheck.",
          }
        : {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                type: "function",
                id: "read42",
                function: {
                  name: "read_file",
                  arguments: JSON.stringify({ path: "marker.txt" }),
                },
              },
            ],
          };
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            { message, finish_reason: done ? "stop" : "tool_calls" },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
      );
    } catch (error) {
      errors.push(String(error).slice(0, 512));
      res.writeHead(400).end();
    }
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
    model: "local",
    protocol: "chat-completions",
    baseURL: "http://127.0.0.1:" + address.port,
    capabilities: {
      streaming: "no",
      tools: "yes",
      contextTokens: 65536,
      maxOutputTokens: 512,
    },
    tariff: { currency: "USD", input: 1, output: 1 },
  });
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const input = join(tmp, "input.mjs");
  // Only terminal input is scripted. The second fixture write races approval.
  fs.writeFileSync(
    input,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import {writeFileSync} from "node:fs";
    for (const stream of [process.stdin,process.stdout])
      Object.defineProperty(stream,"isTTY",{value:process.env.DT_TTY==="yes"});
    Terminal.prototype.write = function(text){console.log(text)};
    Terminal.prototype.run = async function(dispatch){
      for (const [command,action] of JSON.parse(process.env.DT_INPUT)){
        const ctl = new AbortController();
        const goalAnswers = ["", "", "yes", "no"];
        this.ask = async () => {
          console.log("PROMPT_42");
          if (action === "goal" || action === "goal-no-git") {
            if (action === "goal-no-git" && goalAnswers.length === 2) process.env.PATH = "";
            return goalAnswers.shift() ?? "no";
          }
          if (action === "change") writeFileSync("marker.txt","changed");
          if (action === "abort") ctl.abort();
          return action === "no" ? "no" : "yes";
        };
        await dispatch(command,ctl.signal);
      }
    };
  `,
  );
  const load = () => {
    const db = new Store(root, home);
    try {
      const session = db.resume();
      const events = db.events(session.id);
      return {
        session,
        events,
        versions: events.filter((e) => e.type === "plan.proposed"),
      };
    } finally {
      db.close();
    }
  };
  async function visit(steps: string[][], resume = true, tty = true) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(input).href,
        cli,
        ...(resume ? ["resume", "--last"] : ["--profile", "local"]),
        "--plain",
        "--permissions",
        "workspace",
      ],
      {
        cwd: root,
        env: {
          ...env,
          DT_INPUT: JSON.stringify(steps),
          DT_TTY: tty ? "yes" : "no",
        },
        timeout: 45000,
        windowsHide: true,
      },
    );
    assert.deepEqual(errors, []);
    return stdout;
  }
  const first = await visit(
    [["/plan PARENT_42"], ["/export leaked.json"], ["/run node --version"]],
    false,
  );
  const [parent] = load().versions;
  assert.ok(parent, first.slice(-1200));
  assert.match(parent.data.answer, /Main steps/);
  assert.match(first, /Permission required: run_process/);
  assert.ok(!fs.existsSync(join(root, "leaked.json")));
  const second = await visit([["/delegate plan CHILD_42"], ["/compact"]]);
  const [, child] = load().versions;
  assert.ok(child, second.slice(-1200));
  assert.match(child.data.answer, /Worker steps/);
  assert.equal(parent.data.revision, child.data.revision);
  assert.notEqual(child.data.agent, "main");
  assert.deepEqual(seen, [
    "parent:read",
    "parent:answer",
    "child:read",
    "child:answer",
  ]);
  const old = await visit([
    ["/plan --history"],
    ["/plan --show " + parent.seq],
    ["/plan --approve " + parent.seq],
  ]);
  assert.match(old, /Main steps/);
  assert.match(old, /CHILD_42/);
  assert.match(old, /PARENT_42/);
  assert.doesNotMatch(old, /PROMPT_42/);
  assert.equal(load().session.mode, "plan");
  const piped = await visit([["/build"]], true, false);
  assert.doesNotMatch(piped, /PROMPT_42/);
  assert.equal(load().session.mode, "plan");
  // The goal is already durable when the plan witness is checked. A Git
  // failure at that boundary must not hide the draft or enter build.
  const interrupted = await visit([["/goal Inspect marker again", "goal-no-git"]]);
  assert.match(interrupted, /Git unavailable/);
  const draft = load();
  const saved = draft.events.findLast(e => e.type === "task.queue" && e.data.objective === "Inspect marker again");
  assert.ok(saved && saved.data.state === "queued");
  assert.ok(interrupted.includes("Saved draft • /tasks start " + saved.data.id), interrupted.slice(-640));
  assert.equal(draft.session.mode, "plan");
  assert.equal(seen.length, 4);
  const declined = await visit([
    ["/build unexpected task", "no"],
    ["/plan --approve " + child.seq, "abort"],
    ["/goal Update the marker", "goal"],
  ]);
  assert.match(declined, /Worker steps/);
  assert.match(declined, /Saved draft/);
  assert.equal(load().session.mode, "plan");
  await visit([["/build", "change"]]);
  assert.equal(load().session.mode, "plan");
  const stale = await visit([["/ask"], ["/build"]]);
  assert.doesNotMatch(stale, /PROMPT_42/);
  assert.equal(load().session.mode, "ask");
  fs.writeFileSync(file, "source-42");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, windowsHide: true });
  git("add", "--", "marker.txt");
  const staged = await visit([["/plan --approve " + child.seq]]);
  assert.doesNotMatch(staged, /PROMPT_42/);
  assert.equal(load().session.mode, "ask");
  git("rm", "--cached", "--", "marker.txt");
  const accepted = await visit([["/plan --approve " + child.seq]]);
  assert.match(accepted, /Worker steps/);
  const { session, events } = load();
  assert.equal(session.mode, "build");
  assert.deepEqual(
    events.filter((e) => e.type === "plan.approved").map((e) => e.data.version),
    [child.seq],
  );
  assert.equal(seen.length, 4);
  assert.deepEqual(fs.readdirSync(root).sort(), [".git", "marker.txt"]);
  assert.equal(fs.readFileSync(file, "utf8"), "source-42");

  // Continue the previous main planner after approval. Its fresh response
  // must be reviewed independently, even across a CLI restart.
  const continued = await visit([["/continue"], ["/plan --show"]]);
  const replanned = load();
  assert.equal(replanned.session.id, session.id);
  assert.equal(replanned.versions.length, 3, continued.slice(-1200));
  assert.equal(replanned.session.mode, "plan");
  assert.match(replanned.versions[2].data.answer, /Revised steps/);
  assert.deepEqual(seen.slice(4), ["parent:continued"]);
  fs.writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      custom: { read: "deny", write: "allow", process: "allow" },
    }),
  );
  const guarded = await visit([
    ["/permissions custom"],
    ["/plan --approve " + replanned.versions[2].seq],
    ["/permissions workspace"],
    ["/tasks next"],
    ["/goal resume"],
    ["/delegate build CHANGE_MARKER"],
    ["/permissions ask"],
    ["/delegate build CHANGE_MARKER"],
    ["/build", "no"],
  ]);
  assert.match(guarded, /Read blocked by custom policy/);
  assert.equal(guarded.match(/PROMPT_42/g)?.length, 1);
  assert.equal(
    guarded.match(/\/build required/g)?.length,
    2,
    guarded.slice(-1200),
  );
  assert.equal(
    guarded.match(/\/build \+ \/permissions ask or workspace required/g)?.length,
    2,
    guarded.slice(-1200),
  );
  assert.ok(guarded.includes("Plan #" + replanned.versions[2].seq + " •"));
  assert.match(guarded, /Revised steps/);
  assert.equal(load().session.mode, "plan");
  assert.equal(seen.length, 5);
  assert.equal(fs.readFileSync(file, "utf8"), "source-42");

  const cancelled = await visit([
    ["/delegate plan REPLACE_42", "no"],
    ["/build"],
  ]);
  assert.match(cancelled, /Incomplete plan/);
  assert.equal(load().session.mode, "plan");
  assert.equal(seen.length, 5);

  const skill = join(home, "skills", "opal");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: opal\ndescription: validate csv\n---\nGuide: {{args}}",
  );
  const aborted = await visit([
    ["/plan validate csv", "abort"],
    ["/plan --show"],
  ]);
  assert.match(aborted, /user:opal/);
  const attempt = load().events.findLast((e) => e.type === "plan.started");
  assert.equal(attempt?.data.objective, "validate csv");
  assert.equal(seen.length, 5);
});
