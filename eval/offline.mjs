import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  existsSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { tasks, dogfood } from "./tasks.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const serverEnv = {
  ...process.env,
  PYTHONDONTWRITEBYTECODE: "1",
  GOPROXY: "off",
  GOTOOLCHAIN: "local",
  GOENV: "off",
  GOWORK: "off",
  CGO_ENABLED: "0",
};
const localGo = join(repo, ".tmp", "go", "bin");
if (existsSync(localGo))
  serverEnv.PATH = localGo + delimiter + process.env.PATH;
export function run(command, cwd, extra = {}, timeout = 90000) {
  let [exe, ...args] = command;
  if (exe === "node") exe = process.execPath;
  if (exe === "python" && process.platform !== "win32") exe = "python3";
  const r = spawnSync(exe, args, {
    cwd,
    env: { ...serverEnv, ...extra },
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    code: r.status,
    out: r.stdout ?? "",
    err: r.error ? String(r.error) : (r.stderr ?? ""),
  };
}
export function workspace(task) {
  const parent = mkdtempSync(join(tmpdir(), "dovetail-eval-"));
  const dir = join(parent, "Тест кода");
  mkdirSync(dir);
  for (const [name, content] of Object.entries(task.files))
    writeFileSync(join(dir, name), content);
  function tests(text) {
    writeFileSync(join(dir, task.testFile), text);
  }
  function clean() {
    rmSync(parent, { recursive: true, force: true, maxRetries: 4 });
  }
  return { parent, dir, tests, clean };
}
function check(task) {
  const { dir, tests, clean } = workspace(task);
  const started = Date.now();
  try {
    const statuses = {};
    for (const phase of ["control", "visible", "external"]) {
      tests(task[phase]);
      const { code, out, err } = run(task.command, dir);
      statuses[phase] = code;
      if (code === null && err.includes("ENOENT"))
        return { id: task.id, status: "unavailable", err };
      const failurePattern = {
        py: /AssertionError/,
        go: /unexpected result/,
        ts: /AssertionError|ERR_ASSERTION/,
      };
      if (
        phase === "control"
          ? code !== 0
          : code === 0 || !failurePattern[task.lang].test(out + err)
      )
        return {
          id: task.id,
          status: "invalid",
          statuses,
          detail: (out + err).slice(-1800),
        };
    }
    return {
      id: task.id,
      status: "reproduced",
      statuses,
      durationMs: Date.now() - started,
    };
  } finally {
    clean();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const observations = (
    process.argv.includes("--dogfood") ? [dogfood] : tasks
  ).map(check);
  const report = {
    kind: "fixture validation only",
    node: process.version,
    time: new Date().toISOString(),
    observations,
  };
  console.log(JSON.stringify(report, null, 2));
  if (observations.some((x) => x.status !== "reproduced")) process.exitCode = 1;
}
