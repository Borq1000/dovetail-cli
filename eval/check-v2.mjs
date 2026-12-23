import { workspace } from "./offline.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess, sandboxStatus } from "../dist/src/security/index.js";
import { extended } from "./cases-v2.mjs";
import { fileURLToPath } from "node:url";

export async function verify(task, dir, count, shouldFail = false) {
  const [executable, ...argv] = task.command;
  const result = await runProcess(
    dir,
    {
      executable,
      argv: task.lang === "go" ? ["test", "-v", "./..."] : argv,
      timeout: task.lang === "go" ? 300000 : 60000,
    },
    new AbortController().signal,
    true,
  );
  return assessRun(task.lang, result, count, shouldFail);
}

export function assessRun(lang, result, count, shouldFail = false) {
  const detail = result.stdout + "\n" + result.stderr;
  const observed =
    lang === "go"
      ? [...detail.matchAll(/^--- (?:PASS|FAIL): Test\S*\s/gm)].length
      : Number(
          detail.match(
            lang === "py"
              ? /^Ran (\d+) tests? in [\d.]+s\s*$/m
              : /^[#ℹ ]*tests (\d+)\s*$/m,
          )?.[1],
        );
  // Match a framework failure, not a test title or import error that happens
  // to contain "AssertionError". Go tests can choose their own error message.
  const assertion =
    lang === "go"
      ? /^--- FAIL: Test/m.test(detail) &&
        /^\s*public_test\.go:\d+:\s+\S/m.test(detail) &&
        !/^panic:/m.test(detail)
      : lang === "py"
        ? /^FAIL: /m.test(detail) && /^AssertionError(?:$|:)/m.test(detail)
        : /(?:^|\n)\s*(?:AssertionError \[ERR_ASSERTION\]|code: ['"]ERR_ASSERTION['"])/.test(
            detail,
          );
  const skipped =
    /(?:skipped|expected failures|unexpected successes)=[1-9]|^[#ℹ ]*(?:skipped|todo|cancelled) [1-9]|^\s*--- SKIP:/m.test(
      detail,
    );
  const allPassed =
    lang === "ts"
      ? Number(detail.match(/^[#ℹ ]*pass (\d+)\s*$/m)?.[1]) === observed
      : lang === "go"
        ? !/^--- FAIL:/m.test(detail)
        : /^OK\s*$/m.test(detail);
  const valid =
    !result.timedOut &&
    !result.cancelled &&
    !result.truncated &&
    Number.isSafeInteger(observed) &&
    observed > 0 &&
    (count === undefined || observed === count) &&
    !skipped &&
    (shouldFail
      ? result.code === 1 && assertion
      : result.code === 0 && allPassed && !assertion);
  return {
    valid,
    code: result.code,
    count: observed,
    assertion,
    skipped,
    ...(!valid ? { diagnostic: detail.slice(-1200) } : {}),
  };
}

async function measure(task) {
  const start = Date.now();
  const { dir, tests, clean } = workspace(task);
  const cases = {};
  try {
    for (const name of ["control", "visible", "hidden"]) {
      tests(task[name]);
      cases[name] = await verify(
        task,
        dir,
        task.counts[name],
        name !== "control",
      );
    }
    for (const [name, data] of Object.entries(task.reference))
      writeFileSync(join(dir, name), data);
    tests(task.external);
    cases.reference = await verify(task, dir, task.counts.external);
    return {
      id: task.id,
      durationMs: Date.now() - start,
      ok: Object.values(cases).every((c) => c.valid),
      cases,
    };
  } finally {
    clean();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const sandbox = await sandboxStatus();
  if (!sandbox.available) throw Error(sandbox.reason);
  const tasks = extended.filter(
    (t) => !process.argv[2] || process.argv.slice(2).includes(t.id),
  );
  if (!tasks.length) throw Error("Unknown task ID");
  const report = {
    kind: "fixture and reference validation only",
    liveModelRequests: 0,
    started: new Date().toISOString(),
    node: process.version,
    sandbox: sandbox.reason,
    observations: [],
  };
  for (const task of tasks) report.observations.push(await measure(task));
  console.log(JSON.stringify(report, null, 2));
  if (!report.observations.every((o) => o.ok)) process.exitCode = 1;
}
