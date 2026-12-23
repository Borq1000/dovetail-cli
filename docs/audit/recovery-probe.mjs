// Characterization of revision 4e0762f. No model, network or real project.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Config } from "../../dist/src/config.js";
import { Store } from "../../dist/src/store/index.js";
import { FileTools } from "../../dist/src/tools/index.js";
import { Terminal } from "../../dist/src/tui/index.js";
import { interactive } from "../../dist/src/interactive.js";

const temp = realpathSync.native(tmpdir());
const base = realpathSync.native(mkdtempSync(join(temp, "dt-audit-recovery-")));
const root = join(base, "synthetic-project");
const home = join(base, "state");
const path = join(root, "fixture.txt");
const read = () => readFileSync(path, "utf8");
let db;
try {
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(path, "user-original");
  const config = new Config(home, root);
  const external = new Config(home, root);
  config.trust(true);
  db = new Store(root, home);
  const session = db.create("demo", "build");
  const id = session.id;
  const stats = {};
  const shown = [];
  for (const s of [process.stdin, process.stdout])
    Object.defineProperty(s, "isTTY", { value: true, configurable: true });
  Terminal.prototype.write = function (value) {
    shown.push(String(value));
  };
  Terminal.prototype.run = async function (dispatch) {
    const command = async (line, answer, expectedPreview, revoke = false) => {
      let prompts = 0;
      const start = shown.length;
      this.ask = async () => {
        prompts++;
        assert.equal(prompts, 1, "unexpected repeat");
        assert.ok(answer, "unexpected question");
        assert.match(shown.slice(start).join("\n"), expectedPreview);
        if (revoke) {
          assert(config.trusted);
          external.trust(false);
          assert(!config.trusted);
        }
        return answer;
      };
      await dispatch(line, new AbortController().signal);
      assert.equal(prompts, answer ? 1 : 0, line);
      return shown.slice(start).join("\n");
    };
    await command("/checkpoint baseline");
    const files = new FileTools(root, home, id);
    files.read("read_file", { path: "fixture.txt" });
    files
      .prepare("replace_text", {
        path: "fixture.txt",
        old: "user-original",
        new: "agent-patch",
      })
      .apply();
    assert.equal(read(), "agent-patch");
    await command("/undo", "no", /fixture\.txt/);
    assert.equal(read(), "agent-patch");
    stats.declinePreservedEdit = true;
    external.trust(false);
    await command("/undo");
    assert.equal(read(), "agent-patch");
    stats.revocationBeforeCommandBlocked = true;
    external.trust(true);
    await command("/checkpoint restore baseline", "yes", /fixture\.txt/, true);
    assert(!config.trusted);
    assert.equal(read(), "agent-patch");
    stats.revocationDuringCheckpointBlocked = true;
    external.trust(true);
    await command("/undo", "yes", /fixture\.txt/, true);
    assert(!config.trusted);
    assert.equal(read(), "user-original");
    stats.undoAppliedAfterRevocation = true;
    external.trust(true);
    await command("/redo", "yes", /fixture\.txt/, true);
    assert(!config.trusted);
    assert.equal(read(), "agent-patch");
    stats.redoAppliedAfterRevocation = true;
    external.trust(true);
    const action = { name: "synthetic-effect" };
    db.begin(id, "first", action);
    assert.throws(() => db.begin(id, "blocked", action), /unknown/);
    await command("/clear");
    const next = db.list().find((row) => row.id !== id);
    assert(next);
    stats.originalUnknown = db.unknown(id).length;
    stats.newSessionUnknown = db.unknown(next.id).length;
    assert.equal(stats.originalUnknown, 1);
    assert.equal(stats.newSessionUnknown, 0);
    db.begin(next.id, "second", action);
    assert.equal(db.unknown(next.id).length, 1);
    stats.newSessionAllowsSameArgs = true;
    db.finish(next.id, "second", { synthetic: true });
    const preview = await command("/forget " + id, "no", /"ops":/);
    assert.equal(db.unknown(id).length, 1);
    stats.forgetShowsUnknownId = preview.includes("first");
    stats.forgetShowsUnknownName = preview.includes(action.name);
    await command("/forget " + id, "yes", /"ops":/);
    assert(!db.list().some((row) => row.id === id));
    assert.equal(read(), "agent-patch");
    stats.forgetRemovedOriginal = true;
    stats.forgetPreservedFile = true;
  };
  await interactive({
    db,
    session,
    config,
    permission: "ask",
    plain: true,
    limits: { maxSteps: 1, maxActions: 1, timeoutMs: 1000 },
  });
  db.close();
  db = new Store(root, home);
  assert(!db.list().some((row) => row.id === id));
  stats.originalMissingAfterReopen = true;
  const view = new DatabaseSync(join(home, "history.sqlite"), {
    readOnly: true,
  });
  try {
    stats.remainingOriginalOps = view
      .prepare("SELECT count(*) AS n FROM ops WHERE session=?")
      .get(id).n;
    assert.equal(stats.remainingOriginalOps, 0);
  } finally {
    view.close();
  }
  console.log(JSON.stringify(stats, null, 2));
} finally {
  db?.close();
  if (
    dirname(base) === temp &&
    basename(base).startsWith("dt-audit-recovery-") &&
    realpathSync.native(base) === base
  )
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}
