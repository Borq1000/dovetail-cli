import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { ApprovalBook } from "../src/security/approvals.js";
import { Store } from "../src/store/index.js";

test("F074 restart links operation IDs and grants, scopes, denials, outcomes and concurrent history pages", async (t) => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-history-")));
  const root = join(temp, "project"),
    home = join(temp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  let db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const cfg = new Config(home, root);
  cfg.trust(true);
  const id = db.create("demo", "build").id;
  let rule = "",
    confirmations = 0;
  const book = new ApprovalBook(home, root);
  const broker = new Broker(
    cfg,
    db,
    id,
    async (_text, _scope, request) => {
      if (!request) return false;
      if (book.consume(cfg.trustVersion, request)) return true;
      if (++confirmations > 1) return false;
      rule = book.save("project", cfg.trustVersion, request, []);
      return true;
    },
    "ask",
  );
  const signal = AbortSignal.timeout(15000);
  const name = "fixture-secret-path.txt";
  const put = () =>
    broker.execute(
      {
        name: "create_file",
        id: "private-provider-id",
        arguments: { path: name, content: "private-fixture-content" },
      },
      "build",
      signal,
    );
  assert((await put()).ok);
  unlinkSync(join(root, name));
  assert((await put()).ok);
  assert.equal(confirmations, 1);
  assert.equal(new ApprovalBook(home, root).revoke(rule), 1);
  unlinkSync(join(root, name));
  assert((await put()).denied);
  assert.equal(confirmations, 2);
  broker.permission = "workspace";
  assert((await put()).ok);
  const started = db
    .events(id)
    .filter((e) => e.type === "operation.started")
    .map((e) => e.data.operationId);
  assert.equal(new Set(started).size, 3);
  assert(
    !JSON.stringify(
      db.events(id).filter((e) => e.type.startsWith("permission.")),
    ).includes("private-"),
  );
  for (let i = 0; i < 24; i++)
    db.append(id, "permission.decision", {
      name: "legacy",
      arguments: "private-stuff",
    });
  db.close();
  db = new Store(root, home);
  const latest = db.approvalHistory(id);
  assert.equal(latest.items.length, 25);
  assert.ok(latest.earlier);
  assert(!JSON.stringify(latest).includes("private-"));
  db.resume(id);
  db.append(id, "permission.rule", {
    decision: "revoke",
    rule: "all",
    count: 0,
  });
  const older = db.approvalHistory(
    id,
    Number(latest.earlier.split(" ").at(-1)),
  );
  assert.equal(older.earlier, undefined);
  const items = [...older.items, latest.items[0]].filter(
    (row) => "operationId" in row,
  );
  assert.equal(items.length, 4);
  assert.deepEqual(
    items.map((row) => row.source),
    ["grant-save", "grant-use", "prompt", "policy"],
  );
  assert.deepEqual(
    items.map((row) => row.scope),
    ["project", "project", "once", "operation"],
  );
  assert.deepEqual(
    items.map((row) => row.rule),
    [rule, rule, undefined, undefined],
  );
  assert.deepEqual(
    items.map((row) => row.outcome),
    ["ok", "ok", "denied", "ok"],
  );
  assert.deepEqual(
    items.filter((row) => row.approved).map((row) => row.operationId),
    started,
  );
  assert(items.every((row) => row.agent === "main" && row.operationId));
  assert.equal(new Set(items.map((row) => row.operationId)).size, 4);
  assert.doesNotMatch(JSON.stringify(items), /private-|fixture-secret-path/);
  assert.throws(() => db.approvalHistory(id, 0));
});
