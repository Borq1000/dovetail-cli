import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Broker, type Approval } from "../src/broker.js";
import { Config } from "../src/config.js";
import { ApprovalBook } from "../src/security/approvals.js";
import { denialKey } from "../src/security/denials.js";
import { Store } from "../src/store/index.js";

type Policy = "accept-edits" | "auto";
const signal = () => AbortSignal.timeout(10000);
function fixture(
  t: TestContext,
  worker: boolean,
  permission: Policy,
  rules = false,
) {
  const tmp = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt-policy53-")),
  );
  function dir(name: string) {
    const path = join(tmp, name);
    fs.mkdirSync(path, { mode: 0o700 });
    return path;
  }
  const home = dir("home");
  if (rules)
    fs.writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        fileRules: [
          { operation: "create_file", path: "**", decision: "allow" },
          { operation: "create_file", path: "review", decision: "ask" },
          { operation: "create_file", path: "blocked", decision: "deny" },
        ],
        processRules: [
          {
            tool: "test",
            executable: "node",
            argv: ["--test"],
            decision: "allow",
            worker: "deny",
          },
        ],
      }),
    );
  const owner = new Config(home, dir("main"));
  owner.trust(true);
  const config = worker ? new Config(dir("private"), dir("worker")) : owner;
  if (worker) owner.bindChild(config);
  const { root } = config;
  const db = new Store(root, ":memory:");
  const image = process.env.DOVETAIL_SANDBOX_IMAGE;
  delete process.env.DOVETAIL_SANDBOX_IMAGE;
  t.after(() => {
    if (image !== undefined) process.env.DOVETAIL_SANDBOX_IMAGE = image;
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  const prompts: string[] = [];
  let answer: Approval = async () => false;
  const approve: Approval = async (detail, ...args) => {
    prompts.push(detail);
    return answer(detail, ...args);
  };
  const broker = new Broker(
    config,
    db,
    db.create("qa", "build").id,
    worker ? async () => assert.fail("Unrouted worker decision") : approve,
    permission,
  );
  if (worker) broker.approveFile = broker.approveProcess = approve;
  const call = (name: string, args: Record<string, unknown>) =>
    broker.execute({ name, arguments: args, id: "reused" }, "build", signal());
  const observe = async (path: string) => {
    const read = await call("read_file", { path });
    assert.ok(read.ok);
    broker.files.confirmReads([
      {
        role: "tool",
        callId: "reused",
        content: JSON.stringify({
          ok: true,
          untrusted: true,
          content: read.content,
        }),
      },
    ]);
  };
  return {
    owner,
    broker,
    root,
    call,
    observe,
    prompts,
    respond(fn: Approval) {
      answer = fn;
    },
    decisions: () =>
      db
        .events(broker.id)
        .filter((e) =>
          ["permission.decision", "permission.automatic"].includes(e.type),
        )
        .map((e) => e.data),
  };
}

for (const worker of [false, true]) {
  const role = worker ? "worker" : "main";
  test(
    "F044 " +
      role +
      " edits a visible span, then refuses and separately approves deletion",
    async (t) => {
      const f = fixture(t, worker, "accept-edits");
      const path = "notes.txt";
      const file = join(f.root, path);
      fs.writeFileSync(file, "before");
      await f.observe(path);
      assert(
        (await f.call("replace_text", { path, old: "before", new: "after" }))
          .ok,
      );
      assert.equal(fs.readFileSync(file, "utf8"), "after");
      await f.observe(path);
      assert.deepEqual(f.prompts, []);
      assert((await f.call("delete_file", { path })).denied);
      assert.equal(fs.readFileSync(file, "utf8"), "after");
      f.respond(async (_detail, key, grant) => {
        assert.equal(key, undefined);
        assert.equal(grant, undefined);
        return true;
      });
      assert((await f.call("delete_file", { path })).ok);
      assert(!fs.existsSync(file));
      assert.equal(f.prompts.length, 2);
    },
  );
  test(
    "F045 " +
      role +
      " distinguishes test inspection, elevated paths and actual changes",
    async (t) => {
      const f = fixture(t, worker, "auto");
      const path = "app.test.ts";
      const file = join(f.root, path);
      fs.writeFileSync(file, "before");
      await f.observe(path);
      assert.deepEqual(f.prompts, []);
      assert.equal(f.decisions()[0].risk.level, "low");
      assert((await f.call("read_file", { path: file })).denied);
      assert(
        (await f.call("replace_text", { path, old: "before", new: "after" }))
          .denied,
      );
      assert.deepEqual(
        f.decisions().map((d) => d.risk.level),
        ["low", "high", "high"],
      );
      assert.equal(f.prompts.length, 1);
      assert.equal(f.decisions()[1].decision, "deny");
      assert.match(f.decisions()[1].risk.reasons.join(), /non-local/);
      assert.match(f.prompts[0], /Auto.*high.*verification/);
      assert.equal(fs.readFileSync(file, "utf8"), "before");
    },
  );
  for (const permission of ["auto", "accept-edits"] as const) {
    const id = (permission === "auto" ? "F045 " : "F044 ") + role;
    test(
      id +
        " enforces issuer deny and one-time ask before grants or process startup",
      async (t) => {
        const f = fixture(t, worker, permission, true);
        const create = (path: string) =>
          f.call("create_file", { path, content: "text" });
        f.respond(async (_detail, key, grant) => {
          assert.equal(key, undefined);
          assert.equal(grant, undefined);
          return true;
        });
        assert((await create("blocked")).denied);
        assert(!fs.existsSync(join(f.root, "blocked")));
        assert((await create("review")).ok);
        assert.equal(fs.readFileSync(join(f.root, "review"), "utf8"), "text");
        const command = await f.call("test", {
          executable: "node",
          argv: ["--test"],
        });
        assert.equal(
          command.processDenial,
          worker ? "processRules" : "isolation",
        );
        assert.equal(f.prompts.length, 1);
        if (permission === "auto")
          assert.deepEqual(
            f.decisions().map((d) => d.risk?.level),
            ["medium", "medium", "high"],
          );
      },
    );
    test(
      id +
        " cannot reuse a registration or a pending yes after a permission round trip",
      async (t) => {
        const f = fixture(t, worker, permission, true);
        const old = f.broker
          .registry("build", false)
          .find((r) => r.tool.name === "create_file")!;
        f.respond(async () => {
          f.broker.permission = "read-only";
          f.broker.permission = permission;
          return true;
        });
        const call = {
          name: "create_file",
          id: "same",
          arguments: { path: "review", content: "draft" },
        };
        assert((await old.handle(call, signal(), () => {})).denied);
        assert(!fs.existsSync(join(f.root, "review")));
        await assert.rejects(
          old.handle(call, signal(), () => {}),
          /registration changed/i,
        );
        f.respond(async () => true);
        assert((await f.call(call.name, call.arguments)).ok);
      },
    );
  }
}

for (const permission of ["auto", "accept-edits"] as const) {
  const id = permission === "auto" ? "F045" : "F044";
  test(
    id + " only the interactive parent can approve a one-time host process",
    async (t) => {
      const f = fixture(t, false, permission);
      const child = fixture(t, true, permission);
      const command = {
        id: "host",
        name: "run_process",
        arguments: {
          executable: process.execPath,
          argv: ["-e", 'console.log("one-time")'],
        },
      };
      const run = (broker: Broker) =>
        broker.execute(command, "build", signal());
      const interactive = ({ broker }: typeof f) =>
        new Broker(
          broker.config,
          broker.db,
          broker.id,
          broker.approve,
          permission,
          true,
        );
      assert.equal((await run(f.broker)).processDenial, "isolation");
      assert.equal((await run(interactive(child))).processDenial, "isolation");
      const parent = interactive(f);
      f.respond(async (detail, scope, request) => {
        assert.equal(scope, undefined);
        assert.equal(request, undefined);
        if (permission === "auto")
          assert.match(detail, /Auto.*high.*host.*inline code/);
        if (f.prompts.length === 3) {
          f.owner.trust(false);
          f.owner.trust(true);
        }
        return f.prompts.length !== 2;
      });
      const first = await run(parent);
      assert(first.ok, first.content);
      assert.equal(JSON.parse(first.content).stdout.trim(), "one-time");
      assert((await run(parent)).denied);
      assert((await run(parent)).denied);
      assert.equal(f.prompts.length, 3);
      assert.equal(
        parent.db
          .events(parent.id)
          .filter((e) => e.type === "operation.process").length,
        1,
      );
      assert(
        !child.broker.db
          .events(child.broker.id)
          .some((e) => e.type === "operation.process"),
      );
    },
  );
  test(
    id +
      " replacing the leased config cannot switch an active worker to the issuer",
    async (t) => {
      const f = fixture(t, true, permission, true);
      const old = f.broker
        .registry("build", false)
        .find((r) => r.tool.name === "create_file")!;
      const call = {
        name: "create_file",
        id: "same",
        arguments: { path: "review", content: "draft" },
      };
      f.respond(async () => {
        assert.equal(f.broker.config.trustVersion, f.owner.trustVersion);
        f.broker.config = f.owner;
        return true;
      });
      assert((await old.handle(call, signal(), () => {})).denied);
      await assert.rejects(
        old.handle(call, signal(), () => {}),
        /registration changed/i,
      );
      assert.deepEqual(f.broker.tools("build", false), []);
      assert((await f.call(call.name, call.arguments)).denied);
      assert(!fs.existsSync(join(f.root, "review")));
      assert(!fs.existsSync(join(f.owner.root, "review")));
    },
  );
}

test("F045 only the main role can obtain a repeat grant for the exact ordinary write", async (t) => {
  for (const worker of [false, true]) {
    const f = fixture(t, worker, "auto");
    const grants = new ApprovalBook(f.owner.home, f.owner.root);
    const generation = f.owner.trustVersion;
    const args = { path: "notes.txt", content: "first" };
    const create = () => f.call("create_file", args);
    let rule: string | undefined;
    f.respond(async (_msg, scope, request) => {
      if (worker) {
        assert.equal(request, undefined);
        assert.equal(scope, undefined);
      } else {
        assert(request);
        rule = grants.save("project", generation, request, []);
      }
      args.path = "package.json";
      return true;
    });
    assert((await create()).ok);
    assert.equal(fs.readFileSync(join(f.root, "notes.txt"), "utf8"), "first");
    f.respond(
      async (_msg, _scope, request) =>
        !!request && !!grants.consume(generation, request),
    );
    assert((await create()).denied);
    assert.match(f.prompts.at(-1)!, /Auto.*high/);
    assert(!fs.existsSync(join(f.root, "package.json")));
    args.path = "notes.txt";
    fs.unlinkSync(join(f.root, args.path));
    args.content = "changed";
    assert((await create()).denied);
    args.content = "first";
    const key = denialKey(
      { id: "same", name: "create_file", arguments: args },
      f.owner.root,
      "file",
    );
    const denial = f.owner.denials.save("create_file", key);
    assert.equal((await create()).projectDenial, denial);
    assert.equal(f.prompts.length, 3);
    f.owner.denials.unblock(denial);
    if (rule) {
      assert((await create()).ok);
      assert.equal(grants.revoke(rule), 1);
      fs.unlinkSync(join(f.root, args.path));
    }
    assert((await create()).denied);
    assert(!fs.existsSync(join(f.root, args.path)));
  }
});
