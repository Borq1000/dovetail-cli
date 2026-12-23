import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, delimiter, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const repo = fileURLToPath(new URL("../", import.meta.url));
const win = process.platform === "win32";
const temp = realpathSync.native(tmpdir());
const rel = relative(repo, temp);
assert.ok(
  isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep),
  "Set TEMP outside the repository",
);
const stage = mkdtempSync(join(temp, "dovetail-package-"));
const install = join(stage, "install");
const root = join(stage, "Тест кода с пробелами");
const home = join(stage, "state");
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const env = {};
for (const key of [
  "SystemRoot",
  "COMSPEC",
  "PATHEXT",
  "PATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOME",
  "LANG",
  "LC_ALL",
  "npm_config_cache",
  "npm_config_offline",
]) {
  if (process.env[key]) env[key] = process.env[key];
}
env.PATH = [
  dirname(process.execPath),
  ...env.PATH.split(delimiter).filter((p) => !p.includes("node_modules")),
].join(delimiter);
const cmd = (file, args, cwd, extra = {}) =>
  execFileSync(file, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    ...extra,
  });
function npm(cwd, ...args) {
  const cli = [
    process.env.npm_execpath,
    ...env.PATH.split(delimiter).map((p) =>
      join(p, "node_modules/npm/bin/npm-cli.js"),
    ),
  ].find((x) => x && x.endsWith("npm-cli.js") && existsSync(x));
  const flags = ["--no-fund", "--no-audit", "--ignore-scripts"];
  if (cli) return cmd(process.execPath, [cli, ...flags, ...args], cwd);
  if (win) throw Error("npm-cli.js missing. Run via npm script.");
  return cmd("npm", [...flags, ...args], cwd);
}
try {
  mkdirSync(install);
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const [pack] = JSON.parse(
    npm(repo, "pack", "--json", "--pack-destination", stage),
  );
  const archive = join(stage, pack.filename);
  assert.equal(dirname(archive), stage);
  const digest = createHash("sha256")
    .update(readFileSync(archive))
    .digest("hex");
  for (const entry of [
    manifest.bin.dovetail,
    "schemas/profiles.json",
    "THIRD_PARTY_NOTICES",
  ])
    assert.ok(
      pack.files.some((f) => f.path === entry),
      "Missing " + entry,
    );
  assert.ok(
    !pack.files.some((f) => /^(?:test|dist\/test|node_modules)\//.test(f.path)),
  );
  assert.deepEqual(readdirSync(install), []);
  npm(install, "install", "--prefix", install, "--prefer-offline", archive);
  const pkg = join(install, "node_modules", manifest.name);
  const cli = join(pkg, manifest.bin.dovetail);
  const bin = join(install, "node_modules/.bin/dovetail" + (win ? ".cmd" : ""));
  assert.ok(existsSync(bin));
  assert.ok(!realpathSync.native(cli).startsWith(repo));
  const runtime = { ...env, DOVETAIL_HOME: home, NO_COLOR: "1" };
  const run = (...args) =>
    cmd(process.execPath, [cli, ...args], root, { env: runtime });
  const help = win
    ? cmd(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "& .\\node_modules\\.bin\\dovetail.cmd --help; exit $LASTEXITCODE",
        ],
        install,
        { env: runtime },
      )
    : cmd(bin, ["--help"], root, { env: runtime });
  assert.match(help, /Dovetail Code/);
  assert.equal(run("--version").trim(), manifest.version);
  // Compile and run outside the checkout. The consumer only imports ./sdk.
  const sdkRoot = join(stage, "sdk-project");
  const sdkHome = join(stage, "sdk-state");
  mkdirSync(sdkRoot);
  mkdirSync(sdkHome, { mode: 0o700 });
  const sdkEnv = { ...env, DOVETAIL_HOME: sdkHome };
  cmd(process.execPath, [cli, "trust", "--root", sdkRoot], sdkRoot, { env: sdkEnv });
  copyFileSync(join(repo,"scripts/sdk-consumer.mts"),join(install,"consumer.mts"));
  cmd(process.execPath, [
    join(install,"node_modules/typescript/bin/tsc"),
    "--strict","--module","NodeNext","--target","ES2023","consumer.mts",
  ], install);
  const sdk = JSON.parse(cmd(process.execPath, ["consumer.mjs",sdkHome,sdkRoot], install, { env: sdkEnv }));
  assert.deepEqual(sdk, { version:1, paused:4, resumed:0, cancelled:true, exhausted:true });
  assert.match(run("models"), /demo/);
  run("trust", "--root", root);
  const events = run(
    "exec",
    "--profile",
    "demo",
    "--mode",
    "build",
    "--permissions",
    "workspace",
    "--json",
    "Fix discount",
  )
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const last = events.at(-1);
  assert.equal(last.type, "run.finished");
  assert.equal(last.data.code, 0);
  assert.equal(last.data.status, "completed");
  const checks = events
    .filter((e) => e.type === "tool.result" && e.data.name === "demo_test")
    .map((e) => e.data.check.exitCode);
  assert.deepEqual(checks, [1, 0]);
  const data = JSON.parse(
    readFileSync(join(root, "dovetail-demo.json"), "utf8"),
  );
  assert.deepEqual(data.rates, { student: 10, standard: 15 });
  assert.deepEqual(
    JSON.parse(readFileSync(join(root, "dovetail-demo.test.json"), "utf8")),
    { student: 10, standard: 15 },
  );
  const dbPath = join(home, "history.sqlite");
  const old = new DatabaseSync(dbPath);
  try {
    const rows = old
      .prepare("SELECT type, data FROM events WHERE session=? ORDER BY seq")
      .all(last.sessionId);
    const journal = rows.map((row) => row.type);
    // CLI JSONL is public. Each invocation also has a pair of local
    // policy receipts around its private operation journal (when present).
    assert.deepEqual(
      journal.filter((type) => !type.startsWith("operation.")),
      events.flatMap((e) => e.type === "tool.started"
        ? [e.type, "permission.automatic", "permission.outcome"]
        : [e.type]),
    );
    const expected = [
      ["read_file", "error"], ["create_file", "ok"], ["read_file", "ok"],
      ["read_file", "error"], ["create_file", "ok"], ["demo_test", "failed"],
      ["replace_text", "ok"], ["demo_test", "ok"],
    ];
    const operations = new Set();
    for (const [i,row] of rows.entries()) {
      if (row.type !== "tool.started") continue;
      const decision = JSON.parse(rows[i+1].data);
      assert.equal(decision.name, JSON.parse(row.data).name);
      assert.equal(decision.approved, true);
      assert.equal(decision.decision, "allow");
      assert.ok(decision.operationId && !operations.has(decision.operationId));
      operations.add(decision.operationId);
      let j = i + 2;
      while (rows[j].type.startsWith("operation.")) {
        assert.equal(JSON.parse(rows[j].data).operationId, decision.operationId);
        j++;
      }
      assert.equal(rows[j].type, "permission.outcome");
      const outcome = JSON.parse(rows[j].data);
      assert.equal(outcome.operationId, decision.operationId);
      assert.equal(outcome.aborted, false);
      assert.equal(outcome.revoked, false);
      const result = JSON.parse(rows.slice(j+1).find(r=>r.type==="tool.result").data);
      assert.equal(result.name, decision.name);
      assert.deepEqual([result.name, outcome.outcome], expected[operations.size - 1]);
      assert.equal(result.ok, outcome.outcome === "ok");
      if (outcome.outcome === "error") assert.match(result.content, /File not found/);
    }
    assert.equal(operations.size, 8);
    assert.deepEqual(
      journal.filter((type) => type.startsWith("operation.")),
      Array(3)
        .fill(["operation.approved", "operation.started", "operation.finished"])
        .flat(),
    );
    // Reconstruct the v1 schema from the demo database. This local fixture has no paid calls.
    old.exec("DROP TABLE budget_members; DROP TABLE budget_limits; DROP TABLE ledger; PRAGMA user_version=1");
  } finally {
    old.close();
  }
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      default: "local",
      profiles: {
        local: {
          provider: "custom",
          protocol: "chat-completions",
          baseURL: "http://127.0.0.1:1/v1",
          model: "old-profile",
        },
      },
    }),
  );
  assert.match(run("doctor"), /old-profile/);
  assert.match(run("resume", "--last", "--plain"), new RegExp(last.sessionId));
  assert.ok(readdirSync(home).some((s) => s.endsWith(".bak")));
  const upgraded = new DatabaseSync(dbPath);
  try {
    assert.ok(upgraded.prepare("PRAGMA user_version").get().user_version >= 3);
    assert.equal(
      upgraded.prepare("PRAGMA integrity_check").get().integrity_check,
      "ok",
    );
    assert.equal(
      upgraded
        .prepare(
          "SELECT count(*) n FROM events WHERE session=? AND type='run.finished'",
        )
        .get(last.sessionId).n,
      1,
    );
  } finally {
    upgraded.close();
  }
  npm(install, "uninstall", "--prefix", install, manifest.name);
  assert.ok(!existsSync(bin) && !existsSync(pkg));
  assert.ok(existsSync(dbPath) && existsSync(join(root, "dovetail-demo.json")));
  console.log(
    JSON.stringify({
      scenario: "A24",
      node: process.version,
      platform: process.platform,
      archive: pack.filename,
      bytes: pack.size,
      sha256: digest,
      checks,
      events: events.length,
      sdk,
      install: "pass",
      migration: "pass",
      uninstall: "pass",
    }),
  );
} finally {
  if (dirname(stage) === temp && realpathSync.native(stage) === stage)
    rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
}
