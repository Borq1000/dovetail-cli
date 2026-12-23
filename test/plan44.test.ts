import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { beginPlan, reviewPlan } from "../src/runtime/plan.js";
import { gitBytes } from "../src/tools/git.js";

function fixture(t: TestContext) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "plan44-")));
  const stores: Store[] = [];
  t.after(() => {
    for (const db of stores) db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  return (role: string, parent?: Config) => {
    const root = join(tmp, role),
      home = join(tmp, role + "-state");
    fs.mkdirSync(root);
    fs.mkdirSync(home, { mode: 0o700 });
    const config = new Config(home, root);
    if (parent) parent.bindChild(config);
    else config.trust(true);
    const db = new Store(root, home);
    stores.push(db);
    fs.writeFileSync(join(root, "marker"), role);
    return { root, config, db, id: db.create("demo", "plan").id };
  };
}

test("F042 broker rejects writes and launches for both roles with all six permissions", async (t) => {
  const create = fixture(t);
  const main = create("main");
  const child = create("child", main.config);
  for (const [role, { config, db, id, root }] of Object.entries({
    main,
    child,
  })) {
    config.settings.custom = {
      read: "allow",
      write: "allow",
      process: "allow",
    };
    for (const permission of [
      "workspace",
      "read-only",
      "auto",
      "accept-edits",
      "custom",
      "ask",
    ] as const) {
      const broker = new Broker(
        config,
        db,
        id,
        async () => assert.fail("Unexpected consent"),
        permission,
      );
      const execute = (name: string, args: Record<string, unknown>) =>
        broker.execute(
          { name, arguments: args, id: permission + name },
          "plan",
          AbortSignal.timeout(10000),
        );
      const result = await execute("read_file", { path: "marker" });
      assert.ok(result.ok);
      assert.match(result.content, new RegExp(role));
      assert.ok(
        (await execute("create_file", { path: "new.txt", content: "no" }))
          .denied,
      );
      assert.ok(
        (
          await execute("run_process", {
            executable: "node",
            argv: ["--version"],
          })
        ).denied,
      );
      assert.ok(!fs.existsSync(join(root, "new.txt")));
    }
    assert.ok(!db.events(id).some((e) => e.type === "operation.process"));
  }
});

test("F042 consent cannot cross attempts, a trust change, or a stale workspace", async (t) => {
  const { db, id, root, config } = fixture(t)("main");
  const opts = {
    db,
    id,
    turn: "t1",
    trust: () => config.trustVersion,
    signal: AbortSignal.timeout(20000),
    show: () => {},
  };
  const yes = async () => true;
  const answer = { agent: "main", profile: "demo", answer: "Proposed steps" };
  beginPlan(opts, "initial")(answer);
  const first = db.pendingPlan(id)!;
  assert.throws(() => db.update(id, { mode: "build" }), /Review/);
  await assert.rejects(
    reviewPlan(
      opts,
      async () => {
        beginPlan(opts, "new attempt");
        return true;
      },
      "build",
    ),
    /Review/,
  );
  await assert.rejects(reviewPlan(opts, yes, "build"), /Incomplete plan/);
  assert.throws(
    () => db.update(id, { mode: "build" }, { plan: first, turn: "t2" }),
    /Review/,
  );
  const finish = beginPlan(opts, "changed during planning");
  fs.writeFileSync(join(root, "new"), "new");
  assert.throws(() => finish(answer), /Stale plan/);
  beginPlan(opts, "last")(answer);
  await assert.rejects(
    reviewPlan(
      opts,
      async () => {
        config.trust(false);
        config.trust(true);
        return true;
      },
      "build",
    ),
    /Stale plan/,
  );
  assert.equal(db.resume(id).mode, "plan");
  assert.ok(!db.events(id).some((e) => e.type === "plan.approved"));
  await reviewPlan(opts, yes, "discard");
  assert.equal(db.resume(id).mode, "plan");
  assert.equal(db.pendingPlan(id), undefined);
  assert.equal((await reviewPlan(opts, yes, "build"))?.mode, "build");
});

test("F042 --last recovers an interrupted plan before the first model event", async (t) => {
  const { db, id: older, config } = fixture(t)("main");
  db.update(older, { mode: "build" });
  db.append(older, "message.user", { content: "previous work" });
  const { id } = db.create("demo", "plan");
  const options = {
    db,
    id,
    turn: "interrupted",
    trust: () => config.trustVersion,
    signal: AbortSignal.timeout(20000),
    show: () => {},
  };
  beginPlan(options, "unfinished");
  db.release(id);
  const restored = db.resume();
  assert.equal(restored.id, id);
  assert.equal(restored.mode, "plan");
  assert.equal(db.pendingPlan(id)?.data.objective, "unfinished");
  await assert.rejects(
    reviewPlan(
      options,
      async () => assert.fail("Cannot approve a partial plan"),
      "build",
    ),
    /Incomplete plan/,
  );
});

test("F042 Git index flags alone invalidate a proposal before or during approval", async (t) => {
  const { db, id, root, config } = fixture(t)("main");
  const git = (...args: string[]) => gitBytes(root, args).toString();
  git("init", "--template=", "-q");
  git("add", "--", "marker");
  const index = git("ls-files", "--stage");
  const options = {
    db,
    id,
    turn: "staged",
    trust: () => config.trustVersion,
    signal: AbortSignal.timeout(20000),
    show: () => {},
  };
  beginPlan(
    options,
    "Inspect marker",
  )({
    agent: "main",
    profile: "demo",
    answer: "Check staged changes",
  });
  git("update-index", "--skip-worktree", "--", "marker");
  assert.equal(git("ls-files", "--stage"), index);
  await assert.rejects(
    reviewPlan(
      options,
      async () => assert.fail("Do not prompt on a stale plan"),
      "build",
    ),
    /Stale plan/,
  );
  git("update-index", "--no-skip-worktree", "--", "marker");
  await assert.rejects(
    reviewPlan(
      options,
      async () => {
        git("update-index", "--assume-unchanged", "--", "marker");
        assert.equal(git("ls-files", "--stage"), index);
        return true;
      },
      "build",
    ),
    /Stale plan/,
  );
  assert.equal(db.resume(id).mode, "plan");
  assert.equal(db.pendingPlan(id)?.type, "plan.proposed");
  assert.ok(!db.events(id).some((e) => e.type === "plan.approved"));
});
