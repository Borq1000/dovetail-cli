import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { runAgent, demoTool } from "../src/core/index.js";
import { revision } from "../src/evidence.js";
import { attachHooks, hookCommand } from "../src/extensions/hooks.js";
import { GoalQueue, type QueueItem } from "../src/queue.js";
import { Store } from "../src/store/index.js";

const objective = "Create report.txt containing the exact text VERIFIED";
const next = "Check documentation";
async function fixture(t: test.TestContext) {
  const temp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-completion-")),
  );
  const home = join(temp, "home"),
    root = join(temp, "repo");
  mkdirSync(root);
  let db = new Store(root, home);
  const { id } = db.create("demo", "build");
  t.after(() => {
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const config = new Config(home, root);
  config.trust(true);
  const broker = new Broker(config, db, id, async () => true, "workspace");
  const rule = { event: "TaskCompleted", action: "enqueue", message: next };
  writeFileSync(
    join(home, "hooks.json"),
    JSON.stringify({
      version: 1,
      rules: [{ event: "TaskCompleted", action: "log" }, rule, rule],
    }),
  );
  await hookCommand(broker, "enable user");
  const queue = () => new GoalQueue(db, id, () => config.trusted);
  const restart = () => {
    db.close();
    db = new Store(root, home);
    db.resume(id);
    attachHooks(config, db, id);
    return queue();
  };
  const hooks = () =>
    db.hookEvents(id).filter((e) => e.data.event === "TaskCompleted");
  const write = (value: string) =>
    writeFileSync(join(root, "report.txt"), value);
  let turnNumber = 0;
  async function run(task = objective, previous?: QueueItem) {
    const q = queue();
    const item = previous ?? q.add(task, [], ["node --test smoke"]);
    const turn = "turn-" + ++turnNumber;
    q.start(item.id, turn);
    let step = 0;
    const out = await runAgent({
      mode: "build",
      task,
      goal: { queueId: item.id, acceptanceChecks: item.acceptanceChecks },
      signal: new AbortController().signal,
      tools: [{ ...demoTool, name: "test" }],
      currentRevision: () => revision(root),
      verificationRoot: () => root,
      emit: (type, data) => db.append(id, type, data, turn),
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
          summary: "PRIVATE_OUTPUT",
        },
      }),
    });
    return {
      item,
      out,
      finish: (readable = () => config.trusted) =>
        new GoalQueue(db, id, readable).finish(item.id, out, turn),
    };
  }
  return {
    run,
    queue,
    store: () => db,
    hooks,
    restart,
    write,
    root,
    home,
    events: () => db.events(id),
    id,
  };
}

test("F154 verified receipt points to persisted evidence and commits with exactly one follow-up", async (t) => {
  const { write, run, hooks, events, id, root, restart } = await fixture(t);
  write("VERIFIED");
  const { item, out, finish } = await run();
  assert.equal(finish().state, "completed");
  const q = restart();
  q.command("done " + item.id);
  assert.throws(finish, /not active/);
  assert.equal(hooks().length, 1);
  const [event] = hooks();
  assert.equal(event.type, "hook.event");
  assert.equal(event.data.taskId, item.id);
  assert.equal(event.data.attemptId, out.goal.attemptId);
  assert.equal(event.data.revision, revision(root));
  assert.equal(event.data.kind, "verified");
  assert.doesNotMatch(
    JSON.stringify(event),
    /PRIVATE_OUTPUT|VERIFIED|report\.txt/,
  );
  const proof = event.data.evidence;
  assert.equal(proof.sessionId, id);
  const snapshot = events().find((e) => e.seq === proof.goalSeq)!;
  const receipt = events().find((e) => e.seq === proof.completionSeq)!;
  assert.equal(snapshot.type, "goal.updated");
  assert.equal(receipt.type, "task.queue");
  assert.deepEqual(receipt.data.receipt.evaluation, snapshot.data.verification);
  assert.deepEqual(receipt.data.receipt.checks, snapshot.data.doneEvidence);
  assert.ok(snapshot.seq < receipt.seq && receipt.seq < event.seq);
  assert.deepEqual(
    q
      .list()
      .filter((t) => t.state === "queued")
      .map((t) => t.objective),
    [next],
  );
  // Only a new accepted attempt may supersede this historical receipt.
  writeFileSync(join(root, "other.txt"), "new revision");
  assert.equal(q.list().find((t) => t.id === item.id)?.state, "stale");
  assert.equal(hooks().length, 1);
  const retry = await run(objective, item);
  assert.equal(retry.finish().state, "completed");
  assert.deepEqual(
    hooks().map((e) => e.data.attemptId),
    [out.goal.attemptId, retry.out.goal.attemptId],
  );
  assert.notEqual(hooks()[1].data.revision, event.data.revision);
  assert.equal(q.list().filter((t) => t.state === "queued").length, 1);
});

test("F154 a green unrelated test, changed result and awaiting confirmation cannot emit a completion", async (t) => {
  const { write, run, hooks, queue, restart } = await fixture(t);
  assert.equal((await run()).finish().state, "paused");
  write("VERIFIED");
  const stale = await run();
  write("wrong");
  assert.equal(stale.finish().state, "stale");
  const manual = (await run("Assess readability")).finish();
  assert.equal(manual.state, "awaiting_confirmation");
  const { attemptId, evaluation } = manual.receipt!;
  write("changed");
  assert.throws(
    () => queue().approve(manual.id, attemptId, evaluation.revision),
    /stale/,
  );
  assert.deepEqual(hooks(), []);
  write("wrong");
  const q = restart();
  assert.throws(
    () => q.approve(manual.id, "other", evaluation.revision),
    /stale/,
  );
  assert.deepEqual(hooks(), []);
  assert.equal(
    q.approve(manual.id, attemptId, evaluation.revision).state,
    "completed",
  );
  assert.throws(
    () => q.approve(manual.id, attemptId, evaluation.revision),
    /stale/,
  );
  restart();
  assert.equal(hooks().length, 1);
  assert.equal(hooks()[0].data.kind, "approved");
  assert.equal(hooks()[0].data.attemptId, attemptId);
});

test("F154 losing read permission or changing the artifact at commit time invalidates the outcome", async (t) => {
  const { write, run, hooks, queue } = await fixture(t);
  write("VERIFIED");
  const { finish, item } = await run();
  let reads = 0;
  assert.throws(() => finish(() => ++reads === 1), /completion evidence/);
  reads = 0;
  assert.throws(
    () =>
      finish(() => {
        if (++reads === 2) write("changed");
        return true;
      }),
    /completion evidence/,
  );
  assert.equal(queue().active()?.id, item.id);
  assert.deepEqual(hooks(), []);
  assert.equal(finish().state, "stale");
});

test("F154 journal failure rolls back the approval, event and enqueue together before retry", async (t) => {
  const { write, run, home, hooks, queue, restart } = await fixture(t);
  write("VERIFIED");
  const item = (await run("Check the design")).finish();
  const { attemptId, evaluation } = item.receipt!;
  const approve = () =>
    queue().approve(item.id, attemptId, evaluation.revision);
  const sql = new DatabaseSync(join(home, "history.sqlite"));
  try {
    sql.exec(`CREATE TRIGGER reject_followup BEFORE INSERT ON events
      WHEN NEW.type='task.queue' AND json_extract(NEW.data,'$.state')='queued'
      BEGIN SELECT RAISE(ABORT,'journal fault'); END;`);
    assert.throws(approve, /journal fault/);
    assert.deepEqual(hooks(), []);
    assert.equal(queue().list()[0].state, "awaiting_confirmation");
    sql.exec("DROP TRIGGER reject_followup");
  } finally {
    sql.close();
  }
  assert.equal(restart().list()[0].state, "awaiting_confirmation");
  assert.equal(approve().state, "completed");
  assert.equal(restart().next()?.objective, next);
  assert.equal(hooks().length, 1);
});

test("F154 the journal rejects a cached approval after a failed rerun", async (t) => {
  const { run, store, id, restart, hooks } = await fixture(t);
  const pending = (await run("Review results")).finish();
  const receipt = pending.receipt!;
  const cached: QueueItem = {
    ...pending,
    state: "completed",
    receipt: { ...receipt, approvedAt: new Date().toISOString() },
  };
  store().append(id, "tool.result", {
    name: "test",
    ok: false,
    check: { ...receipt.checks[0], exitCode: 1 },
  });
  assert.throws(
    () =>
      store().appendCompletion(
        id,
        { type: "task.queue", data: cached },
        () => true,
      ),
    /completion evidence/,
  );
  const q = restart();
  assert.equal(q.list()[0].state, "stale");
  assert.equal(q.list()[0].receipt!.approvedAt, undefined);
  assert.equal(q.next(), undefined);
  assert.deepEqual(hooks(), []);
});
