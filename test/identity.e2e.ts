import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("G01 G06 CLI does not expose a prior project's history to a new trusted folder at its address", (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-ident-cli-")));
  const home = join(tmp, "state"),
    root = join(tmp, "Пример 1"),
    old = join(tmp, "previous");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));
  mkdirSync(root);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  function visit(args: string[], ok = true) {
    const p = spawnSync(process.execPath, [cli, "--root", root, ...args], {
      env: { ...process.env, DOVETAIL_HOME: home, NO_COLOR: "1" },
      cwd: root,
      timeout: 30000,
      input: "",
      encoding: "utf8",
      windowsHide: true,
    });
    assert.ifError(p.error);
    assert.equal(p.status === 0, ok, p.stderr + p.stdout.slice(-500));
    return ok ? p.stdout : p.stdout + p.stderr;
  }
  const list = () => JSON.parse(visit(["sessions", "MARKER_OF_OLD_PROJECT"]));
  visit(["trust"]);
  visit([
    "exec",
    "--permissions",
    "read-only",
    "--mode",
    "plan",
    "MARKER_OF_OLD_PROJECT",
  ]);
  const sessions = list();
  assert.equal(sessions.length, 1);
  const id = sessions[0].id;
  renameSync(root, old);
  mkdirSync(root);
  assert.deepEqual(list(), []);
  visit(["trust"]);
  assert.deepEqual(list(), []);
  const declined = visit(["resume", id, "--plain"], false);
  assert.match(declined, /No matching session/);
  assert.doesNotMatch(declined, /MARKER_OF_OLD_PROJECT/);
  renameSync(root, join(tmp, "new"));
  renameSync(old, root);
  visit(["trust"]);
  assert.equal(list()[0].id, id);
});
