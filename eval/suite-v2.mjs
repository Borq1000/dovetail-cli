// One invocation runs one task. The harness never runs candidate code on the host.
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { run, workspace } from "./offline.mjs";
import { tasks, dogfood } from "./tasks.mjs";
import { operations } from "./host-operations.mjs";
import { extended } from "./cases-v2.mjs";
import { grade, compact } from "./candidate.mjs";
import { verify } from "./check-v2.mjs";
import { revision } from "../dist/src/evidence.js";
import { sandboxStatus } from "../dist/src/security/index.js";
import { parseProfiles } from "../dist/src/providers/index.js";
import { plan } from "./budget.mjs";
import { progress, stopReason } from "./progress.mjs";

const [taskId, profileFile, profileId] = process.argv.slice(2);
const task = [...tasks, dogfood, ...extended, operations].find(
  (t) => t.id === taskId,
);
if (!task || !profileFile || !profileId || process.argv.length !== 5)
  throw Error("node eval/suite-v2.mjs TASK FILE PROFILE");
const { profiles } = parseProfiles(
  JSON.parse(readFileSync(profileFile, "utf8").replace(/^\uFEFF/, "")),
);
if (!Object.hasOwn(profiles, profileId)) throw Error("Unknown profile");
const profile = profiles[profileId];
const allocation = plan({
  controller: "suite-v2",
  profiles: [profile],
  amount: process.env.EVAL_COST_PER_RUN,
  currency: process.env.EVAL_CURRENCY ?? "USD",
});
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
  const baseline = revision(dir);
  const before = await verify(task, dir, task.counts.visible, true);
  if (!before.valid)
    throw Error("Baseline did not reproduce a real assertion failure");
  localCommand(["node", cli, "trust", "--root", dir]);
  const reservation = allocation.reserve();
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
      String(task.maxSteps ?? 16),
      "--verify-objective",
      "--machine-contract",
      "--check",
      "regression:" + command,
      "--check",
      `append:${task.testFile}=${Buffer.byteLength(task.visible.trimEnd())}:${sha(task.visible.trimEnd())}`,
      "--json",
      ...allocation.args,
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
    kind: allocation.local
      ? "loopback, model identity unverified"
      : "OpenAI live",
    reservation,
    id: task.id,
    model: profile.model,
    effort: profile.effort,
    profileId,
    command,
    durationMs: Date.now() - start,
    source: sha(JSON.stringify(task.files)),
    initial: compact(before),
    isolation: isolation.reason,
    code: result.code,
    status: final.status,
    stopReason: stopReason(final),
    calls: events.filter((e) => e.type === "request.reserved").length,
    progress: progress(events, command),
    rejectedCalls: events
      .filter((e) => e.type === "tool.rejected")
      .map(({ data }) => ({ name: data.name, reason: data.reason })),
    tools: updates.map((t) => [t.name, t.ok, t.check?.exitCode]),
    usage: final.usage,
    budget: final.budget,
    candidate: false,
  };
  try {
    Object.assign(
      record,
      await grade({
        task,
        dir,
        parent,
        git,
        note,
        head,
        baseline,
        updates,
        code: result.code,
        status: final.status,
      }),
    );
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
