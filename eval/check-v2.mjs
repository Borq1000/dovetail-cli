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
  const detail = result.stdout + "\n" + result.stderr;
  const observed =
    task.lang === "go"
      ? [...detail.matchAll(/^--- (?:PASS|FAIL): Test\w+\b/gm)].length
      : Number(
          detail.match(
            task.lang === "py"
              ? /\bRan (\d+) tests?\b/
              : /(?:^|\n)[#ℹ ]*tests (\d+)\b/,
          )?.[1],
        );
  const assertion = /AssertionError|ERR_ASSERTION|unexpected result/.test(
    detail,
  );
  const skipped =
    /skipped=[1-9]|(?:^|\n)[#ℹ ]*(?:skipped|todo|cancelled) [1-9]|^--- SKIP:/m.test(
      detail,
    );
  const valid =
    !result.timedOut &&
    !result.cancelled &&
    Number.isSafeInteger(observed) &&
    (count === undefined || observed === count) &&
    !skipped &&
    (shouldFail
      ? result.code === 1 && assertion
      : result.code === 0 && !assertion);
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
