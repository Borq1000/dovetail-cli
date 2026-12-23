import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Broker, type Approval } from "../src/broker.js";
import { sandboxStatus } from "../src/security/index.js";

function fixture(t: TestContext, approval: Approval = async () => false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-access-")));
  const root = join(base, "repo"),
    home = join(base, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  const { id } = db.create("demo", "build");
  const broker = new Broker(config, db, id, approval, "custom");
  const run = (name: string, args: Record<string, unknown>) =>
    broker.execute(
      { name, arguments: args, id: "test" },
      "build",
      AbortSignal.timeout(90000),
    );
  const path = "fixture.txt";
  const write = (text: string) => writeFileSync(join(root, path), text);
  write("marker");
  const read = () => readFileSync(join(root, path), "utf8");
  const observe = (args: Record<string, unknown> = {}, folded = false) => {
    const content = broker.files.read(
      "read_file",
      { path, ...args },
      { callId: "seen", clean: (text) => config.clean(text) },
    );
    broker.files.confirmReads([
      {
        role: "tool",
        callId: "seen",
        content: JSON.stringify({ untrusted: true, ok: true, content, folded }),
      },
    ]);
  };
  return { root, config, broker, db, id, run, path, read, write, observe };
}

const command = {
  executable: "python3",
  argv: ["-m", "unittest", "test_fixture.py"],
};
test("G02 custom denies indirect workspace access before inspection or approval", async (t) => {
  let approvals = 0;
  const { config, broker, run, path, db, id } = fixture(t, async () => {
    approvals++;
    return true;
  });
  config.settings.custom = {
    read: "deny",
    write: "allow",
    process: "allow",
    external: "allow",
    protected: "allow",
  };
  broker.extension = {
    tools: [
      {
        name: "mcp_read",
        parameters: { type: "object" },
        description: "external",
      },
    ],
    call: async () => "marker",
  };
  assert((await run("read_file", { path })).denied);
  assert((await run("test", command)).denied);
  assert((await run("mcp_read", {})).denied);
  assert((await run("create_file", { path, content: "replacement" })).denied);
  assert.equal(approvals, 0);
  assert.equal(broker.registry("build", false).length, 0);
  assert(!db.events(id).some((e) => e.type === "operation.process"));
});
test(
  "G02 same disposable Docker fixture works only with access to inputs",
  { skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE },
  async (t) => {
    const old = process.env.DOVETAIL_SANDBOX_IMAGE;
    t.after(() => {
      if (old) process.env.DOVETAIL_SANDBOX_IMAGE = old;
      else delete process.env.DOVETAIL_SANDBOX_IMAGE;
    });
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_TEST_PYTHON_IMAGE;
    assert((await sandboxStatus()).available);
    const { root, config, run } = fixture(t);
    writeFileSync(
      join(root, "test_fixture.py"),
      'import unittest\nclass Test(unittest.TestCase):\n def test_content(self):\n  with open("fixture.txt") as f: print(f.read())\n',
    );
    config.settings.custom = { read: "deny", process: "allow" };
    const denied = await run("test", command);
    assert(denied.denied && !denied.content.includes("marker"));
    config.settings.custom.read = "allow";
    const allowed = await run("test", command);
    assert(allowed.ok && allowed.isolatedUnchanged, allowed.content);
    assert(allowed.content.includes("marker"));
  },
);
test("G02 an ask read cannot be promoted by an allowed dependent write", async (t) => {
  const prompts: string[] = [];
  const { config, run, root } = fixture(t, async (detail) => {
    prompts.push(detail);
    return false;
  });
  config.settings.custom = { read: "ask", write: "allow" };
  assert((await run("create_file", { path: "new", content: "test" })).denied);
  assert.equal(prompts.length, 1);
  assert(!existsSync(join(root, "new")));
});
test("G01 permission changes during consent block effect", async (t) => {
  const { root, config, run } = fixture(t, async () => {
    config.settings.custom!.write = "deny";
    return true;
  });
  config.settings.custom = { read: "allow", write: "ask" };
  assert((await run("create_file", { path: "new", content: "test" })).denied);
  assert(!existsSync(join(root, "new")));
});
for (const name of ["replace_text", "apply_patch"]) {
  test(
    "G10 " +
      name +
      " binds exact clean characters, survives CRLF and rejects hidden, folded and stale reads",
    (t) => {
      const { write, read, path, observe, broker } = fixture(t);
      const f = broker.files;
      const patch = (old: string) =>
        f.prepare(
          name,
          name === "replace_text"
            ? { path, old, new: "X" }
            : { changes: [{ path, old, new: "X" }] },
        );
      write("\uFEFFfirst\r\nsecond\r\nthird\r\n");
      observe({ start: 2, end: 2 });
      for (const old of ["first", "third", "second\n", "t\nsecond"])
        assert.throws(() => patch(old), /unredacted/);
      patch("second").apply();
      assert.equal(read(), "\uFEFFfirst\r\nX\r\nthird\r\n");
      assert.throws(() => patch("X"), /unredacted/);
      observe({}, true);
      assert.throws(() => patch("X"), /unredacted/);
      write("secret\nvisible");
      broker.config.clean = (text) => text.replaceAll("secret", "[redacted]");
      observe();
      assert.throws(() => patch("secret"), /unredacted/);
      patch("visible").apply();
      assert.equal(read(), "secret\nX");
      write("target" + "x".repeat(32000));
      observe();
      assert.throws(() => patch("target"), /unredacted/);
      write("fresh");
      observe();
      write("fresh user");
      assert.throws(() => patch("fresh"), /Conflict/);
    },
  );
}
test("G10 ordered patch tracks source boundaries through intermediate insertions, deletions and duplicate paths", (t) => {
  const { write, path, observe, broker, read } = fixture(t);
  write("a\nmiddle\nz");
  observe({ start: 2, end: 2 });
  const batch = (old: string) =>
    broker.files.prepare("apply_patch", {
      changes: [
        { path, old: "mid", new: "much-longer" },
        { path: "./" + path, old: "dle", new: "" },
        { path, old, new: "valid" },
      ],
    });
  assert.throws(() => batch("z"), /unredacted/);
  assert.throws(() => batch("much-longer\nz"), /unredacted/);
  batch("much-longer").apply();
  assert.equal(read(), "a\nvalid\nz");
});

test("G01 revoke and re-trust cannot resurrect a pending approval or old handler", async (t) => {
  const { root, config, broker, run } = fixture(t, async () => {
    config.trust(false);
    config.trust(true);
    return true;
  });
  config.settings.custom = { read: "allow", write: "ask" };
  const old = broker
    .registry("build", false)
    .find((r) => r.tool.name === "read_file")!;
  assert((await run("create_file", { path: "new", content: "test" })).denied);
  assert(!existsSync(join(root, "new")));
  await assert.rejects(
    old.handle(
      { name: "read_file", id: "later", arguments: { path: "fixture.txt" } },
      AbortSignal.timeout(1000),
      () => {},
    ),
    /changed/,
  );
});
test("G10 local reads, forged hashes and hidden ranges do not authorize a model deletion or rename", async (t) => {
  const { run, broker, path, observe, write, read } = fixture(
    t,
    async () => true,
  );
  broker.permission = "workspace";
  write("top\nbottom");
  const { hash } = JSON.parse(broker.files.read("read_file", { path }));
  await assert.rejects(
    run("replace_text", { path, hash, old: "top", new: "bad" }),
    /unredacted/,
  );
  observe({ end: 1 });
  await assert.rejects(run("delete_file", { path, hash }), /unredacted/);
  await assert.rejects(
    run("move_file", { path, hash, to: "other" }),
    /unredacted/,
  );
  assert.equal(read(), "top\nbottom");
  observe();
  assert((await run("delete_file", { path, hash })).ok);
});
