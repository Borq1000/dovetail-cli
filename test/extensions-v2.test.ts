import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { run } from "../src/runner.js";
import {
  fireHook,
  attachHooks,
  hookCommand,
  events,
  inheritHooks,
} from "../src/extensions/hooks.js";
import { catalog, assignedSkills, template } from "../src/extensions/index.js";
function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-ext-")));
  const home = join(base, "home"),
    root = join(base, "root");
  mkdirSync(root);
  const db = new Store(root, home);
  const config = new Config(home, root);
  config.trust(true);
  const s = db.create("demo", "build");
  const put = (name: string, text: string) => {
    const path = join(root, ".agents", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const broker = new Broker(config, db, s.id, async () => true, "workspace");
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  return { home, root, db, config, s, put, broker };
}
test("F133–138 front matter, description matching, references and changed resources", async (t) => {
  const { home, root, put } = fixture(t);
  put(
    "skills/audit/SKILL.md",
    "---\nname: audit\ndescription: Check CSV imports\n---\nAudit {{args}}",
  );
  put(
    "skills/audit/manifest.json",
    JSON.stringify({ version: 1, resources: ["references/spec.md"] }),
  );
  put("skills/audit/references/spec.md", "delimiter=,");
  assert.equal(catalog(home, root, "skills", "csv")[0].name, "project:audit");
  const body = await assignedSkills(
    home,
    root,
    ["project:audit"],
    async () => true,
  );
  assert.ok(body.includes("delimiter=,"));
  assert.doesNotMatch(body, /description:|name: audit/);
  await assert.rejects(
    assignedSkills(home, root, ["project:audit"], async () => false),
  );
  await assert.rejects(
    template(home, root, "skills", "audit", async () => {
      put("skills/audit/references/spec.md", "changed");
      return true;
    }),
    /changed/,
  );
  put(
    "skills/audit/manifest.json",
    JSON.stringify({ version: 1, resources: ["../escape"] }),
  );
  await assert.rejects(
    template(home, root, "skills", "audit", async () => true),
  );
});
test("F138 approving another skill must not validate a stale reference from the first", async (t) => {
  const { home, root, put } = fixture(t);
  put("skills/one/SKILL.md", "First");
  put(
    "skills/one/manifest.json",
    '{"version":1,"resources":["references/guide.md"]}',
  );
  put("skills/one/references/guide.md", "Guide v1");
  put("skills/two/SKILL.md", "Second");
  const names = ["project:one", "project:two"];
  const previews: string[] = [];
  await assert.rejects(
    assignedSkills(home, root, names, async (text) => {
      previews.push(text);
      if (previews.length === 2)
        put("skills/one/references/guide.md", "Guide v2");
      return true;
    }),
    /changed during approval/,
  );
  assert.match(previews[0], /Guide v1/);
  assert.match(previews[1], /Second/);
  const retry = await assignedSkills(home, root, names, async () => true);
  assert.match(retry, /Guide v2[\s\S]*Second/);
  assert.doesNotMatch(retry, /Guide v1/);
});

test("F137 user scripts remain bound to the reviewed file through broker launch", async (t) => {
  const { home, s, broker } = fixture(t);
  const skill = join(home, "skills", "sample");
  const script = join(skill, "scripts", "check.js");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "sample");
  const code = "console.log('old')";
  writeFileSync(script, code);
  let dispatched = false;
  broker.execute = async (call, mode, signal, waiting, isolated, current) => {
    assert.equal(isolated, true);
    assert.deepEqual(call.arguments.argv, ["-e", code]);
    assert.equal(current?.(), true);
    writeFileSync(script, "console.log('new')");
    if (current?.() === false) throw Error("Script changed");
    dispatched = true;
    return { ok: true, content: "started" };
  };
  const run = () =>
    skillScript(broker, s, "user:sample check.js", AbortSignal.timeout(10000));
  await assert.rejects(run(), /Script changed/);
  assert.equal(dispatched, false);
  broker.approve = async () => {
    writeFileSync(script, code);
    return true;
  };
  await assert.rejects(run(), /Script changed/);
});
test("F144–155 hooks are opt-in, immutable after consent, gate prompt/tool/child, never emit raw payload", async (t) => {
  const { db, s, config, put, broker } = fixture(t);
  const policy = JSON.stringify({
    version: 1,
    rules: [
      ...events.map((event) => ({ event, action: "log" })),
      { event: "UserPromptSubmit", action: "deny", contains: "private-marker" },
      { event: "PreToolUse", action: "deny", tool: "create_file" },
    ],
  });
  put("hooks.json", policy);
  attachHooks(config, db, s.id);
  fireHook(db, s.id, "UserPromptSubmit", { prompt: "private-marker" });
  await hookCommand(broker, "enable project");
  put("hooks.json", '{"version":1,"rules":[]}');
  const task = "private-marker text";
  await assert.rejects(
    run({
      broker,
      profileId: "demo",
      mode: "build",
      task,
      signal: new AbortController().signal,
      emit: (k, d) => db.append(s.id, k, d),
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 1000 },
      context: "",
    }),
    /hook/i,
  );
  await assert.rejects(
    broker.execute(
      {
        name: "create_file",
        id: "a",
        arguments: { path: "a.txt", content: "x" },
      },
      "build",
      new AbortController().signal,
    ),
    /hook/i,
  );
  const child = new Store(config.root, ":memory:");
  try {
    const id = child.create("demo").id;
    inheritHooks(db, s.id, child, id);
    assert.throws(
      () => fireHook(child, id, "PreToolUse", { tool: "create_file" }),
      /hook/i,
    );
  } finally {
    child.close();
  }
  for (const event of events)
    if (event === "TaskCompleted")
      assert.throws(() => fireHook(db, s.id, event, {}), /verified completion/);
    else fireHook(db, s.id, event, {});
  const logs = db.events(s.id).filter((e) => e.type === "hook.event");
  assert.deepEqual(
    new Set(logs.map((e) => e.data.event)),
    new Set(events.filter((e) => e !== "TaskCompleted")),
  );
  assert.doesNotMatch(db.export(s.id), /private-marker/);
  await hookCommand(broker, "off");
  fireHook(db, s.id, "UserPromptSubmit", { prompt: "private-marker" });
});

import { workflowCommand, plan } from "../src/extensions/workflow.js";
import { author, skillScript } from "../src/extensions/manage.js";
import { GoalQueue } from "../src/queue.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("F133–140 authoring, protected paths, local commands and isolated script restriction", async (t) => {
  const { home, root, put, s, broker } = fixture(t);
  const signal = new AbortController().signal;
  const save = (op: string, name: string, value: string) =>
    author(broker, s, "skills", op, name, async () => value, signal);
  await save("create", "user:hello", "first");
  await save("edit", "user:hello", "second");
  await save("create", "project:hello", "third");
  await save("edit", "project:hello", "fourth");
  assert.match(
    await assignedSkills(home, root, ["user:hello"], async () => true),
    /second/,
  );
  assert.match(
    await assignedSkills(home, root, ["project:hello"], async () => true),
    /fourth/,
  );
  await assert.rejects(save("create", "project:../escape", "invalid"));
  await assert.rejects(
    author(
      broker,
      s,
      "commands",
      "create",
      "project:exit",
      async () => "bad",
      signal,
    ),
  );
  broker.approve = async () => false;
  put("skills/hello/scripts/run.py", "print('ok')");
  await assert.rejects(
    skillScript(broker, s, "project:hello run.py", signal),
    /denied/,
  );
  await assert.rejects(
    skillScript(broker, s, "project:hello ..\\run.py", signal),
  );
  symlinkSync(
    home,
    join(root, ".agents", "skills", "hello", "references"),
    "junction",
  );
  put(
    "skills/hello/manifest.json",
    JSON.stringify({ version: 1, resources: ["references/spec.md"] }),
  );
  writeFileSync(join(home, "spec.md"), "hidden");
  await assert.rejects(
    assignedSkills(home, root, ["project:hello"], async () => true),
  );
});
test("F055 skill scripts respect denied tools and exact commands before requesting consent", async (t) => {
  const { home, root, s, put, broker } = fixture(t);
  const settings = join(home, "settings.json");
  let prompted = 0;
  broker.approve = async () => {
    prompted++;
    return false;
  };
  const run = () =>
    skillScript(
      broker,
      s,
      "project:sample check.js",
      AbortSignal.timeout(10000),
    );
  writeFileSync(settings, JSON.stringify({ processRules: [] }));
  broker.config = new Config(home, root);
  await assert.rejects(run, /processRules/);
  const command = {
    tool: "run_process",
    decision: "allow",
    executable: "node",
    argv: ["-e", "console.log(1)"],
  };
  writeFileSync(settings, JSON.stringify({ processRules: [command] }));
  broker.config = new Config(home, root);
  put("skills/sample/SKILL.md", "sample");
  put("skills/sample/scripts/check.js", "console.log(2)");
  await assert.rejects(run, /processRules/);
  assert.equal(prompted, 0);
  put("skills/sample/scripts/check.js", "console.log(1)");
  await assert.rejects(run, /Script denied/);
  assert.equal(prompted, 1);
});

test("F143 workflows order dependency graphs, preserve approved stages and stop on failed checks", async (t) => {
  const { db, s, put, broker } = fixture(t);
  const q = new GoalQueue(db, s.id, () => true);
  const steps = [
    { id: "check", objective: "test", after: ["create"], checks: ["npm test"] },
    {
      id: "create",
      objective: "create {{args}}",
      checks: ["file:test.txt=ok"],
    },
  ];
  const text = JSON.stringify({ version: 1, steps });
  const ordered = plan(text, "test.txt");
  assert.deepEqual(
    ordered.map((s) => s.id),
    ["create", "check"],
  );
  assert.equal(ordered[0].objective, "create test.txt");
  assert.throws(
    () =>
      plan(
        JSON.stringify({
          version: 1,
          steps: [{ ...steps[1], after: ["create"] }],
        }),
        "",
      ),
    /cyclic/,
  );
  put("workflows/sample.json", text);
  const run = (arg: string) =>
    workflowCommand(broker, arg, q, async (item) => {
      q.command("start " + item.id);
      q.finish(item.id, false);
    });
  const active = (await run("start project:sample test.txt")) as {
    workflowId: string;
  };
  put("workflows/sample.json", "invalid");
  await run("next " + active.workflowId);
  assert.equal(q.list().length, 1);
  assert.equal(q.list()[0].state, "paused");
  await assert.rejects(run("next " + active.workflowId), /Blocked/);
  assert.equal(q.list().length, 1);
  db.transfer(s.id, "other", "");
  await assert.rejects(run("next " + active.workflowId));
});
test("F145–155 headless policy persists across a new process and rejects before any prompt storage", async (t) => {
  const { home, root, put, broker } = fixture(t);
  put(
    "hooks.json",
    JSON.stringify({
      version: 1,
      rules: [
        { event: "UserPromptSubmit", action: "deny", contains: "do-not-send" },
        { event: "SessionStart", action: "log" },
        { event: "SessionEnd", action: "log" },
        { event: "Stop", action: "enqueue", message: "Review the run" },
      ],
    }),
  );
  await hookCommand(broker, "enable project");
  const out = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../src/cli.js", import.meta.url)),
      "exec",
      "--permissions",
      "read-only",
      "--mode",
      "plan",
      "--json",
      "do-not-send",
    ],
    {
      cwd: root,
      env: { ...process.env, DOVETAIL_HOME: home },
      timeout: 30000,
      encoding: "utf8",
    },
  );
  assert.equal(out.status, 3, out.stdout + out.stderr);
  const db = new Store(root, home);
  try {
    const active = db.list().find((s) => s.id !== broker.id)!;
    const events = db.events(active.id);
    assert.deepEqual(
      events.filter((e) => e.type === "hook.event").map((e) => e.data.event),
      ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"],
    );
    assert.doesNotMatch(db.export(active.id), /do-not-send/);
    assert.equal(
      new GoalQueue(db, active.id).list()[0].objective,
      "Review the run",
    );
  } finally {
    db.close();
  }
});

test(
  "F137 an explicitly approved local Skill script runs through the isolated process executor",
  { skip: !process.env.DOVETAIL_SKILL_PYTHON_TEST },
  async (t) => {
    const { s, broker, put } = fixture(t);
    put("skills/sample/SKILL.md", "sample");
    put("skills/sample/scripts/check.py", "print('verified skill 42')");
    const reply = await skillScript(
      broker,
      s,
      "project:sample check.py",
      new AbortController().signal,
    );
    assert.equal(reply.ok, true, reply.content);
    assert.match(reply.content, /verified skill 42/);
  },
);
test("F144 hooks reject active code, preserve prior rules after failed approval and report compact events", async (t) => {
  const { db, s, config, broker, put } = fixture(t);
  put(
    "hooks.json",
    JSON.stringify({
      version: 1,
      rules: [
        { event: "PreCompact", action: "log" },
        { event: "PostCompact", action: "log" },
      ],
    }),
  );
  await hookCommand(broker, "enable project");
  put(
    "hooks.json",
    JSON.stringify({
      version: 1,
      rules: [{ event: "PreCompact", action: "exec", argv: ["node"] }],
    }),
  );
  await assert.rejects(hookCommand(broker, "enable project"), /Invalid hook/);
  db.append(s.id, "message.user", { content: "Keep" });
  db.append(s.id, "tool.result", {
    name: "read_file",
    ok: true,
    content: "x".repeat(9000),
  });
  db.compact(s.id);
  assert.deepEqual(
    db
      .events(s.id)
      .filter((e) => e.type === "hook.event")
      .map((e) => e.data.event),
    ["PreCompact", "PostCompact"],
  );
  put(
    "hooks.json",
    JSON.stringify({
      version: 1,
      rules: [{ event: "PreCompact", action: "deny" }],
    }),
  );
  broker.approve = async () => {
    put("hooks.json", "{}");
    return true;
  };
  await assert.rejects(hookCommand(broker, "enable project"), /changed/);
  attachHooks(config, db, s.id);
  fireHook(db, s.id, "PreCompact");
});

import { runAgent, demoTool } from "../src/core/index.js";
import { revision } from "../src/evidence.js";
test("F143 F154 real queue receipts and workflow invalidation after editing an earlier output", async (t) => {
  const { db, s, root, put, broker } = fixture(t);
  const q = new GoalQueue(db, s.id, () => true);
  put(
    "hooks.json",
    JSON.stringify({
      version: 1,
      rules: [{ event: "TaskCompleted", action: "log" }],
    }),
  );
  await hookCommand(broker, "enable project");
  put(
    "workflows/sample.json",
    JSON.stringify({
      version: 1,
      steps: ["a", "b"].map((id, i) => ({
        id,
        after: i ? ["a"] : [],
        objective: "Create " + id + ".txt",
        checks: ["file:" + id + ".txt=ok"],
      })),
    }),
  );
  const run = (arg: string) =>
    workflowCommand(broker, arg, q, async (item) => {
      q.command("start " + item.id);
      writeFileSync(join(root, item.objective.split(" ")[1]), "ok");
      let step = 0;
      const out = await runAgent({
        mode: "build",
        task: item.objective,
        goal: {
          objective: item.objective,
          acceptanceChecks: item.acceptanceChecks,
          queueId: item.id,
        },
        currentRevision: () => revision(root),
        verificationRoot: () => root,
        signal: new AbortController().signal,
        tools: [{ ...demoTool, name: "test" }],
        verifyObjective: true,
        emit: (type, data) => db.append(s.id, type, data),
        adapter: {
          async *generate() {
            if (!step++)
              yield {
                type: "tool.complete",
                call: { id: "t", name: "test", arguments: {} },
              };
            else yield { type: "text.delta", text: "Done" };
            yield { type: "completed" };
          },
        },
        execute: async () => ({
          ok: true,
          content: "smoke",
          check: {
            command: "node --test smoke",
            exitCode: 0,
            revision: revision(root),
            summary: "smoke",
          },
        }),
      });
      assert.equal(q.finish(item.id, out).state, "completed", out.next);
    });
  const { workflowId } = (await run("start project:sample")) as {
    workflowId: string;
  };
  await run("next " + workflowId);
  await run("next " + workflowId);
  const receipt = (await run("next " + workflowId)) as { status: string };
  assert.equal(receipt.status, "completed");
  assert.equal(
    db
      .events(s.id)
      .filter(
        (e) => e.type === "hook.event" && e.data.event === "TaskCompleted",
      ).length,
    2,
  );
  writeFileSync(join(root, "a.txt"), "wrong");
  await assert.rejects(run("next " + workflowId), /Blocked/);
});

test("F133 project edit binds approval to content and policy, respects hooks", async (t) => {
  const { put, config, db, s, broker, root, home } = fixture(t);
  const file = "skills/hello/SKILL.md";
  put(file, "initial");
  const save = () =>
    author(
      broker,
      s,
      "skills",
      "edit",
      "project:hello",
      async () => "changed",
      new AbortController().signal,
    );
  broker.approve = async () => false;
  await assert.rejects(save(), /declined/);
  broker.approve = async () => {
    put(file, "concurrent");
    return true;
  };
  await assert.rejects(save(), /Extension changed/);
  broker.approve = async () => {
    broker.permission = "read-only";
    return true;
  };
  await assert.rejects(save(), /permission changed/);
  broker.permission = "workspace";
  broker.approve = async () => true;
  put(
    "hooks.json",
    JSON.stringify({
      version: 1,
      rules: [{ event: "PreToolUse", tool: "replace_text", action: "deny" }],
    }),
  );
  attachHooks(config, db, s.id);
  await hookCommand(broker, "enable project");
  await assert.rejects(save(), /hook/i);
  assert.match(
    await assignedSkills(home, root, ["project:hello"], async () => true),
    /concurrent/,
  );
});
