import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Store, type Session } from "../src/store/index.js";

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt flow ")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const home = join(base, "home"),
    a = join(base, "alpha"),
    b = join(base, "beta");
  for (const dir of [home, a, b]) mkdirSync(dir, { mode: 0o700 });
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  // Only the tests requiring a positive answer replace the physical terminal.
  // Non-interactive stdin must never grant an approval.
  const adapter = join(base, "input.mjs");
  writeFileSync(
    adapter,
    `
    import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}";
    for (const stream of [process.stdin, process.stdout])
      Object.defineProperty(stream, "isTTY", {value: true});
    Terminal.prototype.run = async function(dispatch) {
      this.ask = async () => "y";
      this.editor = async seed => seed.startsWith("---") ? "USER_FIRST" : "USER_SECOND";
      for (const line of JSON.parse(process.env.DT_INPUT))
        await dispatch(line, new AbortController().signal);
    };
  `,
  );
  function run(
    root: string,
    args: string[],
    commands: string[] = [],
    code = 0,
    approve = false,
  ) {
    const child = spawnSync(
      process.execPath,
      [
        ...(approve ? ["--import", pathToFileURL(adapter).href] : []),
        cli,
        "--plain",
        "--root",
        root,
        ...args,
      ],
      {
        cwd: root,
        timeout: 45000,
        windowsHide: true,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          DOVETAIL_HOME: home,
          DT_INPUT: JSON.stringify(commands),
          NO_COLOR: "1",
        },
        input: commands.concat("/exit").join("\n") + "\n",
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, code, child.stderr + child.stdout.slice(-1000));
    return code ? child.stderr : child.stdout;
  }
  function store<T>(root: string, fn: (db: Store) => T) {
    const db = new Store(root, home);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }
  const search = (root: string, q: string): Session[] =>
    JSON.parse(run(root, ["sessions", q]));
  return { home, a, b, run, store, search };
}

test("F216 CLI searches decoded message and decision values only within the selected project", (t) => {
  const { a, b, run, store, search } = fixture(t);
  const marker = 'Обзор "А" C:\\repo';
  const id = store(a, (db) => {
    const { id } = db.create("demo");
    db.append(id, "message.user", { content: marker });
    db.append(id, "message.assistant", { content: "RESULT_A" });
    db.append(id, "decision", { reconciliation: 'Keep "A"' });
    return id;
  });
  const other = store(b, (db) => {
    const { id } = db.create("demo");
    db.append(id, "message.user", { content: marker });
    return id;
  });
  assert.deepEqual(
    search(a, marker.toLowerCase()).map((s) => s.id),
    [id],
  );
  assert.deepEqual(
    search(a, 'keep "a"').map((s) => s.id),
    [id],
  );
  assert.deepEqual(search(a, "content"), []);
  assert.deepEqual(
    search(b, marker).map((s) => s.id),
    [other],
  );
  assert.deepEqual(search(b, "result_a"), []);
  assert.match(run(b, ["resume", id], [], 2), /No matching session/);
  const transcript = run(
    a,
    [],
    ["/sessions result_a", "/resume " + id.slice(0, 8), "/history"],
  );
  assert.ok(transcript.includes(id));
  assert.match(transcript, /RESULT_A/);
});

test("F220 archive remains visible after rename and restart, preserves unknown effects and spend", (t) => {
  const { a, b, run, store, search } = fixture(t);
  writeFileSync(join(a, "kept.txt"), "external edit");
  const { older, id, pending, usage, history } = store(a, (db) => {
    const older = db.create("demo").id;
    db.append(older, "message.user", { content: "ACTIVE_A" });
    const id = db.create("demo").id;
    db.append(id, "message.user", { content: "ARCHIVED_A" });
    const charge = db.reserve(
      id,
      "demo",
      { input: 3, output: 2 },
      { currency: "USD", input: 1, output: 2 },
    );
    db.settle(charge, { input: 3, output: 2 });
    db.begin(id, "pending-edit", { path: "kept.txt" });
    return {
      older,
      id,
      pending: db.unknown(id),
      usage: db.usage(id),
      history: db.events(id),
    };
  });
  run(b, [], ["ACTIVE_B"]);
  const archived = run(
    a,
    ["resume", "--last"],
    ["/archive on", "/status", "/rename Сохранённая", "/status"],
  );
  assert.equal(archived.match(/"archived": true/g)?.length, 4, archived);
  assert.equal(
    store(a, (db) => JSON.parse(db.export(id)).session.archived),
    true,
  );
  assert.equal(search(a, "сохранённая")[0].archived, true);
  assert.equal(search(a, "archived_a")[0].id, id);
  const active = run(a, ["--continue"]);
  assert.ok(active.includes(older));
  assert.doesNotMatch(active, /ARCHIVED_A/);
  assert.match(active, /pending-edit/);
  const peer = run(b, ["resume", "--last"]);
  assert.match(peer, /ACTIVE_B/);
  assert.doesNotMatch(peer, /pending-edit|ARCHIVED_A|ACTIVE_A/);
  const restored = run(a, ["resume", id], ["/archive off", "/status"]);
  assert.equal(restored.match(/"archived": true/g)?.length, 1, restored);
  assert.match(restored, /ARCHIVED_A/);
  assert.match(run(a, ["resume", "--last"]), /ARCHIVED_A/);
  store(a, (db) => {
    assert.deepEqual(db.events(id).slice(0, history.length), history);
    assert.deepEqual(db.unknown(id), pending);
    assert.deepEqual(db.usage(id), usage);
    assert.throws(() => db.assertResolved(), /pending-edit/);
  });
  assert.equal(readFileSync(join(a, "kept.txt"), "utf8"), "external edit");
});

test("F216 CLI rejects conflicting resume selectors before opening a session", (t) => {
  const { a, run, store } = fixture(t);
  const id = store(a, (db) => {
    const { id } = db.create("demo");
    db.append(id, "message.user", { content: "DO_NOT_RESUME" });
    return id;
  });
  for (const args of [
    ["resume", "--last", id],
    ["resume", id, "ignored"],
    ["resume", ""],
  ])
    assert.match(run(a, args, [], 2), /resume/);
});

test("F135 manual skill dispatch preserves source, literal slash, approval and trust across restarts", (t) => {
  const { a, b, home, run, store } = fixture(t);
  const global = join(home, "skills", "inspect");
  const local = join(a, ".agents", "skills", "inspect");
  for (const dir of [global, local]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(global, "SKILL.md"), "GLOBAL {{args}}");
  writeFileSync(join(local, "SKILL.md"), "/trust off\nLOCAL {{param}}");
  writeFileSync(
    join(local, "manifest.json"),
    JSON.stringify({ version: 1, parameters: ["param"] }),
  );
  run(a, ["trust"]);
  run(b, ["trust"]);
  const args = ["--profile", "demo", "--permissions", "read-only"];
  const denied = run(a, args, [
    "/skills inspect",
    "/skills project:inspect DECLINED",
  ]);
  assert.match(denied, /Specify user: or project:/);
  assert.match(denied, /Cancelled/);
  const id = store(a, (db) => db.list()[0].id);
  const resume = ["resume", id, "--permissions", "read-only"];
  const result = run(
    a,
    resume,
    ['/skills project:inspect "мой файл"', "/approvals history", "/status"],
    0,
    true,
  );
  assert.match(result, /project:inspect · SHA256/);
  assert.match(result, /"decision": "approved"/);
  assert.match(result, /"trusted": true/);
  assert.match(result, /"permission": "read-only"/);
  run(b, args, ["/skills inspect fileB"], 0, true);
  run(a, ["untrust"]);
  const blocked = run(a, resume, ["/skills project:inspect BLOCKED"], 0, true);
  assert.match(blocked, /trust on/);
  assert.doesNotMatch(blocked, /LOCAL BLOCKED/);
  const events = store(a, (db) => db.events(id));
  assert.deepEqual(
    events.filter((e) => e.type === "message.user").map((e) => e.data.content),
    ["/trust off\nLOCAL мой файл"],
  );
  assert.match(
    store(b, (db) => db.context(db.list()[0].id)),
    /GLOBAL fileB/,
  );
  const receipts = events.filter((e) => e.type === "extension.review");
  assert.deepEqual(
    receipts.map((e) => e.data.decision),
    ["declined", "approved"],
  );
  for (const { data } of receipts) {
    assert.equal(data.source, "project:inspect");
    assert.match(data.digest, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(data), /DECLINED|мой файл|LOCAL/);
  }
});
test("F133 user settings require independent authorization, pending operations block writes, project hooks stay scoped", (t) => {
  const { a, home, run, store } = fixture(t);
  const local = join(a, ".agents");
  mkdirSync(local);
  writeFileSync(
    join(local, "hooks.json"),
    JSON.stringify({
      version: 1,
      rules: [
        { event: "PreToolUse", tool: "create_file", action: "deny" },
        { event: "PostToolUse", action: "log" },
      ],
    }),
  );
  const user = join(home, "skills", "extra", "SKILL.md");
  run(a, ["trust"]);
  const start = run(
    a,
    ["--mode", "build", "--permissions", "workspace"],
    ["/hooks enable project", "/skills create user:extra"],
    0,
    true,
  );
  assert.equal(readFileSync(user, "utf8"), "USER_FIRST", start);
  const id = store(a, (db) => db.list()[0].id);
  const change = (permission: string, command = "/skills edit user:extra") =>
    run(a, ["resume", id, "--permissions", permission], [command], 0, true);
  const configure = (protectedRule: string) =>
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        custom: { read: "allow", write: "allow", protected: protectedRule },
      }),
    );
  configure("deny");
  assert.match(change("custom"), /denied/);
  assert.match(change("read-only"), /write permission/);
  assert.equal(readFileSync(user, "utf8"), "USER_FIRST");
  configure("ask");
  const approved = change("custom");
  assert.equal(readFileSync(user, "utf8"), "USER_SECOND", approved);
  const events = store(a, (db) => db.events(id));
  assert.equal(events.filter((e) => e.type === "hook.event").length, 0);
  assert.doesNotMatch(
    JSON.stringify(events),
    /USER_FIRST|USER_SECOND|SKILL\.md/,
  );
  assert.deepEqual(
    events
      .filter((e) => e.type === "operation.approved")
      .map((e) => e.data.args.name),
    ["extension.user.create", "extension.user.edit"],
  );
  assert.match(
    change("workspace", "/skills create project:extra"),
    /hook denied/,
  );
  assert.equal(existsSync(join(local, "skills", "extra", "SKILL.md")), false);
  store(a, (db) => db.begin(db.resume(id).id, "needs-review", {}));
  assert.match(
    change("workspace", "/skills create user:another"),
    /needs-review/,
  );
  assert.equal(existsSync(join(home, "skills", "another")), false);
});
