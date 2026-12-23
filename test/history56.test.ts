import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { workspaceKey } from "../src/security/workspace.js";
import { Store } from "../src/store/index.js";
import { sha } from "../src/tools/files.js";
import { FileTools } from "../src/tools/index.js";

test("F221 stale project approval leaves both history and policy alone", () => {
  const db = new Store(".", ":memory:");
  try {
    const retained = db.create("demo");
    const sessions = db.list();
    const added = db.create("demo");
    let revocations = 0;
    const clearPolicies = () => {
      revocations++;
    };
    assert.throws(
      () => db.forgetProject({ sessions, clearPolicies }),
      /Session list changed/,
    );
    assert.equal(revocations, 0);
    assert.deepEqual(db.list(), [added, retained]);
    db.forgetProject({ sessions: db.list(), clearPolicies });
    assert.equal(revocations, 1);
    assert.deepEqual(db.list(), []);
  } finally {
    db.close();
  }
});

test("F218 /history pages sparse UTF-8 matches and marks messages before transfer", (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-history-")));
  const root = join(tmp, "project");
  const home = join(tmp, "state");
  mkdirSync(root);
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const db = new Store(root, home);
  const { id } = db.create("other");
  const old = db.append(id, "message.user", { content: "Тема A" });
  db.transfer(id, "demo", "approved");
  const next = db.append(id, "message.assistant", { content: "Тема B" });
  for (let n = 0; n < 99; n++) {
    db.append(id, "tool.result", { content: "Тема internal" });
    db.append(id, "message.user", { content: "Тема " + n });
  }
  db.append(id, "message.user", { content: "unrelated" });
  db.close();
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const output = execFileSync(
    process.execPath,
    [cli, "resume", id, "--plain"],
    {
      cwd: root,
      env: { ...process.env, DOVETAIL_HOME: home },
      encoding: "utf8",
      input:
        [
          "/history тема",
          "/history --before " + next.seq + " тема",
          "/history --before 0",
          "/exit",
        ].join("\n") + "\n",
    },
  );
  assert.match(output, new RegExp("/history --before " + next.seq + " тема"));
  const history = output.slice(output.indexOf('"role": "message.assistant"'));
  assert.equal(history.match(/"text": "Тема /g)?.length, 101);
  assert.doesNotMatch(history, /internal|unrelated/);
  assert.match(history, /"text": "Тема B",\s*"rewindable": true/);
  assert.match(history, new RegExp('"seq": ' + old.seq + ","));
  assert.match(history, /"text": "Тема A",\s*"rewindable": false/);
  assert.match(history, /Use \/history/);
});

test("F218 F221 an interrupted patch survives rewind and both forget scopes after manual operation reconciliation", (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-history-")));
  const root = join(tmp, "project");
  const home = join(tmp, "state");
  mkdirSync(root);
  let db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const { id } = db.create("demo");
  const { seq } = db.append(id, "message.user", { content: "keep me" });
  db.begin(id, "pending-edit", { name: "create_file", path: "a" });
  new FileTools(root, home, id)
    .prepare("create_file", { path: "a", content: "keep" })
    .apply();
  const manifest = join(
    home,
    "patches",
    sha(workspaceKey(home, root)),
    sha(id),
    "history.json",
  );
  const history = JSON.parse(readFileSync(manifest, "utf8"));
  const pending = JSON.stringify({
    ...history,
    done: [],
    pending: { kind: "edit", tx: history.done[0] },
  });
  writeFileSync(manifest, pending);
  db.reconcileOperation(id, "pending-edit", "checked file", "manual");
  db.close();
  db = new Store(root, home);
  db.resume(id);
  assert.deepEqual(db.outstanding(), []);
  assert.throws(() => db.forget(id), /recover/);
  assert.throws(() => db.forgetProject(), /recover/);
  assert.throws(() => db.rewind(id, seq), /recover/);
  assert.equal(db.list().length, 1);
  assert.equal(db.resume().id, id);
  assert.equal(readFileSync(manifest, "utf8"), pending);
  assert.equal(readFileSync(join(root, "a"), "utf8"), "keep");
  writeFileSync(manifest, JSON.stringify(history));
  db.forget(id);
  assert.deepEqual(db.list(), []);
});
