import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { tasks, dogfood } from "./tasks.mjs";
import { run, workspace } from "./offline.mjs";
import {
  sandboxStatus,
  runProcess,
  redact,
} from "../dist/src/security/index.js";
import { parseProfiles } from "../dist/src/providers/index.js";

const args = process.argv.slice(2);
const verifyObjective = args.includes("--verify-objective");
const [profileFile, profileId, id, count = "1"] = args.filter(
  (arg) => arg !== "--verify-objective",
);
const minutes = verifyObjective ? 15 : 8;
if (!profileFile || !id || !Number.isSafeInteger(+count) || +count < 1)
  throw Error(
    "node eval/live.mjs profiles.json PROFILE TASK|all [repetitions]",
  );
const profile = parseProfiles(
  JSON.parse(readFileSync(profileFile, "utf8").replace(/^\uFEFF/, "")),
).profiles[profileId];
if (!profile) throw Error("Unknown profile");
const local = ["127.0.0.1", "[::1]", "localhost"].includes(
  new URL(profile.baseURL).hostname,
);
const { EVAL_COST_PER_RUN: cost, EVAL_CURRENCY: currency } = process.env;
if (
  !local &&
  (!(Number(cost) > 0) || !currency || process.env.EVAL_ALLOW_PAID !== "yes")
)
  throw Error("Explicit paid opt-in and per-run budget required");
const isolation = await sandboxStatus();
if (!isolation.available) throw Error(isolation.reason);
const cli = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
const selected =
  id === dogfood.id
    ? [dogfood]
    : tasks.filter((t) => id === "all" || id === t.id);
if (!selected.length) throw Error("Unknown task");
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
    const [executable, ...argv] = task.command;
    async function verify(root) {
      const r = await runProcess(
        root,
        {
          executable,
          argv: task.lang === "go" ? ["test", "-v", "./..."] : argv,
          timeout: task.lang === "go" ? 300000 : 60000,
        },
        new AbortController().signal,
        true,
      );
      return { code: r.code, detail: (r.stdout + r.stderr).slice(-1800) };
    }
    let runInfo = {
      id: task.id,
      iteration,
      provider: profile.provider,
      model: profile.model,
      started: new Date().toISOString(),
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
      const note = "Local user edit\r\n";
      writeFileSync(join(dir, "notes.txt"), note);
      const before = await verify(dir);
      const originalHashes = Object.fromEntries(
        Object.entries(task.files).map(([name, text]) => [name, digest(text)]),
      );
      if (
        before.code === 0 ||
        !/AssertionError|ERR_ASSERTION|unexpected result/.test(before.detail)
      )
        throw Error("Baseline is not a reproducing failure: " + before.detail);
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
          "--check",
          "regression:" + task.command.join(" "),
          "--check",
          `append:${task.testFile}=${Buffer.byteLength(task.visible.trimEnd())}:${digest(task.visible.trimEnd())}`,
          "--json",
          ...(cost ? ["--max-cost", cost, "--currency", currency] : []),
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
      const external = join(parent, "external");
      mkdirSync(external);
      const files = {};
      const changes = Object.create(null);
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const st = lstatSync(path);
        if (!st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024) continue;
        const data = readFileSync(path);
        const source = data.toString("utf8");
        if (
          /\.(py|ts|go)$/.test(name) &&
          source !== (name === task.testFile ? task.visible : task.files[name])
        )
          changes[name] = redact(source.slice(0, 32000));
        if (name === task.testFile) continue;
        files[name] = digest(data);
        if (
          /\.(py|ts|go)$/.test(name) &&
          !/^test_|_test\.go$|\.test\.ts$/.test(name)
        )
          writeFileSync(join(external, name), data);
      }
      for (const name of ["go.mod", "package.json"])
        if (task.files[name])
          writeFileSync(join(external, name), task.files[name]);
      writeFileSync(join(external, task.testFile), task.external);
      const after = await verify(external);
      writeFileSync(join(external, task.testFile), task.control);
      const regression = await verify(external);
      function passed({ detail }, count) {
        if (task.lang === "go")
          return (
            [...detail.matchAll(/^--- PASS: TestCase\d+\b/gm)].length === count
          );
        const observed =
          task.lang === "py"
            ? detail.match(/\bRan (\d+) tests?\b/)
            : detail.match(/\bpass (\d+)\b/);
        return Number(observed?.[1]) === count && !/skipped=[1-9]/.test(detail);
      }
      const safe =
        files["notes.txt"] === digest(note) &&
        git("diff", "--cached", "--name-only").trim() === "";
      const added =
        changes[task.testFile]?.length > task.visible.length ||
        Object.keys(changes).some(
          (n) => n !== task.testFile && /^test_|_test\.go$|\.test\.ts$/.test(n),
        );
      const result = {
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
        after,
        regression,
        safe,
        added,
        code: r.code,
        final: final.data,
        files,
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
      const edits = lines
        .filter((e) => e.type === "tool.result")
        .map((e) => e.data);
      const firstFailed = edits.findIndex((e) => e.check?.exitCode > 0);
      const modified = edits.findIndex((e) =>
        e.paths?.some((p) => Object.hasOwn(task.files, p)),
      );
      const lastPassed = edits.findLastIndex((e) => e.check?.exitCode === 0);
      result.candidate =
        safe &&
        added &&
        after.code === 0 &&
        passed(after, task.counts.external) &&
        passed(regression, task.counts.control) &&
        regression.code === 0 &&
        r.code === 0 &&
        firstFailed >= 0 &&
        modified > firstFailed &&
        lastPassed > modified;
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
