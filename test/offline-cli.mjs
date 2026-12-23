import { spawnSync, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Called by linux-verify.sh in a private --network=none namespace after npm ci.
// No host credentials, Git checkout, inherited environment or listening mock.
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
const counters = () => readFileSync("/proc/net/dev", "utf8");
const root = "/tmp/offline";
const launcher = root + "/guard";
const cli = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
mkdirSync(root);
mkdirSync(root + "/project");
execFileSync("gcc", [
  "-Wall",
  "-Werror",
  "-o",
  launcher,
  "test/offline-guard.c",
]);
const env = {
  HOME: root,
  DOVETAIL_HOME: root + "/state",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
};
function guarded(args, input = "") {
  const result = spawnSync(launcher, [process.execPath, ...args], {
    cwd: root + "/project",
    env,
    input,
    encoding: "utf8",
    timeout: 20000,
  });
  assert.ifError(result.error);
  return result;
}
for (const host of ["127.0.0.1", "::1"]) {
  const probe = guarded([
    "-e",
    "require('node:net').connect(9, process.argv[1])",
    host,
  ]);
  assert.equal(probe.signal, "SIGSYS", probe.stderr);
}
function run(args, input) {
  const result = guarded([cli, ...args], input);
  assert.equal(
    result.status,
    0,
    result.signal || result.stderr + result.stdout,
  );
  return result.stdout;
}
const before = counters();
run(["trust", "--root", "."]);
const events = run([
  "exec",
  "--json",
  "--mode",
  "build",
  "--permissions",
  "workspace",
  "fix",
])
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
assert.equal(events.at(-1).data.status, "completed");
assert.deepEqual(
  events.at(-1).data.checks.map((check) => check.exitCode),
  [1, 0],
);
const id = events[0].sessionId;
assert.ok(id);
const history = run(
  ["resume", "--last", "--plain"],
  "/sessions\n/status\n/diff\n/exit\n",
);
assert.match(history, /offline demo/);
assert.ok(history.includes(id));
assert.match(history, /dovetail-demo\.json/);
assert.equal(counters(), before);
console.log(
  "PASS A01 demo 1 -> 0, resumed history, IPv4/IPv6 controls SIGSYS, no interface traffic",
);
