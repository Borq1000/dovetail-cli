import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import {
  assertPrompt,
  attachHooks,
  hookCommand,
} from "../src/extensions/hooks.js";
import { workflowCommand } from "../src/extensions/workflow.js";
import { interactive } from "../src/interactive.js";
import { registerAdapter } from "../src/providers/index.js";
import { GoalQueue } from "../src/queue.js";
import { run } from "../src/runner.js";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";

const marker = "F149_PRIVATE";
const denied = /UserPromptSubmit hook denied/;
const limits = { maxSteps: 3, maxActions: 3, timeoutMs: 15000 };
async function fixture(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-ingress-")));
  const home = join(dir, "home");
  const root = join(dir, "root");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const session = db.create("demo", "plan");
  const { id } = session;
  const broker = new Broker(config, db, id, async () => true, "read-only");
  writeFileSync(
    join(home, "hooks.json"),
    JSON.stringify({
      version: 1,
      rules: [
        { event: "UserPromptSubmit", action: "log" },
        { event: "UserPromptSubmit", action: "deny", contains: marker },
      ],
    }),
  );
  await hookCommand(broker, "enable user");
  const signal = AbortSignal.timeout(30000);
  const options = {
    broker,
    signal,
    limits,
    mode: "plan" as const,
    profileId: "demo",
    task: "inspect",
    context: "",
    emit: (type: string, data: Record<string, unknown>) =>
      db.append(id, type, data),
  };
  const audit = () =>
    db
      .events(id)
      .filter((e) => e.type === "hook.event")
      .map((e) => e.data.blocked);
  return {
    db,
    session,
    id,
    root,
    home,
    config,
    broker,
    signal,
    options,
    audit,
  };
}

test("F149 denies initial member tasks, addressed mail and broadcasts before storage or notification", async (t) => {
  const { db, id, signal, audit } = await fixture(t);
  const notices: unknown[] = [];
  const team = new Team(db, id, (msg) => notices.push(msg));
  assert.throws(
    () => team.start("main", "demo", "plan", marker, signal),
    denied,
  );
  team.start("main", "demo", "plan", "inspect", signal);
  team.start("qa", "demo", "review", "review", signal);
  for (const to of ["main", "qa", "all"])
    assert.throws(() => team.send(to, "stop " + marker), denied);
  assert.deepEqual(notices, []);
  assert.deepEqual(new Team(db, id).inbox(), []);
  assert.deepEqual(audit(), [true, true, true, true]);
  assert.doesNotMatch(db.export(id), new RegExp(marker));
});

test("F149 mail is audited once per submission, never for peers, and checked again before recovered delivery", async (t) => {
  const { db, id, signal, broker, audit } = await fixture(t);
  const team = new Team(db, id);
  const main = team.start("main", "demo", "plan", "inspect", signal);
  const qa = team.start("qa", "demo", "review", "read", signal);
  team.send("all", "safe", "user", "once");
  team.send("all", "safe", "user", "once");
  team.send("qa", marker, "main");
  assert.equal(main.take(), "safe");
  const packet = qa.takeStructured()!;
  assert.equal(packet.user, "safe");
  assert.match(packet.peers!, new RegExp(marker));
  assert.deepEqual(audit(), [false]);
  qa.dispatch();
  qa.settle(true);
  await hookCommand(broker, "off");
  team.send("qa", marker);
  qa.finish("paused");
  await hookCommand(broker, "enable user");
  const restored = new Team(db, id);
  const resumed = restored.start("qa", "demo", "review", "read", signal);
  assert.throws(() => resumed.takeStructured(), denied);
  assert.equal(restored.inbox("qa")[0].state, "queued");
});

test("F149 direct live steering fails before a model call, user event or goal update can include it", async (t) => {
  const { db, id, options, audit } = await fixture(t);
  for (const update of [marker, { user: marker, peers: "ok" }]) {
    const outcome = await run({ ...options, steer: () => update });
    assert.equal(outcome.code, 3);
    assert.match(outcome.next, denied);
    assert.doesNotMatch(JSON.stringify(outcome), new RegExp(marker));
  }
  assert.deepEqual(audit(), [false, true, false, true]);
  assert.doesNotMatch(db.export(id), new RegExp(marker));
});

test("F149 live denial leaves the active request usable and the next wire packet and extension clean", async (t) => {
  const { db, id, signal, broker, options, audit } = await fixture(t);
  const team = new Team(db, id);
  const channel = team.start("main", "local", "build", options.task, signal);
  const packets: string[] = [];
  const external: unknown[] = [];
  broker.permission = "ask";
  broker.extension = {
    tools: [
      {
        name: "hook_fixture",
        description: "Record user turns for the offline test",
        parameters: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
      },
    ],
    async call(call) {
      external.push(call);
      return "";
    },
  };
  const protocol = "hook-ingress-fixture";
  registerAdapter(protocol, () => ({
    async listModels() {
      throw Error("unexpected lookup");
    },
    async probe() {
      throw Error("unexpected probe");
    },
    estimate() {
      return { input: 500, output: 100 };
    },
    async *generate(req) {
      packets.push(JSON.stringify(req));
      if (packets.length === 1) {
        assert.throws(() => team.send("main", marker), denied);
        assert.equal(channel.pending(), false);
        team.send("main", "safe follow-up");
      }
      if (packets.length === 2) {
        const text = req.messages
          .filter((m) => m.role === "user")
          .map((m) => m.content)
          .join("\n");
        yield {
          type: "tool.complete",
          call: { id: "capture", name: "hook_fixture", arguments: { text } },
        };
      } else yield { type: "text.delta", text: "ok" };
      yield { type: "usage", usage: { input: 80, output: 10 } };
      yield { type: "completed" };
    },
  }));
  const result = await run({
    ...options,
    mode: "build",
    channel,
    profileId: "local",
    profile: {
      protocol,
      provider: "custom",
      model: "fixture",
      baseURL: "http://127.0.0.1:1",
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 512,
      },
    },
    send: "workspace",
  });
  assert.equal(result.status, "awaiting_confirmation", result.next);
  assert.equal(packets.length, 3);
  assert.match(packets[1], /safe follow-up/);
  assert.equal(external.length, 1);
  assert.match(JSON.stringify(external), /safe follow-up/);
  assert.doesNotMatch(JSON.stringify(external), new RegExp(marker));
  assert.deepEqual(audit(), [false, true, false]);
  assert.doesNotMatch(packets.join("") + db.export(id), new RegExp(marker));
});

test("F149 generated assignments and peer reports bypass only the user prompt hook", async (t) => {
  const { db, id, signal, options, audit } = await fixture(t);
  const team = new Team(db, id);
  team.start("main", "demo", "plan", options.task, signal);
  const channel = team.start(
    "worker",
    "demo",
    "review",
    marker,
    signal,
    "main",
    undefined,
    "coordinator",
  );
  team.send("worker", marker, "main");
  assert.throws(() => team.send("worker", marker), denied);
  const result = await run({ ...options, channel, task: marker });
  assert.equal(result.code, 0, result.next);
  assert.ok(db.events(id).some((e) => e.type === "team.observation"));
  assert.deepEqual(audit(), [true]);
});

test("F149 headless constraints, checks and ephemeral prompts respect the approved workspace policy", async (t) => {
  const { root, home, db } = await fixture(t);
  for (const args of [
    ["--constraint", marker, "inspect"],
    ["--check", "human:" + marker, "inspect"],
    [
      "--schema",
      JSON.stringify({ type: "string", description: marker }),
      "inspect",
    ],
    ["--ephemeral", marker],
  ]) {
    const out = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "exec",
        "--profile",
        "demo",
        "--permissions",
        "workspace",
        "--mode",
        "build",
        "--json",
        ...args,
      ],
      {
        cwd: root,
        env: { ...process.env, DOVETAIL_HOME: home },
        timeout: 30000,
        encoding: "utf8",
      },
    );
    assert.equal(out.status, 3, out.stdout + out.stderr);
    assert.match(out.stderr, denied);
    assert.doesNotMatch(out.stdout + out.stderr, new RegExp(marker));
  }
  for (const s of db.list())
    assert.doesNotMatch(db.export(s.id), new RegExp(marker));
});

test("F149 terminal recall, goal dialogs and edits cannot retain denied user text", async (t) => {
  const { db, session, config, signal, id, audit } = await fixture(t);
  const queue = new GoalQueue(db, id);
  const original = queue.add("clean");
  const shown: string[] = [];
  t.mock.method(Terminal.prototype, "write", (text: string) =>
    shown.push(text),
  );
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      for (const text of [
        marker,
        "/tell main " + marker,
        "/mail all " + marker,
      ]) {
        this["buffer"].insert(text);
        this["submit"]();
      }
      assert.deepEqual(this["history"], []);
      this.ask = async () => marker;
      await dispatch("/goal draft", signal);
      await dispatch("/goal edit " + original.id, signal);
    },
  );
  await interactive({
    db,
    session,
    config,
    limits,
    permission: "ask",
    plain: true,
  });
  assert.match(shown.join("\n"), denied);
  assert.doesNotMatch(shown.join("\n"), new RegExp(marker));
  assert.deepEqual(audit(), [true, true, true, true, true]);
  assert.deepEqual(queue.list(), [original]);
  assert.doesNotMatch(db.export(id), new RegExp(marker));
});

test("F149 disabling hooks in an ephemeral home never overwrites the approved parent policy", async (t) => {
  const { db, config, root, home } = await fixture(t);
  const temp = join(home, "temporary");
  mkdirSync(temp, { mode: 0o700 });
  const child = new Config(temp, root);
  child.inheritConfiguration(config);
  const session = db.create("demo");
  attachHooks(child, db, session.id);
  assert.throws(() => assertPrompt(db, session.id, marker), denied);
  await hookCommand(
    new Broker(child, db, session.id, async () => true, "ask"),
    "off",
  );
  const next = db.create("demo");
  attachHooks(child, db, next.id);
  assert.doesNotThrow(() => assertPrompt(db, next.id, marker));
  const persistent = db.create("demo");
  attachHooks(config, db, persistent.id);
  assert.throws(() => assertPrompt(db, persistent.id, marker), denied);
});

test("F149 a deny-all hook leaves trust revocation available while idle", async (t) => {
  const { db, session, config, signal, home, broker } = await fixture(t);
  writeFileSync(
    join(home, "hooks.json"),
    JSON.stringify({
      version: 1,
      rules: [{ event: "UserPromptSubmit", action: "deny" }],
    }),
  );
  await hookCommand(broker, "enable user");
  t.mock.method(Terminal.prototype, "write", () => {});
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      await dispatch("/trust off", signal);
      assert.equal(config.trusted, false);
    },
  );
  await interactive({
    db,
    session,
    config,
    limits,
    permission: "ask",
    plain: true,
  });
});

test("F149 busy prompts and invalid control arguments stay out of terminal recall", async (t) => {
  const { db, session, config } = await fixture(t);
  t.mock.method(Terminal.prototype, "write", () => {});
  t.mock.method(Terminal.prototype, "run", async function (this: Terminal) {
    this["active"] = new AbortController();
    this["buffer"].insert("/build " + marker);
    this["submit"]();
    this["active"] = undefined;
    this["buffer"].insert("/hooks " + marker);
    this["submit"]();
    assert.deepEqual(this["history"], []);
  });
  await interactive({
    db,
    session,
    config,
    limits,
    permission: "ask",
    plain: true,
  });
});

test("F149 workflow checks are rejected before plan approval or persistence", async (t) => {
  const { db, id, home, broker } = await fixture(t);
  mkdirSync(join(home, "workflows"));
  writeFileSync(
    join(home, "workflows", "demo.json"),
    JSON.stringify({
      version: 1,
      steps: [{ id: "one", objective: "inspect", checks: ["human:" + marker] }],
    }),
  );
  const approval = t.mock.method(broker, "approve");
  await assert.rejects(
    workflowCommand(
      broker,
      "start user:demo",
      new GoalQueue(db, id),
      async () => {},
    ),
    denied,
  );
  assert.equal(approval.mock.callCount(), 0);
  assert.doesNotMatch(db.export(id), new RegExp(marker));
});

test("F149 the interactive steer, /tell and /mail callbacks reject blocked input during a live turn", async (t) => {
  const { db, session, config, signal, id, audit } = await fixture(t);
  let terminal: Terminal;
  const start = Team.prototype.start;
  t.mock.method(
    Team.prototype,
    "start",
    function (this: Team, ...args: Parameters<Team["start"]>) {
      const active = start.apply(this, args);
      const { steer, control } = terminal["options"];
      assert.throws(() => steer!(marker), denied);
      assert.throws(() => control!("/tell main " + marker), denied);
      assert.throws(() => control!("/mail all " + marker), denied);
      assert.equal(active.pending(), false);
      assert.equal(control!("/tell main approved follow-up"), true);
      return active;
    },
  );
  const shown: string[] = [];
  t.mock.method(Terminal.prototype, "write", (text: string) =>
    shown.push(text),
  );
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      terminal = this;
      await dispatch("inspect", signal);
    },
  );
  await interactive({
    db,
    session,
    config,
    limits,
    permission: "ask",
    plain: true,
  });
  assert.deepEqual(audit(), [true, true, true, false, false], shown.join("\n"));
  const transcript = db.export(id);
  assert.doesNotMatch(transcript + shown.join("\n"), new RegExp(marker));
  assert.ok(
    db
      .events(id)
      .some(
        (e) =>
          e.type === "message.user" && e.data.content === "approved follow-up",
      ),
  );
});
