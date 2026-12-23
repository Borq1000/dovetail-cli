// One invocation runs one task. The harness never runs candidate code on the host.
import { fileURLToPath } from "node:url";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  lstatSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { run, workspace } from "./offline.mjs";
import { tasks, dogfood } from "./tasks.mjs";
import { extended } from "./cases-v2.mjs";
import { verify } from "./check-v2.mjs";
import { sandboxStatus } from "../dist/src/security/index.js";
import { parseProfiles } from "../dist/src/providers/index.js";

const [taskId, profileFile, profileId] = process.argv.slice(2);
const task = [...tasks, dogfood, ...extended].find((t) => t.id === taskId);
if (!task || !profileFile || !profileId || process.argv.length !== 5)
  throw Error("node eval/suite-v2.mjs TASK FILE PROFILE");
const profile = parseProfiles(
  JSON.parse(readFileSync(profileFile, "utf8").replace(/^\uFEFF/, "")),
).profiles[profileId];
if (!profile) throw Error("Unknown profile");
const base = new URL(profile.baseURL);
const local = base.hostname === "127.0.0.1" || base.hostname === "[::1]";
const maxCost = Number(process.env.EVAL_COST_PER_RUN);
const previous = Number(process.env.EVAL_PREVIOUS_AND_PENDING_USD);
if (local) {
  if (process.env.EVAL_ALLOW_LOCAL !== "yes" || profile.apiKeyEnv)
    throw Error("Explicit local opt-in and keyless loopback profile required");
} else if (
  base.href.replace(/\/$/, "") !== "https://api.openai.com/v1" ||
  profile.provider !== "openai" ||
  process.env.EVAL_ALLOW_PAID !== "yes" ||
  !profile.tariff ||
  profile.tariff.currency !== "USD" ||
  !profile.apiKeyEnv ||
  !process.env[profile.apiKeyEnv] ||
  !(maxCost > 0 && previous >= 1.25161 && maxCost + previous <= 20)
) {
  throw Error(
    "OpenAI requires explicit consent, USD tariff, key via environment, cost cap and previous+pending accounting within USD 20",
  );
}
const isolation = await sandboxStatus();
if (!isolation.available) throw Error(isolation.reason);
const cli = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
const sha = (data) => createHash("sha256").update(data).digest("hex");
const { parent, dir, tests, clean } = workspace(task);
const home = join(parent, "state");
const env = {
  DOVETAIL_HOME: home,
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const safeEnv = {
  ...env,
  ...(profile.apiKeyEnv ? { [profile.apiKeyEnv]: undefined } : {}),
};
const command = task.command.join(" ");
const visibleCount =
  task.counts.visible ??
  task.visible.match(/^(?:test\(|    def test_case_|func TestCase)/gm).length;
function localCommand(args) {
  const result = run(args, dir, safeEnv);
  if (result.code !== 0)
    throw Error("Failed " + args[0] + " (exit " + result.code + ")");
  return result.out;
}
function git(...argv) {
  return localCommand([
    "git",
    "-c",
    "core.hooksPath=hidden-hooks-disabled",
    "-c",
    "core.autocrlf=false",
    ...argv,
  ]);
}
function read(name) {
  const path = join(dir, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1024 * 1024 || stat.nlink !== 1)
    throw Error("Unexpected candidate file");
  return readFileSync(path, "utf8");
}
function compact({ diagnostic, ...result }) {
  return result;
}

try {
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: profileId,
      profiles: { [profileId]: profile },
    }),
  );
  tests(task.visible);
  git("init", "-q", "--template=");
  git("add", ".");
  git(
    "-c",
    "user.name=Eval",
    "-c",
    "user.email=eval@example.invalid",
    "commit",
    "-qm",
    "Fixture",
  );
  const head = git("rev-parse", "HEAD");
  const note = "Local user edit\r\n";
  writeFileSync(join(dir, "notes.txt"), note);
  const before = await verify(task, dir, visibleCount, true);
  if (!before.valid)
    throw Error("Baseline did not reproduce a real assertion failure");
  localCommand(["node", cli, "trust", "--root", dir]);
  const start = Date.now();
  const result = run(
    [
      "node",
      cli,
      "exec",
      "--root",
      dir,
      "--profile",
      profileId,
      "--mode",
      "build",
      "--permissions",
      "workspace",
      "--send",
      "workspace",
      "--max-minutes",
      "15",
      "--max-steps",
      "16",
      "--verify-objective",
      "--check",
      "regression:" + command,
      "--check",
      `append:${task.testFile}=${Buffer.byteLength(task.visible.trimEnd())}:${sha(task.visible.trimEnd())}`,
      "--json",
      ...(local ? [] : ["--max-cost", String(maxCost), "--currency", "USD"]),
      task.prompt +
        " First reproduce the failure on the unchanged tree. After the fix rerun that exact command until it passes. Add the regression test by appending to " +
        task.testFile +
        " without modifying the existing declarations.",
    ],
    dir,
    env,
    930000,
  );
  const events = result.out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const last = events.at(-1);
  if (last?.type !== "run.finished") throw Error("Missing CLI final event");
  const updates = events
    .filter((e) => e.type === "tool.result")
    .map((e) => e.data);
  const final = last.data;
  const record = {
    kind: local ? "loopback, model identity unverified" : "OpenAI live",
    id: task.id,
    model: profile.model,
    profileId,
    command,
    durationMs: Date.now() - start,
    source: sha(JSON.stringify(task.files)),
    initial: compact(before),
    isolation: isolation.reason,
    code: result.code,
    status: final.status,
    calls: events.filter((e) => e.type === "request.reserved").length,
    tools: updates.map((t) => [t.name, t.ok, t.check?.exitCode]),
    usage: final.usage,
    budget: final.budget,
    candidate: false,
  };
  try {
    const firstFailed = updates.findIndex(
      (t) => t.check?.command === command && t.check.exitCode > 0,
    );
    const patch = updates.findIndex((t) =>
      t.paths?.some((p) => Object.hasOwn(task.files, p)),
    );
    const lastPassed = updates.findLastIndex(
      (t) => t.check?.command === command && t.check.exitCode === 0,
    );
    const candidateTest = read(task.testFile);
    // Rebuild the external project from original metadata and source only.
    // Never copy the test supplied to the model into the private oracle.
    const external = join(parent, "oracle");
    mkdirSync(external);
    const hashes = {};
    let restricted =
      read("notes.txt") === note &&
      git("rev-parse", "HEAD") === head &&
      !git("diff", "--cached", "--name-only").trim();
    const changed = [];
    for (const name of readdirSync(dir)) {
      if ([".git", "notes.txt", task.testFile].includes(name)) continue;
      const content = read(name);
      if (
        name === "package.json" ||
        name === "go.mod" ||
        (task.id === "sql-ledger" && name === "report.py")
      ) {
        if (content !== task.files[name]) restricted = false;
        writeFileSync(join(external, name), task.files[name]);
      } else if (
        /\.(py|ts|go|sql)$/.test(name) &&
        !/^test_|_test\.go$|\.test\.ts$/.test(name)
      ) {
        writeFileSync(join(external, name), content);
      } else restricted = false;
      hashes[name] = sha(content);
      if (content !== task.files[name]) changed.push(name);
    }
    if (Object.keys(task.files).some((name) => !Object.hasOwn(hashes, name)))
      restricted = false;
    if (
      task.id === "next-filters" &&
      !["links.ts", "route.ts"].every((n) => changed.includes(n))
    )
      restricted = false;
    const post = await verify(task, dir);
    const augmented = post.count > visibleCount && post.valid;
    writeFileSync(join(external, task.testFile), task.external);
    const hidden = await verify(task, external, task.counts.external);
    writeFileSync(join(external, task.testFile), task.control);
    const control = await verify(task, external, task.counts.control);
    const preserves = candidateTest.startsWith(task.visible.trimEnd());
    // Execute only the newly added tests against the faulty baseline. They must
    // independently fail, not merely duplicate a successful control.
    let discriminates = false;
    if (preserves && augmented) {
      const suffix = candidateTest.slice(task.visible.trimEnd().length);
      const replay = join(parent, "replay");
      mkdirSync(replay);
      for (const [name, body] of Object.entries(task.files))
        writeFileSync(join(replay, name), body);
      writeFileSync(
        join(replay, task.testFile),
        task.control.trimEnd() + suffix,
      );
      discriminates = (
        await verify(
          task,
          replay,
          task.counts.control + post.count - visibleCount,
          true,
        )
      ).valid;
    }
    Object.assign(record, {
      restricted,
      hashes,
      changed,
      augmented,
      preserves,
      discriminates,
      control: compact(control),
      external: compact(hidden),
      postCount: post.count,
    });
    record.candidate =
      restricted &&
      preserves &&
      augmented &&
      discriminates &&
      control.valid &&
      hidden.valid &&
      result.code === 0 &&
      final.status === "completed" &&
      firstFailed >= 0 &&
      patch > firstFailed &&
      lastPassed > patch;
  } catch {
    record.controllerError =
      "Invalid candidate tree or verification infrastructure failure";
  }
  console.log(JSON.stringify(record));
  if (!record.candidate) process.exitCode = 1;
} finally {
  if (process.env.EVAL_KEEP === "yes") console.error(parent);
  else clean();
}
