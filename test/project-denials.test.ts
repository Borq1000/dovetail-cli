import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker, type Approval } from "../src/broker.js";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { denialKey } from "../src/security/denials.js";
import { ApprovalBook } from "../src/security/approvals.js";

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-refuse-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const dir = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const root = dir("repo"),
    home = dir("private");
  const config = new Config(home, root);
  config.trust(true);
  function open(cfg: Config, approve: Approval) {
    const db = new Store(cfg.root, ":memory:");
    t.after(() => db.close());
    return new Broker(cfg, db, db.create("demo", "build").id, approve, "ask");
  }
  return { dir, root, home, config, open };
}

const content = "PRIVATE_PAYLOAD_279";
const create = (b: Broker, path = "blocked.txt", reverse = false) =>
  b.execute(
    {
      id: reverse ? "another" : "first",
      name: "create_file",
      arguments: reverse ? { content, path } : { path, content },
    },
    "build",
    AbortSignal.timeout(5000),
  );

test("F070 exact denial survives reopening, trust rotation and grant clearing across private checkouts", async (t) => {
  const { dir, root, home, config, open } = fixture(t);
  const once = open(config, async () => false);
  assert((await create(once)).denied);
  assert.deepEqual(config.denials.list(), []);
  const refusing = open(config, async (_msg, _s, _r, _e, deny) => {
    assert(deny);
    deny();
    return false;
  });
  const result = await create(refusing);
  const rule = result.projectDenial;
  assert(rule && result.denied && !existsSync(join(root, "blocked.txt")));
  assert(!JSON.stringify(config.denials.list()).includes(content));
  const file = readdirSync(home).find((f) => f.startsWith("denials-"));
  assert(file && !readFileSync(join(home, file)).includes(content));
  new ApprovalBook(home, root).revoke("all");
  config.trust(false);
  config.trust(true);
  const parent = new Config(home, root);
  const child = new Config(dir("privateCopy"), dir("child"));
  parent.bindChild(child);
  const nested = new Config(dir("nestedHome"), dir("nested"));
  nested.inheritConfiguration(child);
  for (const cfg of [parent, child, nested]) {
    const broker = open(cfg, async () =>
      assert.fail("must deny before prompting"),
    );
    broker.permission = "workspace";
    const denied = await create(broker, "./blocked.txt", true);
    assert.equal(denied.projectDenial, rule);
    assert.match(denied.content, /Denied by project rule/);
    assert(!existsSync(join(cfg.root, "blocked.txt")));
    const rows = broker.db.events(broker.id);
    assert(!rows.some((e) => e.type === "operation.approved"));
    assert(
      rows.some(
        (e) =>
          e.type === "permission.decision" &&
          e.data.rule === rule &&
          e.data.reason === "project-deny",
      ),
    );
    assert((await create(broker, "neighbor.txt")).ok);
    assert.equal(readFileSync(join(cfg.root, "neighbor.txt"), "utf8"), content);
  }
  const different = new Config(home, dir("other"));
  different.trust(true);
  assert((await create(open(different, async () => true))).ok);
  assert.equal(parent.denials.unblock("all"), false);
  assert.equal(parent.denials.unblock(rule), true);
  assert((await create(open(child, async () => true))).ok);
});

test("F070 concurrent denial beats pending approval and survives argument edits", async (t) => {
  const { config, root, home, open } = fixture(t);
  const other = new Config(home, root);
  const peer = open(other, async (_m, _s, _r, _e, deny) => {
    deny!();
    return false;
  });
  const waiting = open(config, async () => {
    assert((await create(peer)).denied);
    return true;
  });
  assert((await create(waiting)).projectDenial);
  let prompts = 0;
  const revising = open(config, async (_msg, _s, _r, edit) => {
    prompts++;
    edit!.update = JSON.stringify({ path: "blocked.txt" });
    return false;
  });
  assert((await create(revising, "initial.txt")).projectDenial);
  assert.equal(prompts, 1);
  assert(!existsSync(join(root, "initial.txt")));
  assert(!existsSync(join(root, "blocked.txt")));
});

test("F070 refusal saved in a worker applies to the parent and outlives the private journal", async (t) => {
  const { config, root, open, dir } = fixture(t);
  const child = new Config(dir("workerHome"), dir("checkout"));
  config.bindChild(child);
  const worker = open(child, async (_msg, _s, _r, _e, deny) => {
    deny!();
    return false;
  });
  const receipts: Record<string, unknown>[] = [];
  worker.onProjectDenial = (receipt) => receipts.push(receipt);
  const result = await create(worker);
  assert(result.projectDenial);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].rule, result.projectDenial);
  assert(!JSON.stringify(receipts).includes(content));
  assert(!readdirSync(child.home).some((file) => file.startsWith("denials-")));
  const parent = open(config, async () =>
    assert.fail("denial must precede any grant lookup"),
  );
  assert.equal((await create(parent)).projectDenial, result.projectDenial);
  assert(!existsSync(join(root, "blocked.txt")));
});

test("F070 process identity preserves argv and environment without depending on checkout or key order", (t) => {
  const { root, dir } = fixture(t);
  const key = (args: object, cwd = root) =>
    denialKey(
      {
        name: "test",
        id: "n",
        arguments: { executable: "fixture", argv: ["one", "two"], ...args },
      },
      cwd,
      "process",
    );
  assert.equal(key({}), key({ cwd: ".", env: {} }, dir("copy")));
  assert.equal(
    key({ env: { CI: "1", TZ: "UTC" } }),
    key({ env: { TZ: "UTC", CI: "1" } }),
  );
  assert.notEqual(key({}), key({ argv: ["one two"] }));
  assert.notEqual(key({}), key({ env: { CI: "1" } }));
});
