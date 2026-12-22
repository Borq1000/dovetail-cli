import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import {
  join,
  delimiter,
  isAbsolute,
  resolve,
  relative,
  sep,
  dirname,
} from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtempSync,
  statSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
  chmodSync,
} from "node:fs";
import { setImmediate } from "node:timers/promises";
import { safePath, readChecked, redact } from "./path.js";

export interface ProcessSpec {
  executable: string;
  argv: string[];
  cwd?: string;
  timeout?: number;
  maxOutput?: number;
  env?: Record<string, string>;
}
export const processToolNames = [
  "run_process",
  "test",
  "lint",
  "typecheck",
  "build",
];
export const processSchema = {
  type: "object",
  additionalProperties: false,
  required: ["executable", "argv"],
  properties: {
    executable: { type: "string", minLength: 1, maxLength: 2048 },
    argv: {
      type: "array",
      items: { type: "string", maxLength: 32768 },
      maxItems: 256,
    },
    cwd: { type: "string" },
    timeout: {
      type: "integer",
      minimum: 1,
      maximum: 600000,
      description: "milliseconds",
    },
    maxOutput: { type: "integer", minimum: 1, maximum: 1048576 },
    env: {
      type: "object",
      additionalProperties: { type: "string" },
      propertyNames: {
        enum: [
          "CI",
          "LANG",
          "TZ",
          "NO_COLOR",
          "PYTHONDONTWRITEBYTECODE",
          "NODE_ENV",
        ],
      },
    },
  },
};
export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
}
const win = process.platform === "win32";
const exec = promisify(execFile);
const pathDirs = () =>
  (process.env.PATH ?? "")
    .split(delimiter)
    .filter((d) => isAbsolute(d) && !/^[/\\]{2}/.test(d));
function environment(spec: ProcessSpec) {
  const env: NodeJS.ProcessEnv = { PATH: pathDirs().join(delimiter) };
  for (const k of [
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "PATHEXT",
  ])
    if (process.env[k]) env[k] = process.env[k];
  for (const [k, v] of Object.entries(spec.env ?? {})) {
    if (
      !processSchema.properties.env.propertyNames.enum.includes(k) ||
      typeof v !== "string" ||
      /[\x00\r\n]/.test(v)
    )
      throw Error("Unsupported environment key or value");
    env[k] = v;
  }
  return env;
}
function executablePath(name: string, root?: string, cwd?: string) {
  if (!name || /^[/\\]{2}/.test(name)) throw Error("Invalid executable");
  const file = win && !/\.exe$/i.test(name) ? name + ".exe" : name;
  if (/[\\/]/.test(file)) {
    if (!root) throw Error("Expected executable name");
    const system =
      isAbsolute(file) &&
      (file === process.execPath ||
        pathDirs().some((d) => relative(d, dirname(file)) === ""));
    const path = system ? file : safePath(root, resolve(cwd!, file));
    if (!statSync(path).isFile()) throw Error("Invalid executable");
    return realpathSync.native(path);
  }
  for (const d of pathDirs()) {
    const p = join(d, file);
    if (statSync(p, { throwIfNoEntry: false })?.isFile())
      return realpathSync.native(p);
  }
  throw Error("Executable not found: " + name);
}
function resolveHost(root: string, spec: ProcessSpec) {
  const cwd = safePath(root, spec.cwd ?? ".");
  if (!statSync(cwd).isDirectory()) throw Error("Invalid cwd");
  const env = environment(spec);
  if (win && /^npm(?:\.cmd)?$/i.test(spec.executable)) {
    const cli = pathDirs()
      .map((dir) => join(dir, "node_modules", "npm", "bin", "npm-cli.js"))
      .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
    if (!cli) throw Error("npm-cli.js missing from Node installation");
    return {
      executable: process.execPath,
      cwd,
      env,
      cli: realpathSync.native(cli),
    };
  }
  const executable = executablePath(spec.executable, root, cwd);
  return { executable, cwd, env, cli: undefined };
}
export function fingerprint(root: string, spec: ProcessSpec) {
  const host = resolveHost(root, spec);
  if (statSync(host.executable).size > 268435456)
    throw Error("Executable too large");
  return createHash("sha256")
    .update(JSON.stringify([host, spec]))
    .update(host.cli ? readFileSync(host.cli) : "")
    .update(readFileSync(host.executable))
    .digest("hex");
}
async function hostRun(
  executable: string,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeout: number,
  max: number,
): Promise<ProcessResult> {
  signal.throwIfAborted();
  const child = spawn(executable, argv, {
    shell: false,
    windowsHide: true,
    detached: !win,
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: Record<string, Buffer[]> = { stdout: [], stderr: [] };
  let size = 0,
    truncated = false,
    timedOut = false,
    cancelled = false;
  for (const key of ["stdout", "stderr"] as const)
    child[key].on("data", (b: Buffer) => {
      if (size + b.length > max) truncated = true;
      if (size < max) {
        const c = b.subarray(0, max - size);
        chunks[key].push(c);
        size += c.length;
      }
    });
  let termination: Promise<void> | undefined;
  const terminate = () => {
    if (termination || !child.pid) return;
    const pid = child.pid;
    termination = (async () => {
      if (win) {
        try {
          await exec(
            join(process.env.SystemRoot!, "System32", "taskkill.exe"),
            ["/pid", String(pid), "/T", "/F"],
            {
              windowsHide: true,
              timeout: 5000,
              env: environment({ executable: "", argv: [] }),
            },
          );
        } catch {
          child.kill("SIGKILL");
        }
      } else {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    })();
  };
  const cancel = () => {
    cancelled = true;
    terminate();
  };
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeout);
  try {
    const code = await new Promise<number>((ok, fail) => {
      child.once("error", fail);
      child.once("close", (code) => ok(code ?? 1));
    });
    await termination;
    const out = (key: string) =>
      redact(Buffer.concat(chunks[key]).toString("utf8"));
    return {
      code: cancelled ? 130 : timedOut ? 124 : code,
      stdout: out("stdout"),
      stderr: out("stderr"),
      truncated,
      timedOut,
      cancelled,
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

const isolation = [
  ...[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "FTP_PROXY",
  ].flatMap((name) => ["--env", name + "=", "--env", name.toLowerCase() + "="]),
  "--rm",
  "--pull=never",
  "--network=none",
  "--read-only",
  "--cap-drop=ALL",
  "--user=65534:65534",
  "--security-opt=no-new-privileges",
  "--memory=512m",
  "--memory-swap=512m",
  "--cpus=1",
  "--pids-limit=64",
  "--tmpfs",
  "/tmp:rw,size=128m",
  "--no-healthcheck",
  "--entrypoint",
  "/bin/sh",
];
const probe = `set -eu
if touch /outside 2>/dev/null; then exit 1; fi
if grep -Ev '(^Inter|^ face|^ *lo:)' /proc/net/dev | grep -q ':'; then exit 1; fi
if command -v python3 >/dev/null; then
 python3 -c 'import socket,errno; s=socket.socket();s.settimeout(1); assert s.connect_ex(("192.0.2.1",443)) in (errno.ENETUNREACH,errno.EHOSTUNREACH)'
else
 node -e 'require("net").connect(443,"192.0.2.1").on("connect",()=>process.exit(1)).on("error",e=>process.exit(["ENETUNREACH","EHOSTUNREACH"].includes(e.code)?0:1))'
fi
echo ok`;
async function backend() {
  const image = process.env.DOVETAIL_SANDBOX_IMAGE;
  if (!image || !/^[_a-zA-Z0-9][a-zA-Z0-9.:/_@-]*$/.test(image))
    throw Error(
      "Set DOVETAIL_SANDBOX_IMAGE to a trusted local Linux image with Python or Node",
    );
  // npm and some virtual environments prepend project executables to PATH.
  // Never run untrusted workspace code to establish the isolation boundary.
  const docker =
    process.platform === "win32"
      ? join(
          process.env.ProgramFiles || "C:\\Program Files",
          "Docker",
          "Docker",
          "resources",
          "bin",
          "docker.exe",
        )
      : [
          "/usr/bin/docker",
          "/usr/local/bin/docker",
          "/opt/homebrew/bin/docker",
        ].find((p) => statSync(p, { throwIfNoEntry: false })?.isFile());
  if (!docker) throw Error("Docker not installed at a system location");
  const env = environment({ executable: "docker", argv: [] });
  for (const k of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"])
    if (process.env[k]) env[k] = process.env[k];
  const run = async (args: string[]) =>
    (
      await exec(docker, args, {
        cwd: tmpdir(),
        env,
        windowsHide: true,
        timeout: 10000,
      })
    ).stdout.trim();
  const host = await run([
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]);
  if (!/^(?:unix:\/\/\/|npipe:\/{4}\.\/pipe\/)[-\w/.]+$/.test(host))
    throw Error("Docker must be local");
  const prefix = ["--host", host];
  const [info] = JSON.parse(await run([...prefix, "image", "inspect", image]));
  if (
    info.Os !== "linux" ||
    Object.keys(info.Config?.Volumes ?? {}).length ||
    !/^sha256:[0-9a-f]{64}$/.test(info.Id)
  )
    throw Error("Require local Linux image without volumes");
  const id = String(info.Id);
  if ((await run([...prefix, "run", ...isolation, id, "-c", probe])) !== "ok")
    throw Error("Sandbox probe failed");
  return { docker, prefix, id, env };
}
export async function sandboxStatus() {
  try {
    const { id } = await backend();
    return {
      available: true,
      reason: "Docker " + id + " · no network · disposable project copy",
    };
  } catch (error) {
    return { available: false, reason: redact(String(error)).slice(0, 512) };
  }
}

/** Never bind-mount user tree. Only files accepted by file policy enter this copy. */
async function snapshot(root: string, dir: string, signal: AbortSignal) {
  let bytes = 0,
    count = 0;
  async function walk(src: string, dst: string) {
    for (const name of readdirSync(src)) {
      if (++count > 30000) throw Error("Sandbox file limit");
      if (count % 32 === 0) await setImmediate();
      signal.throwIfAborted();
      const file = join(src, name);
      if (file === dir) continue;
      let path: string;
      try {
        path = safePath(root, file);
      } catch {
        continue;
      }
      const target = join(dst, name);
      const stat = statSync(path);
      if (stat.isDirectory()) {
        mkdirSync(target, { mode: 0o755 });
        await walk(path, target);
      } else {
        const data = readChecked(path, 128 * 1024 * 1024 - bytes);
        bytes += data.length;
        writeFileSync(target, data, {
          flag: "wx",
          mode: stat.mode & 0o111 ? 0o755 : 0o644,
        });
      }
    }
  }
  await walk(root, dir);
}
export async function runProcess(
  root: string,
  spec: ProcessSpec,
  signal: AbortSignal,
  isolated: boolean,
): Promise<ProcessResult> {
  const timeout = spec.timeout ?? 120000,
    max = spec.maxOutput ?? 65536;
  if (
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > 600000 ||
    !Number.isInteger(max) ||
    max < 1 ||
    max > 1048576
  )
    throw Error("Process limit invalid");
  signal.throwIfAborted();
  if (!isolated) {
    const { executable, cwd, env, cli } = resolveHost(root, spec);
    return hostRun(
      executable,
      cli ? [cli, ...spec.argv] : spec.argv,
      cwd,
      env,
      signal,
      timeout,
      max,
    );
  }
  environment(spec);
  const base = safePath(root, ".");
  const cwd = relative(base, safePath(root, spec.cwd ?? "."))
    .split(sep)
    .join("/");
  const { docker, prefix, id, env } = await backend();
  const privateDir = mkdtempSync(join(tmpdir(), "dovetail-copy-"));
  const dir = join(privateDir, "input");
  const name = "dovetail-" + randomUUID();
  try {
    if (/[,\r\n"]/.test(dir)) throw Error("Unsupported temporary path");
    mkdirSync(dir);
    await snapshot(base, dir, signal);
    chmodSync(dir, 0o755);
    const args = [
      ...prefix,
      "run",
      "--name",
      name,
      ...isolation,
      "--tmpfs",
      "/work:rw,exec,size=256m,mode=1777",
      "--mount",
      "type=bind,source=" + dir + ",target=/input,readonly",
      ...Object.entries(spec.env ?? {}).flatMap(([k, v]) => [
        "--env",
        k + "=" + v,
      ]),
      id,
      "-ec",
      'cp -R /input/. /work/; cd "/work/$1"; shift; exec "$@"',
      "dovetail",
      cwd,
      spec.executable,
      ...spec.argv,
    ];
    const result = await hostRun(
      docker,
      args,
      tmpdir(),
      env,
      signal,
      timeout,
      max,
    );
    if (result.cancelled || result.timedOut) {
      try {
        await exec(docker, [...prefix, "rm", "-f", name], {
          cwd: tmpdir(),
          env,
          windowsHide: true,
          timeout: 10000,
        });
      } catch (e) {
        if (!/No such container/i.test(String(e)))
          throw Error("Verify Docker cleanup: " + name);
      }
    }
    return result;
  } finally {
    rmSync(privateDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
