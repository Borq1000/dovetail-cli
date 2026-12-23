import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

test("R04 CLI projects survive restart and explicit autostatus off without automatic workspace writes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dt-project-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(dir, "root"),
    home = join(dir, "state");
  mkdirSync(root);
  function cli(args: string[], commands: string[] = []) {
    const out = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args],
      {
        cwd: root,
        env: { ...process.env, DOVETAIL_HOME: home, NO_COLOR: "1" },
        encoding: "utf8",
        input: [...commands, "/exit", ""].join("\n"),
        timeout: 30000,
      },
    );
    assert.ifError(out.error);
    assert.equal(out.status, 0, out.stdout + out.stderr);
    return out.stdout;
  }
  cli(["trust", "--root", "."]);
  const first = cli(
    ["--plain"],
    [
      "/autostatus",
      "/autostatus on",
      "/project set architecture Event sourcing",
      "/project set next Verify replay",
      "/context",
    ],
  );
  assert.match(first, /"autostatus":\s*false/);
  assert.match(first, /"autostatus":\s*true/);
  assert.match(first, /"compactIn":/);
  const second = cli(
    ["--plain"],
    ["/project status", "/autostatus off", "/memory help"],
  );
  assert.match(second, /Event sourcing/);
  assert.match(second, /Verify replay/);
  assert.match(second, /"autostatus":\s*false/);
  assert.match(second, /memory pin|pin ID/);
  assert.deepEqual(readdirSync(root), []);
});
