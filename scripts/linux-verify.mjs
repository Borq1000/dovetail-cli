// Pass only the committed source and integrity-checked dependency tarballs to a
// non-root, disconnected Docker container. No host paths or npm credentials.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  openSync,
  closeSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
const run = (bin, args) =>
  execFileSync(bin, args, {
    cwd: root,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
const commit = run("git", [
  "rev-parse",
  "--verify",
  "--end-of-options",
  (process.argv[2] ?? "HEAD") + "^{commit}",
]).trim();
assert.match(commit, /^[0-9a-f]{40,64}$/);
const image = run("docker", [
  "image",
  "inspect",
  "node:24-bookworm",
  "--format",
  "{{.Id}}",
]).trim();
assert.match(image, /^sha256:[0-9a-f]{64}$/);
const cache =
  process.env.npm_config_cache ||
  (process.platform === "win32"
    ? join(process.env.LOCALAPPDATA, "npm-cache")
    : join(process.env.HOME, ".npm"));
const temp = realpathSync.native(tmpdir());
const stage = mkdtempSync(join(temp, "dovetail-linux-"));
try {
  const source = join(stage, "code.tar");
  run("git", [
    "archive",
    "--format=tar",
    "-o",
    source,
    commit,
    "--",
    "src",
    "test",
    "scripts",
    "eval",
    "benchmarks",
    "docs",
    "schemas",
    "*.md",
    "mds/task.md",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "THIRD_PARTY_NOTICES",
  ]);
  const lock = JSON.parse(run("git", ["show", commit + ":package-lock.json"]));
  const input = join(stage, "artifacts");
  mkdirSync(input);
  const hashes = new Set();
  for (const spec of Object.values(lock.packages)) {
    if (!spec.resolved) continue;
    assert.match(spec.resolved, /^https:\/\/registry\.npmjs\.org\//);
    assert.match(spec.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    const hex = Buffer.from(spec.integrity.slice(7), "base64").toString("hex");
    if (hashes.has(hex)) continue;
    const candidate = join(
      cache,
      "_cacache/content-v2/sha512",
      hex.slice(0, 2),
      hex.slice(2, 4),
      hex.slice(4),
    );
    let data;
    if (existsSync(candidate)) data = readFileSync(candidate);
    else if (
      spec.optional &&
      ((spec.os && !spec.os.includes("linux")) ||
        (spec.cpu && !spec.cpu.includes("x64")) ||
        spec.resolved.includes("linux-x64-musl"))
    )
      continue;
    else if (
      process.env.DOVETAIL_LOCKED_ARTIFACTS &&
      existsSync(join(process.env.DOVETAIL_LOCKED_ARTIFACTS, hex + ".tgz"))
    )
      data = readFileSync(
        join(process.env.DOVETAIL_LOCKED_ARTIFACTS, hex + ".tgz"),
      );
    else if (process.argv.includes("--fetch-missing")) {
      const url = new URL(spec.resolved);
      assert.equal(url.origin, "https://registry.npmjs.org");
      assert.ok(
        !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname.endsWith(".tgz"),
      );
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok)
        throw Error("npm artifact unavailable: " + response.status);
      data = Buffer.from(await response.arrayBuffer());
    } else
      throw Error(
        "Missing locked npm artifact " +
          spec.resolved +
          ". Prewarm cache or pass REV --fetch-missing.",
      );
    assert.equal(createHash("sha512").update(data).digest("hex"), hex);
    hashes.add(hex);
    writeFileSync(join(input, hex + ".tgz"), data);
  }
  // Keep the harness independent of the selected application revision.
  for (const name of ["offline-cli.mjs", "offline-guard.c"])
    writeFileSync(join(stage, name), readFileSync(join(root, "test", name)));
  writeFileSync(
    join(stage, "verify.sh"),
    readFileSync(join(root, "scripts/linux-verify.sh"), "utf8").replaceAll(
      "\r\n",
      "\n",
    ),
  );
  const tar = join(stage, "bundle.tar");
  run("tar", [
    "-cf",
    tar,
    "-C",
    stage,
    "code.tar",
    "artifacts",
    "verify.sh",
    "offline-cli.mjs",
    "offline-guard.c",
  ]);
  console.log(JSON.stringify({ commit, image, artifacts: hashes.size }));
  const fd = openSync(tar, "r");
  try {
    const child = spawnSync(
      "docker",
      [
        "run",
        "-i",
        "--pull=never",
        "--rm",
        "--network=none",
        "--user=1000:1000",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--cpus=1",
        "--memory=1536m",
        "--memory-swap=1536m",
        "--pids-limit=128",
        "--tmpfs",
        "/tmp:rw,exec,nosuid,nodev,size=1024m",
        "-w",
        "/tmp",
        "--entrypoint=/usr/bin/env",
        image,
        "-i",
        "PATH=/usr/local/bin:/usr/bin:/bin",
        "LANG=C.UTF-8",
        "HOME=/tmp/user",
        "OFFLINE_CLI_ONLY=" +
          (process.argv.includes("--offline-cli-only") ? "1" : "0"),
        "/bin/sh",
        "-eu",
        "-c",
        "tar -xf - && exec /bin/bash -eu /tmp/verify.sh",
      ],
      { windowsHide: true, stdio: [fd, "inherit", "inherit"] },
    );
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    closeSync(fd);
  }
} finally {
  if (dirname(stage) === temp && realpathSync.native(stage) === stage)
    rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
}
