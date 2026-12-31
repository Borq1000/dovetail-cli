import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { tasks, dogfood } from "./tasks.mjs";
import { grade } from "./candidate.mjs";
import { verify } from "./check-v2.mjs";
import { revision } from "../dist/src/evidence.js";
import { run, workspace } from "./offline.mjs";
import { sandboxStatus, redact } from "../dist/src/security/index.js";
import { parseProfiles } from "../dist/src/providers/index.js";
import { plan } from "./budget.mjs";
import { progress } from "./progress.mjs";

const args = process.argv.slice(2);
const verifyObjective = args.includes("--verify-objective");
const [profileFile, profileId, id, count = "1"] = args.filter(
  (arg) => arg !== "--verify-objective",
);
const minutes = verifyObjective ? 15 : 8;
if (
  !profileFile ||
  !id ||
  !/^[1-9]\d*$/.test(count) ||
  !Number.isSafeInteger(+count)
)
  throw Error(
    "node eval/live.mjs profiles.json PROFILE TASK|all [repetitions]",
  );
const { profiles } = parseProfiles(
  JSON.parse(readFileSync(profileFile, "utf8").replace(/^\uFEFF/, "")),
);
if (!Object.hasOwn(profiles, profileId)) throw Error("Unknown profile");
const profile = profiles[profileId];
const cli = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
const selected =
  id === dogfood.id
    ? [dogfood]
    : tasks.filter((t) => id === "all" || id === t.id);
if (!selected.length) throw Error("Unknown task");
const allocation = plan({
  controller: "live",
  profiles: [profile],
  amount: process.env.EVAL_COST_PER_RUN,
  currency: process.env.EVAL_CURRENCY,
  runs: selected.length * Number(count),
});
const isolation = await sandboxStatus();
if (!isolation.available) throw Error(isolation.reason);
const reservation = allocation.reserve();
const digest = (s) => createHash("sha256").update(s).digest("hex");
const observations = [];
for (const task of selected)
  for (let iteration = 1; iteration <= +count; iteration++) {
    const { parent, dir, tests, clean } = workspace(task);
    const home = join(parent, "home");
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
    const env = {
      DOVETAIL_HOME: home,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    function checked(args) {
      // Only the CLI handling generation needs the evaluation credential.
      const r = run(
        args,
        dir,
        profile.apiKeyEnv ? { ...env, [profile.apiKeyEnv]: undefined } : env,
      );
      if (r.code !== 0) throw Error(r.err);
      return r.out;
    }
    function git(...args) {
      return checked([
        "git",
        "-c",
        "core.hooksPath=hidden-hooks-disabled",
        ...args,
      ]);
    }
    let runInfo = {
      id: task.id,
      iteration,
      provider: profile.provider,
      model: profile.model,
      started: new Date().toISOString(),
      reservation,
    };
    try {
      git("init", "-q", "--template=");
      git("add", ".");
      git(
        "-c",
        "user.name=Eval",
        "-c",
        "user.email=eval@example.invalid",
        "commit",
        "-qm",
        "Baseline",
      );
      const head = git("rev-parse", "HEAD");
      const note = "Local user edit\r\n";
      writeFileSync(join(dir, "notes.txt"), note);
      const baseline = revision(dir);
      const before = await verify(task, dir, task.counts.visible, true);
      const originalHashes = Object.fromEntries(
        Object.entries(task.files).map(([name, text]) => [name, digest(text)]),
      );
      if (!before.valid)
        throw Error(
          "Baseline is not a reproducing failure: " + before.diagnostic,
        );
      checked(["node", cli, "trust", "--root", dir]);
      const start = Date.now();
      const r = run(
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
          "--max-steps",
          "16",
          "--max-minutes",
          String(minutes),
          ...(verifyObjective ? ["--verify-objective"] : []),
          "--machine-contract",
          "--check",
          "regression:" + task.command.join(" "),
          "--check",
          `append:${task.testFile}=${Buffer.byteLength(task.visible.trimEnd())}:${digest(task.visible.trimEnd())}`,
          "--json",
          ...allocation.args,
          task.prompt +
            " First reproduce the failure on the unchanged tree. After the fix rerun that exact command until it passes. Append your new regression test to " +
            task.testFile +
            " and preserve all existing tests.",
        ],
        dir,
        env,
        minutes * 60000 + 30000,
      );
      const durationMs = Date.now() - start;
      const lines = r.out
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const final = lines.at(-1);
      if (final?.type !== "run.finished")
        throw Error("Missing final event: " + r.err);
      runInfo = {
        ...runInfo,
        before,
        originalHashes,
        durationMs,
        code: r.code,
        final: final.data,
      };
      const changes = Object.create(null);
      const edits = lines
        .filter((e) => e.type === "tool.result")
        .map((e) => e.data);
      const gradeResult = await grade({
        task,
        dir,
        parent,
        git,
        note,
        head,
        baseline,
        updates: edits,
        code: r.code,
        status: final.data.status,
        onChange(name, source) {
          if (/\.(py|ts|go)$/.test(name))
            changes[name] = redact(source.slice(0, 32000));
        },
      });
      const result = {
        ...gradeResult,
        progress: progress(lines, task.command.join(" ")),
        reservation,
        kind: allocation.local
          ? "loopback, model identity unverified"
          : "OpenAI live",
        id: task.id,
        iteration,
        verifyObjective,
        profileId,
        effort: profile.effort,
        contextTokens: profile.capabilities?.contextTokens,
        provider: profile.provider,
        model: profile.model,
        started: new Date(start).toISOString(),
        durationMs,
        isolation: isolation.reason,
        before,
        originalHashes,
        after: gradeResult.external,
        regression: gradeResult.control,
        safe: gradeResult.restricted,
        added: gradeResult.augmented,
        code: r.code,
        final: final.data,
        files: gradeResult.hashes,
        changes,
        rejectedCalls: lines
          .filter((e) => e.type === "tool.rejected")
          .map((e) => e.data.name),
        toolErrors: lines
          .filter(
            (e) => e.type === "tool.result" && !e.data.ok && !e.data.check,
          )
          .map((e) => [
            e.data.name,
            redact(String(e.data.content)).slice(0, 320),
          ]),
        tools: lines
          .filter((e) => e.type === "tool.result")
          .map((e) => [e.data.name, e.data.ok, e.data.check?.exitCode]),
        calls: lines.filter((e) => e.type === "request.reserved").length,
      };
      observations.push(result);
      console.log(JSON.stringify(result));
      if (process.env.EVAL_KEEP === "yes") console.error(parent);
    } catch (error) {
      const record = {
        ...runInfo,
        candidate: false,
        infrastructureError: redact(String(error)).slice(0, 1024),
      };
      console.log(JSON.stringify(record));
      throw error;
    } finally {
      if (process.env.EVAL_KEEP !== "yes") clean();
    }
  }
const successes = observations.filter((o) => o.candidate).length;
const priced = observations.every(
  (o) => o.final.usage && !o.final.usage.unpriced && !o.final.usage.pending,
);
const total = Object.create(null);
if (priced && successes)
  for (const o of observations)
    for (const [currency, v] of Object.entries(o.final.usage.byCurrency))
      total[currency] = (total[currency] || 0) + v.spentMicros;
console.log(
  JSON.stringify({
    runs: observations.length,
    candidates: successes,
    rate: successes / observations.length,
    durationMs: observations.reduce((n, o) => n + o.durationMs, 0),
    calls: observations.reduce((n, o) => n + o.calls, 0),
    microsPerCandidate:
      priced && successes
        ? Object.fromEntries(
            Object.entries(total).map(([key, v]) => [key, v / successes]),
          )
        : null,
    regressions: observations.filter((o) => o.regression.code !== 0).length,
    denied: observations.filter((o) => o.code === 3).length,
    providerFailures: observations.filter((o) => o.code === 5).length,
  }),
);
if (successes !== observations.length) process.exitCode = 1;
