import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import {
  attachHooks,
  fireHook,
  hookCommand,
  inheritHooks,
} from "../src/extensions/hooks.js";
import { author } from "../src/extensions/manage.js";
import { GoalQueue } from "../src/queue.js";
import { Store } from "../src/store/index.js";

const marker = "PRIVATE_PAYLOAD_148";
const log = { event: "PostToolUse", action: "log" };
const enqueue = { ...log, action: "enqueue", message: "Review tool output" };
const pre = { event: "PreToolUse", action: "log" };
const create = {
  id: "shared",
  name: "create_file",
  arguments: { path: "proof.txt", content: marker },
};

function fixture(t: TestContext, ...rules: object[]) {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-hooks48-")));
  const home = join(tmp, "home"),
    root = join(tmp, "root");
  mkdirSync(join(root, ".agents"), { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(
    join(root, ".agents", "hooks.json"),
    JSON.stringify({ version: 1, rules }),
  );
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const session = db.create("demo", "build");
  const { id } = session;
  const broker = new Broker(
    config,
    db,
    id,
    async () => true,
    "workspace",
    true,
  );
  const signal = AbortSignal.timeout(30000);
  const sql = (statement: string) => {
    const connection = new DatabaseSync(join(home, "history.sqlite"));
    try {
      connection.exec(statement);
    } finally {
      connection.close();
    }
  };
  t.after(() => {
    broker.db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  return { id, db, config, home, root, session, broker, signal, sql };
}

test("F144 consent, replay after SQLite reopen and cancellation, and persistent off", async (t) => {
  const { id, db, root, home, config, broker, signal } = fixture(t, enqueue);
  const read = {
    id: "duplicate",
    name: "read_file",
    arguments: { path: "note.txt" },
  };
  writeFileSync(join(root, "note.txt"), marker);
  const execute = () => broker.execute(read, "build", signal);
  attachHooks(config, db, id);
  await execute();
  broker.approve = async () => false;
  await assert.rejects(hookCommand(broker, "enable project"), /not approved/);
  await execute();
  assert.deepEqual(db.hookEvents(id), []);
  broker.approve = async () => true;
  await hookCommand(broker, "enable project");
  await execute();
  const [delivery] = db.hookEvents(id);
  const queue = new GoalQueue(db, id);
  const [draft] = queue.list();
  assert.equal(draft.objective, enqueue.message);
  queue.command("cancel " + draft.id);
  db.close();
  const reopened = (broker.db = new Store(root, home));
  reopened.resume(id);
  attachHooks(config, reopened, id);
  fireHook(reopened, id, "PostToolUse", delivery.data);
  assert.equal(reopened.hookEvents(id).length, 1);
  assert.deepEqual(
    new GoalQueue(reopened, id).list().map((item) => item.state),
    ["cancelled"],
  );
  // The provider may reuse its ID for a fresh invocation.
  await execute();
  assert.equal(reopened.hookEvents(id).length, 2);
  assert.equal(new GoalQueue(reopened, id).list().length, 2);
  await hookCommand(broker, "off");
  await execute();
  reopened.close();
  broker.db = new Store(root, home);
  broker.db.resume(id);
  attachHooks(config, broker.db, id);
  await execute();
  assert.equal(broker.db.hookEvents(id).length, 2);
});

test("F144 required gate blocks before write, failed notification rolls back both drafts and never repeats", async (t) => {
  const { id, db, root, broker, signal, sql } = fixture(t, pre, enqueue, {
    ...enqueue,
    message: "Second draft",
  });
  await hookCommand(broker, "enable project");
  sql(`CREATE TRIGGER reject_pre BEFORE INSERT ON events
      WHEN NEW.type='hook.event' AND json_extract(NEW.data,'$.event')='PreToolUse'
      BEGIN SELECT RAISE(ABORT, 'gate'); END;`);
  const execute = () => broker.execute(create, "build", signal);
  await assert.rejects(execute(), /Pre-action hook failed/);
  assert.equal(existsSync(join(root, "proof.txt")), false);
  assert.deepEqual(db.events(id), []);
  sql(`DROP TRIGGER reject_pre;
    CREATE TRIGGER reject_draft BEFORE INSERT ON events
    WHEN NEW.type='task.queue' AND json_extract(NEW.data,'$.objective')='Second draft'
    BEGIN SELECT RAISE(ABORT, 'queue'); END;`);
  assert.ok((await execute()).ok);
  assert.equal(readFileSync(join(root, "proof.txt"), "utf8"), marker);
  const [before, failure] = db.hookEvents(id);
  assert.equal(before.data.event, "PreToolUse");
  assert.equal(failure.type, "hook.failure");
  assert.equal(failure.data.event, "PostToolUse");
  sql("DROP TRIGGER reject_draft");
  fireHook(db, id, "PostToolUse", failure.data);
  assert.equal(db.hookEvents(id).length, 2);
  assert.deepEqual(new GoalQueue(db, id).list(), []);
  const finished = db.events(id).filter((e) => e.type === "operation.finished");
  assert.equal(finished.length, 1);
  assert.equal(finished[0].turnId, failure.data.operationId);
});

test("F148 successful and failing commands match durable effects, failed log insert cannot run a command twice", async (t) => {
  const { id, db, root, broker, signal, sql } = fixture(t, log);
  await hookCommand(broker, "enable project");
  for (const key of ["DOVETAIL_SANDBOX_IMAGE", "DOVETAIL_SANDBOX_RUNTIME"]) {
    const old = process.env[key];
    delete process.env[key];
    if (old !== undefined)
      t.after(() => {
        process.env[key] = old;
      });
  }
  const run = (code: number) =>
    broker.execute(
      {
        id: "reused",
        name: "run_process",
        arguments: {
          executable: process.execPath,
          argv: [
            "-e",
            `require("fs").appendFileSync("count", "x");console.log("${marker}");process.exitCode=${code}`,
          ],
        },
      },
      "build",
      signal,
    );
  for (const code of [0, 7]) {
    const result = await run(code);
    assert.equal(result.ok, code === 0, result.content);
    assert.equal(JSON.parse(result.content).code, code);
    assert.match(result.content, new RegExp(marker));
    const { data, turnId } = db.hookEvents(id).at(-1)!;
    const events = db.events(id).filter((e) => e.turnId === turnId);
    const get = (type: string) => events.find((e) => e.type === type)!.data;
    const receipt = get("permission.outcome");
    const approved = get("operation.approved"),
      done = get("operation.finished");
    assert.equal(data.operationId, done.operationId);
    assert.equal(data.operationId, approved.operationId);
    assert.equal(data.operationId, receipt.operationId);
    assert.equal(data.revision, approved.args.before);
    assert.match(data.revision, /^[a-f0-9]{64}$/);
    assert.equal(data.version, 1);
    assert.equal(data.version, receipt.version);
    assert.equal(data.status, done.result.ok ? "ok" : "failed");
    assert.equal(data.status, receipt.outcome);
    assert.equal(data.durationMs, receipt.durationMs);
    assert.ok(data.durationMs > 0);
    assert.equal(data.summary.outputBytes, Buffer.byteLength(result.content));
    assert.equal(data.summary.exitCode, code);
  }
  sql(`CREATE TRIGGER reject_post BEFORE INSERT ON events
    WHEN NEW.type='hook.event' BEGIN SELECT RAISE(ABORT, 'observer'); END;`);
  assert.ok((await run(0)).ok);
  assert.equal(readFileSync(join(root, "count"), "utf8"), "xxx");
  assert.equal(db.hookEvents(id).at(-1)!.type, "hook.failure");
  assert.equal(db.hookEvents(id).length, 3);
  assert.doesNotMatch(
    JSON.stringify(await hookCommand(broker, "log")),
    new RegExp(marker),
  );
});

test("F148 same call ID on parallel specialists and main preserves error, cancellation, denial and success separately", async (t) => {
  const { id, db, root, home, config, broker, signal } = fixture(
    t,
    pre,
    enqueue,
  );
  await hookCommand(broker, "enable project");
  function worker(agent: string) {
    const path = join(dirname(root), agent);
    mkdirSync(path);
    const child = new Config(join(home, agent), path, home);
    config.bindChild(child);
    const store = new Store(path, ":memory:");
    const session = store.create("demo", "build");
    inheritHooks(db, id, store, session.id);
    const delegated = new Broker(
      child,
      store,
      session.id,
      async () => false,
      "workspace",
    );
    delegated.auditAgent = agent;
    delegated.relayPermission = (type, receipt, operationId) =>
      db.append(id, type, { ...receipt, agent }, operationId);
    return delegated;
  }
  const left = worker("reader");
  const right = worker("missing");
  const read = {
    id: create.id,
    name: "read_file",
    arguments: { path: "note.txt" },
  };
  writeFileSync(join(left.config.root, "note.txt"), marker);
  broker.permission = "read-only";
  try {
    const [ok, error, aborted, denied] = await Promise.allSettled([
      left.execute(read, "build", signal),
      right.execute(read, "build", signal),
      broker.execute(read, "build", AbortSignal.abort(Error(marker))),
      broker.execute(create, "build", signal),
    ]);
    assert.equal(ok.status, "fulfilled");
    assert.ok(ok.value.content.includes(marker));
    assert.equal(error.status, "rejected");
    assert.equal(aborted.status, "rejected");
    assert.equal(denied.status, "fulfilled");
    assert.equal(denied.value.denied, true);
  } finally {
    left.db.close();
    right.db.close();
  }
  const hooks = db.hookEvents(id);
  const post = hooks.filter((e) => e.data.event === "PostToolUse");
  assert.equal(hooks.length, 8);
  assert.equal(new Set(post.map((e) => e.data.operationId)).size, 4);
  assert.deepEqual(post.map((e) => e.data.agent + " " + e.data.status).sort(), [
    "main cancelled",
    "main denied",
    "missing error",
    "reader ok",
  ]);
  for (const { data } of post) {
    const receipt = db
      .events(id)
      .find(
        (e) => e.type === "permission.outcome" && e.turnId === data.operationId,
      )!;
    assert.equal(receipt.data.outcome, data.status);
    assert.equal(data.aborted, data.status === "cancelled");
    const pair = hooks.filter((e) => e.data.invocationId === data.invocationId);
    assert.deepEqual(
      pair.map((e) => e.data.event),
      ["PreToolUse", "PostToolUse"],
    );
    assert.equal(pair[0].data.agent, data.agent);
    assert.equal(data.callId, create.id);
  }
  assert.doesNotMatch(JSON.stringify(hooks), new RegExp(marker));
  assert.equal(new GoalQueue(db, id).list().length, 1);
});

test("F148 unconfirmed external effect remains unknown after interruption, even with repeated delivery", async (t) => {
  const { id, db, broker } = fixture(t, log);
  await hookCommand(broker, "enable project");
  const controller = new AbortController();
  let calls = 0;
  broker.extension = {
    tools: [{ name: "fixture", description: "local", parameters: {} }],
    async call() {
      calls++;
      controller.abort();
      throw Error(marker);
    },
  };
  await assert.rejects(
    broker.execute(
      { name: "fixture", id: "one", arguments: {} },
      "build",
      controller.signal,
    ),
    new RegExp(marker),
  );
  const [delivery] = db.hookEvents(id);
  assert.equal(delivery.data.status, "unknown");
  assert.equal(delivery.data.aborted, true);
  assert.equal(db.unknown(id)[0].operationId, delivery.data.operationId);
  fireHook(db, id, "PostToolUse", delivery.data);
  assert.equal(calls, 1);
  assert.equal(db.hookEvents(id).length, 1);
  assert.doesNotMatch(JSON.stringify(delivery), new RegExp(marker));
});

test("F148 revised approval publishes only the final operation", async (t) => {
  const { id, db, root, broker, signal } = fixture(t, pre, log);
  await hookCommand(broker, "enable project");
  broker.permission = "ask";
  broker.approve = async (_detail, _scope, _grant, edit) => {
    assert.ok(edit);
    if (edit.revised) return true;
    edit.update = JSON.stringify({ content: "revision" });
    return false;
  };
  assert.ok((await broker.execute(create, "build", signal)).ok);
  assert.equal(readFileSync(join(root, "proof.txt"), "utf8"), "revision");
  const outcomes = db.events(id).filter((e) => e.type === "permission.outcome");
  assert.deepEqual(
    outcomes.map((e) => e.data.outcome),
    ["revised", "ok"],
  );
  const hooks = db.hookEvents(id);
  assert.equal(hooks.length, 2);
  assert.equal(hooks[0].data.invocationId, hooks[1].data.invocationId);
  assert.equal(hooks[1].data.operationId, outcomes[1].turnId);
  assert.notEqual(hooks[1].data.operationId, outcomes[0].turnId);
});

test("F148 project authoring links edits to the exact effect without exposing extension text", async (t) => {
  const { id, db, broker, session, signal } = fixture(t, log);
  await hookCommand(broker, "enable project");
  for (const action of ["create", "edit"]) {
    await author(
      broker,
      session,
      "skills",
      action,
      "project:sample",
      async () => action + " " + marker,
      signal,
    );
  }
  const hooks = db.hookEvents(id);
  const effects = db.events(id).filter((e) => e.type === "operation.finished");
  assert.deepEqual(
    hooks.map((e) => e.data.tool),
    ["create_file", "replace_text"],
  );
  assert.deepEqual(
    hooks.map((e) => e.data.operationId),
    effects.map((e) => e.data.operationId),
  );
  assert.ok(
    hooks.every(
      (e) => e.data.status === "ok" && e.data.summary.changedPaths === 1,
    ),
  );
  assert.doesNotMatch(JSON.stringify(hooks), new RegExp(marker));
});
