import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import { Dashboard } from "../src/tui/dashboard.js";
import { Config } from "../src/config.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { bindDiscussion, discussion } from "../src/runtime/discussion.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";

test("F027 F028 transient approvals group by agent separately from mail and tool failure, exceptions and restart clear them", async (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const s = db.create("demo");
  const team = new Team(
    db,
    s.id,
    () => {},
    (s) => s.replaceAll("PRIVATE", "MASKED"),
  );
  const root = new AbortController();
  const a = team.start("a", "local", "research", "Inspect A", root.signal);
  const b = team.start("b", "local", "research", "Inspect B", root.signal);
  team.send("a", "keep private");
  b.event("tool.result", { name: "read_file", ok: false, content: "PRIVATE" });
  let resolve!: (value: boolean) => void;
  const pending = new Promise<boolean>((r) => (resolve = r));
  const prompt = team.decision("a", "MCP", () => pending);
  await assert.rejects(
    team.decision("b", "test", async () => {
      assert.equal(team.awaiting().length, 2);
      assert.deepEqual(
        team.board().members.map((x) => [x.id, x.permissions, x.pending]),
        [
          ["a", ["MCP"], 1],
          ["b", ["test"], 0],
        ],
      );
      assert.equal(team.board().members[1].problem, "read_file · MASKED");
      const frame = new Dashboard()
        .rows(team.board(), 145, 32, "en")
        .join("\n");
      assert.match(frame, /Approval MCP/);
      assert.match(frame, /\?2/);
      assert.doesNotMatch(frame, /PRIVATE|keep private/);
      assert.deepEqual(new Team(db, s.id).awaiting(), []);
      throw Error("cancelled");
    }),
    /cancelled/,
  );
  assert.equal(team.awaiting().length, 1);
  resolve(false);
  assert.equal(await prompt, false);
  assert.deepEqual(team.awaiting(), []);
  b.finish("blocked", "Task incomplete");
  a.finish("completed");
  assert.match(
    new Team(db, s.id).list().find((m) => m.id === "b")!.problem!,
    /MASKED/,
  );
});
test("F030 a reassignment, role edit and session transfer fence earlier discussion context", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-thread-")));
  const home = join(tmp, "home"),
    root = join(tmp, "workspace");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  const config = new Config(home, root);
  config.trust(true);
  const registry = new AgentRegistry(config);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  const session = db.create("demo").id;
  const team = new Team(db, session);
  const id = "worker";
  const auth = async () => true;
  await registry.command(
    'create reviewer2 {"mode":"review","instructions":"Read parser"}',
    auth,
  );
  const open = () => discussion(db, session, config, registry, id);
  const start = (role: string, objective: string) => {
    const channel = team.start(
      id,
      "demo",
      role,
      objective + " private dependency",
      new AbortController().signal,
    );
    bindDiscussion(
      db,
      session,
      config,
      channel.member,
      { teamId: "b", taskId: id, objective },
      registry.get(role),
      undefined,
      registry.revision(),
    );
    channel.event("tool.result", {
      content: "peer transcript",
      native: "hidden",
    });
    channel.finish("completed", objective + " answer");
  };
  start("reviewer2", "old");
  assert.match(open().context, /old answer/);
  assert.doesNotMatch(
    open().context,
    /private dependency|peer transcript|hidden/,
  );
  await registry.command(
    'edit reviewer2 {"instructions":"Changed authority"}',
    auth,
  );
  assert.throws(open, /changed/);
  await registry.command('edit reviewer2 {"instructions":"Read parser"}', auth);
  assert.throws(open, /changed/);
  await registry.command('edit reviewer2 {"readPaths":["docs"]}', auth);
  start("reviewer2", "scoped");
  assert.match(open().context, /scoped answer/);
  await registry.command('edit reviewer2 {"readPaths":[]}', auth);
  assert.throws(open, /changed/);
  await registry.command('edit reviewer2 {"readPaths":["docs"]}', auth);
  assert.throws(open, /changed/);
  start("reviewer", "new");
  assert.match(open().context, /new answer/);
  assert.doesNotMatch(open().context, /old answer/);
  assert.doesNotMatch(
    JSON.stringify(team.history(id)),
    /runtime.discussion|hidden/,
  );
  db.transfer(session, "demo", "summary");
  assert.throws(open, /unavailable/);
});
