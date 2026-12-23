import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const lab = { url: "http://127.0.0.1:1/mcp", allowTools: ["echo"] };
const add = "add lab " + JSON.stringify(lab);
const edit = "edit lab " + JSON.stringify({ ...lab, allowTools: [] });

function fixture(t: TestContext) {
  const dir = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-mcp-config-")),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(dir, "home");
  const root = join(dir, "repo");
  for (const path of [home, root]) mkdirSync(path, { mode: 0o700 });
  const file = join(home, "mcp.json");
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    DOVETAIL_HOME: home,
    NO_COLOR: "1",
  };
  const trust = spawnSync(process.execPath, [cli, "trust", "--root", root], {
    cwd: root,
    env,
    windowsHide: true,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.ifError(trust.error);
  assert.equal(trust.status, 0, trust.stderr);

  // Only the outer CLI gets the preload. Stop it at a real filesystem
  // boundary, then either exit without unwinding or run a second, unmodified
  // CLI to completion. The scheduler cannot hide the check/rename race.
  const preload = join(dir, "interrupt.cjs");
  const transcript = join(dir, "other.txt");
  writeFileSync(
    preload,
    String.raw`
    const fs = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const { DT_PHASE, DT_OTHER, DT_TRANSCRIPT } = process.env;
    const target = file => /[\\/]mcp(?:-[a-f0-9]{64})?\.json$/.test(String(file));
    let fired = false;
    function interrupt(phase) {
      if (phase !== DT_PHASE || fired) return;
      fired = true;
      if (!DT_OTHER) process.exit(91);
      const peer = spawnSync(process.execPath, process.argv.slice(1), {
        input: "/mcp " + DT_OTHER + "\n/exit\n", timeout: 20000,
        windowsHide: true, encoding: "utf8"
      });
      if (peer.status !== 0) throw peer.error || Error(peer.stderr);
      fs.writeFileSync(DT_TRANSCRIPT, peer.stdout);
    }
    const { readFileSync, renameSync } = fs;
    fs.readFileSync = function(file, ...args) {
      const data = readFileSync(file, ...args);
      if (target(file)) interrupt("read");
      return data;
    };
    fs.renameSync = function(from, to) {
      if (target(to)) interrupt("before");
      renameSync(from, to);
      if (target(to)) interrupt("after");
    };
    require("node:module").syncBuiltinESMExports();
  `,
  );

  function run(commands: string[], phase = "", other = "") {
    const child = spawnSync(
      process.execPath,
      [
        ...(phase ? ["--require", preload] : []),
        cli,
        "--plain",
        "--root",
        root,
        "--mode",
        "build",
        "--profile",
        "demo",
      ],
      {
        cwd: root,
        env: {
          ...env,
          DT_PHASE: phase,
          DT_OTHER: other,
          DT_TRANSCRIPT: transcript,
        },
        windowsHide: true,
        encoding: "utf8",
        timeout: 30000,
        input: commands.map((c) => "/mcp " + c + "\n").join("") + "/exit\n",
      },
    );
    assert.ifError(child.error);
    assert.equal(
      child.status,
      phase && !other ? 91 : 0,
      child.stderr + child.stdout,
    );
    return child.stdout;
  }
  return { run, file, peer: () => readFileSync(transcript, "utf8") };
}

test("F106 /mcp add, edit and remove survive CLI restarts, invalid inputs preserve the file", (t) => {
  const { run, file } = fixture(t);
  assert.match(run([add]), /MCP add lab/);
  const first = run(["list", edit]);
  assert.match(first, /"id":"lab".*"allowTools":\["echo"\].*"scope":"global"/);
  assert.match(first, /MCP edit lab/);
  const before = readFileSync(file);
  const invalid = run([
    "list",
    'edit lab {"url":42}',
    "edit lab PRIVATE_INPUT",
  ]);
  assert.match(invalid, /"id":"lab".*"allowTools":\[\]/);
  assert.match(invalid, /Invalid mcp.json/);
  assert.match(invalid, /Invalid MCP server JSON/);
  assert.doesNotMatch(invalid, /PRIVATE_/);
  assert.deepEqual(readFileSync(file), before);
  assert.match(run(["remove lab"]), /MCP remove lab/);
  assert.match(run(["list"]), /^\[\]$/m);
  writeFileSync(file, "PRIVATE_INVALID_CONFIG");
  const malformed = run([add]);
  assert.match(malformed, /Invalid mcp.json/);
  assert.doesNotMatch(malformed, /MCP add lab|PRIVATE_/);
  assert.equal(readFileSync(file, "utf8"), "PRIVATE_INVALID_CONFIG");
});

test("F106 a second CLI cannot lose an acknowledged update between final check and rename", (t) => {
  const { run, file, peer } = fixture(t);
  writeFileSync(file, JSON.stringify({ version: 1, servers: { lab } }));
  const extra = "add other " + JSON.stringify(lab);
  assert.match(run([extra], "before", "disable lab"), /MCP add other/);
  const other = peer();
  const servers = JSON.parse(readFileSync(file, "utf8")).servers;
  assert.ok(servers.other);
  assert.doesNotMatch(other, /MCP disable lab/);
  assert.match(other, /Config busy, retry/);
  assert.deepEqual(servers.lab, lab);
  const retry = run(["disable lab", "list"]);
  assert.match(retry, /MCP disable lab/);
  assert.match(retry, /"id":"lab".*"status":"disabled"/);
  assert.deepEqual(
    JSON.parse(readFileSync(file, "utf8")).servers.other,
    servers.other,
  );
});

test("F106 CLI merges concurrent changes to another ID and rejects stale removal", (t) => {
  const { run, file, peer } = fixture(t);
  writeFileSync(file, JSON.stringify({ version: 1, servers: { lab } }));
  const extra = "add other " + JSON.stringify(lab);
  const first = run([extra], "read", "disable lab");
  assert.match(peer(), /MCP disable lab/);
  assert.match(first, /MCP add other/);
  const initial = JSON.parse(readFileSync(file, "utf8")).servers;
  assert.equal(initial.lab.disabled, true);
  assert.ok(initial.other);
  const stale = run(["remove lab"], "read", "enable lab");
  assert.match(peer(), /MCP enable lab/);
  assert.match(stale, /Config changed, retry/);
  const final = JSON.parse(readFileSync(file, "utf8")).servers;
  assert.equal(final.lab.disabled, false);
  assert.notEqual(final.lab.revision, initial.lab.revision);
  assert.deepEqual(final.other, initial.other);
});

test("F106 project config survives process exit on either side of atomic rename", (t) => {
  const { run } = fixture(t);
  const update = "--project " + edit;
  assert.match(run(["--project " + add]), /MCP add lab.*project/);
  run([update], "before");
  assert.match(
    run(["list"]),
    /"id":"lab".*"allowTools":\["echo"\].*"scope":"project"/,
  );
  run([update], "after");
  const restarted = run(["list", "--project remove lab"]);
  assert.match(restarted, /"id":"lab".*"allowTools":\[\].*"scope":"project"/);
  assert.match(restarted, /MCP remove lab.*project/);
  assert.match(run(["list"]), /^\[\]$/m);
});

test("F106 stale add conflicts after a second CLI has added and removed the same ID", (t) => {
  const { run, file, peer } = fixture(t);
  writeFileSync(file, JSON.stringify({ version: 1, servers: {} }));
  const stale = run([add], "read", add + "\n/mcp remove lab");
  assert.match(peer(), /MCP add lab/);
  assert.match(peer(), /MCP remove lab/);
  assert.match(stale, /Config changed, retry/);
  const after = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(after).servers, {});
  assert.doesNotMatch(after, /127\.0\.0\.1|echo|lab/);
  assert.match(run([add]), /MCP add lab/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).removedRevisions, {});
});
