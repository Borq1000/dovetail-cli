import {
  claimContainer,
  claimArgs,
  discard,
  inspectOwned,
  terminalRelay,
  validateInput,
  type Claim,
  type Owner,
} from "./ownership.js";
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
import { tmpdir, homedir } from "node:os";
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
import { safePath, readChecked, redact, sensitive } from "./path.js";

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
] as const;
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
      description:
        "Optional milliseconds, from 1 to 600000 inclusive. Omit for the configured default.",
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
  detached?: boolean;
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
type OutputObserver = (
  key: "stdout" | "stderr",
  content: string,
  truncated: boolean,
) => void;
export type ConsoleInput = (text: string) => void;
export type Supervised = {
  id: string;
  owner: Owner;
  onClaim: (claim: Claim) => void;
  input?: (write: ConsoleInput) => void;
  detach?: AbortSignal;
};
export type ProcessObserver = (pid: number, container?: string) => void;
async function hostRun(
  executable: string,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeout: number,
  max: number,
  guard?: () => void,
  onStart?: ProcessObserver,
  onOutput?: OutputObserver,
  input?: Supervised["input"],
  detach?: AbortSignal,
): Promise<ProcessResult> {
  signal.throwIfAborted();
  const child = spawn(executable, argv, {
    shell: false,
    windowsHide: true,
    detached: !win,
    cwd,
    env,
    stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
  });
  if (input && child.stdin) {
    const stdin = child.stdin;
    stdin.on("error", () => stdin.destroy());
    input((text) => {
      validateInput(text);
      if (!stdin.writable || stdin.writableNeedDrain)
        throw Error("PTY input unavailable or invalid");
      stdin.write(text + "\n");
    });
  }
  const chunks: Record<string, Buffer[]> = { stdout: [], stderr: [] };
  let size = 0,
    truncated = false,
    timedOut = false,
    cancelled = false;
  for (const key of ["stdout", "stderr"] as const)
    child[key]!.on("data", (b: Buffer) => {
      if (size + b.length > max) truncated = true;
      if (size < max) {
        const c = b.subarray(0, max - size);
        chunks[key].push(c);
        size += c.length;
        if (onOutput && c.includes(10)) {
          try {
            onOutput(
              key,
              Buffer.concat(chunks[key]).toString("utf8"),
              truncated,
            );
          } catch {
            terminate();
          }
        }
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
      child.stdout?.destroy();
      child.stderr?.destroy();
    })();
  };
  const cancel = () => {
    cancelled = true;
    terminate();
  };
  signal.addEventListener("abort", cancel, { once: true });
  // Only for verified, explicitly detached Docker jobs. SIGKILL cannot
  // be proxied to the container. Keep its original cidfile for recovery.
  let detached = false;
  const leave = () => {
    if (!termination && child.exitCode === null && !child.signalCode)
      detached = child.kill("SIGKILL");
  };
  detach?.addEventListener("abort", leave, { once: true });
  // The issuer can revoke a running command from another session without
  // signalling this process. Use the same termination and verified Docker
  // cleanup as an explicit cancellation, including for silent commands.
  const monitor =
    guard &&
    setInterval(() => {
      if (termination) return;
      try {
        guard();
      } catch {
        cancel();
      }
    }, 200);
  monitor?.unref();
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeout);
  try {
    const code = await new Promise<number>((ok, fail) => {
      child.once("error", fail);
      if (child.pid && onStart) {
        try {
          onStart(child.pid);
        } catch (e) {
          terminate();
          void termination?.finally(() => fail(e));
          return;
        }
      }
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
      ...(detached ? { detached: true } : {}),
    };
  } finally {
    clearInterval(monitor);
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    detach?.removeEventListener("abort", leave);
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
  // UID 65534 defaults to /nonexistent on Debian. Give tools such as pwsh
  // a per-container home without relaxing the read-only root or host mount.
  "--env",
  "HOME=/tmp",
  "--no-healthcheck",
  "--entrypoint",
  "/bin/sh",
];
// Report exact names from the image PATH without starting these interpreters.
// This inventory is advisory only. Never infer aliases, grants or host fallbacks.
const imageShellNames = [
  "bash",
  "bash.exe",
  "pwsh",
  "pwsh.exe",
  "powershell",
  "powershell.exe",
  "cmd",
  "cmd.exe",
];
const probe = `set -eu
if touch /outside 2>/dev/null; then exit 1; fi
if grep -Ev '(^Inter|^ face|^ *lo:)' /proc/net/dev | grep -q ':'; then exit 1; fi
if command -v python3 >/dev/null; then
 python3 -c 'import socket,errno; s=socket.socket();s.settimeout(1); assert s.connect_ex(("192.0.2.1",443)) in (errno.ENETUNREACH,errno.EHOSTUNREACH)'
else
 node -e 'require("net").connect(443,"192.0.2.1").on("connect",()=>process.exit(1)).on("error",e=>process.exit(["ENETUNREACH","EHOSTUNREACH"].includes(e.code)?0:1))'
fi
printf 'ok '
for name in ${imageShellNames.join(" ")}; do
 if command -v "$name" >/dev/null 2>&1; then printf 1; else printf 0; fi
done`;
export async function localDocker(signal?: AbortSignal) {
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
        timeout: 30000,
        signal,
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
  return { docker, prefix, env, run };
}
async function backend(signal?: AbortSignal) {
  const image = process.env.DOVETAIL_SANDBOX_IMAGE;
  if (!image || !/^[_a-zA-Z0-9][a-zA-Z0-9.:/_@-]*$/.test(image))
    throw Error(
      "Set DOVETAIL_SANDBOX_IMAGE to a trusted local Linux image with Python or Node",
    );
  const { docker, prefix, env, run } = await localDocker(signal);
  const [info] = JSON.parse(await run([...prefix, "image", "inspect", image]));
  if (
    info.Os !== "linux" ||
    Object.keys(info.Config?.Volumes ?? {}).length ||
    !/^sha256:[0-9a-f]{64}$/.test(info.Id)
  )
    throw Error("Require local Linux image without volumes");
  const id = String(info.Id);
  const report = await run([...prefix, "run", ...isolation, id, "-c", probe]);
  const bits = /^ok ([01]+)$/.exec(report)?.[1];
  if (!bits || bits.length !== imageShellNames.length)
    throw Error("Sandbox probe failed");
  return {
    imageShells: Object.fromEntries(
      imageShellNames.map((name, i) => [name, bits[i] === "1"]),
    ),
    docker,
    prefix,
    id,
    env,
    runtime: process.env.DOVETAIL_SANDBOX_RUNTIME,
    goCacheDigest: process.env.DOVETAIL_SANDBOX_GOCACHE_SHA256,
    goSdkDigest: process.env.DOVETAIL_SANDBOX_GOSDK_SHA256,
    largerSdk: process.env.DOVETAIL_SANDBOX_GOSDK_MEMORY_MIB === "1024",
  };
}
type Sandbox = {
  available: boolean;
  reason: string;
  imageShells?: Record<string, boolean>;
};
const probes = new WeakMap<Sandbox, Awaited<ReturnType<typeof backend>>>();
export async function sandboxStatus(signal?: AbortSignal): Promise<Sandbox> {
  try {
    const verified = await backend(signal);
    const { id } = verified;
    const status = {
      available: true,
      imageShells: verified.imageShells,
      reason:
        "Docker " +
        id +
        " · no network · disposable project copy" +
        (verified.runtime ? " · read-only toolchain " + verified.runtime : "") +
        (verified.largerSdk && verified.goSdkDigest
          ? " · Go SDK limit 1024 MiB"
          : ""),
    };
    probes.set(status, verified);
    return status;
  } catch (error) {
    return { available: false, reason: redact(String(error)).slice(0, 512) };
  }
}

// Optional, explicitly trusted Linux SDK for synthetic evaluation workspaces.
// No host tool paths are inferred from the model, repository, PATH or user profile.
export function runtimeOptions(root: string, runtime?: string): string[] {
  if (!runtime) return [];
  const invalid = () =>
    new Error(
      "Unsafe DOVETAIL_SANDBOX_RUNTIME: supply a dedicated absolute Linux toolchain directory outside project and state",
    );
  if (!isAbsolute(runtime) || /^[\\/]{2}|[,\x00-\x1f"]/.test(runtime))
    throw invalid();
  const canonical = realpathSync.native(runtime);
  if (
    relative(resolve(runtime), canonical) !== "" ||
    sensitive(canonical) ||
    /[,\x00-\x1f"]/.test(canonical)
  )
    throw invalid();
  function contains(base: string, child: string) {
    const r = relative(base, child);
    return r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r);
  }
  const home = realpathSync.native(homedir());
  const state =
    process.env.DOVETAIL_HOME ||
    join(
      process.platform === "win32"
        ? process.env.LOCALAPPDATA || home
        : process.env.XDG_DATA_HOME || join(home, ".local", "share"),
      "Dovetail",
    );
  if (
    contains(canonical, home) ||
    [state, root].some(
      (path) => contains(path, canonical) || contains(canonical, path),
    )
  )
    throw invalid();
  const entries = readdirSync(canonical, { withFileTypes: true }).filter(
    (d) => !(d.name === "LICENSE" && d.isFile()),
  );
  if (
    !entries.length ||
    entries.some(
      (d) => !d.isDirectory() || !["bin", "go", "typescript"].includes(d.name),
    )
  )
    throw invalid();
  for (const entry of entries) {
    const file = {
      bin: "bin/node",
      go: statSync(join(canonical, "go", "bin", "go"), {
        throwIfNoEntry: false,
      })
        ? "go/bin/go"
        : "go/sdk.tar.gz",
      typescript: "typescript/bin/tsc",
    }[entry.name]!;
    if (!statSync(safePath(canonical, file)).isFile()) throw invalid();
    if (
      entry.name === "bin" &&
      readdirSync(join(canonical, "bin")).some((n) => n !== "node")
    )
      throw invalid();
  }
  return [
    "--mount",
    "type=bind,source=" +
      canonical +
      ",target=/opt/toolchain,readonly,bind-recursive=disabled",
    ...[
      "PATH=/opt/toolchain/bin:/opt/toolchain/go/bin:/usr/local/bin:/usr/bin:/bin",
      "GOCACHE=/tmp/gocache",
      "GOPATH=/tmp/gopath",
      "GOTOOLCHAIN=local",
      "CGO_ENABLED=0",
      "GOPROXY=off",
      "GOSUMDB=off",
      "GOTELEMETRY=off",
      "GOMEMLIMIT=240MiB",
      "GOMAXPROCS=2",
      "GOTMPDIR=/work",
    ].flatMap((pair) => ["--env", pair]),
  ];
}

export type SandboxInputs = [path: string, mode: number, sha: string][];
export function sandboxInputs(
  root: string,
  signal: AbortSignal,
  guard?: () => void,
) {
  return snapshot(root, undefined, signal, guard);
}

/** Never bind-mount user tree. Only files accepted by file policy enter this copy. */
async function snapshot(
  root: string,
  dir: string | undefined,
  signal: AbortSignal,
  guard?: () => void,
) {
  const inputs: SandboxInputs = [];
  let bytes = 0,
    count = 0;
  async function walk(src: string, dst?: string) {
    guard?.();
    for (const name of readdirSync(src).sort()) {
      if (++count > 30000) throw Error("Sandbox file limit");
      if (count % 32 === 0) {
        await setImmediate();
        guard?.();
      }
      signal.throwIfAborted();
      const file = join(src, name);
      if (file === dir) continue;
      let path: string;
      try {
        path = safePath(root, file);
      } catch {
        continue;
      }
      const target = dst ? join(dst, name) : undefined;
      const rel = relative(root, file).split(sep).join("/");
      const stat = statSync(path);
      if (stat.isDirectory()) {
        inputs.push([rel + "/", 0o755, ""]);
        if (target) mkdirSync(target, { mode: 0o755 });
        await walk(path, target);
      } else {
        const data = readChecked(path, 128 * 1024 * 1024 - bytes);
        bytes += data.length;
        const mode = stat.mode & 0o111 ? 0o755 : 0o644;
        inputs.push([
          rel,
          mode,
          createHash("sha256").update(data).digest("hex"),
        ]);
        if (target) writeFileSync(target, data, { flag: "wx", mode });
      }
    }
  }
  await walk(root, dir);
  return inputs;
}
// Only constants are shell code. Hashes, cwd, executable and argv remain separate
// positional arguments. Validate copied bytes before extraction in private tmpfs.
const prepareContainer = [
  "umask 077",
  'if [ -n "$1" ]; then',
  "  dd if=/opt/toolchain/go/sdk.tar.gz of=/tmp/sdk.tgz bs=8M status=none",
  '  printf "%s  /tmp/sdk.tgz\\n" "$1" | sha256sum --status -c - || { echo "SDK checksum mismatch" >&2; exit 1; }',
  "  tar --no-overwrite-dir --no-same-owner --no-same-permissions -xzf /tmp/sdk.tgz -C /opt/sdk",
  "  rm /tmp/sdk.tgz",
  "  export GOROOT=/opt/sdk/go PATH=/opt/sdk/go/bin:$PATH",
  "fi",
  'if [ -n "$2" ]; then',
  "  dd if=/opt/toolchain/go/gocache.tar.gz of=/tmp/seed.tgz bs=8M status=none",
  '  printf "%s  /tmp/seed.tgz\\n" "$2" | sha256sum --status -c - || { echo "SDK cache checksum mismatch" >&2; exit 1; }',
  "  export GOCACHE=/tmp/gocache/seed && mkdir /tmp/gocache/seed && tar --no-overwrite-dir --no-same-owner --no-same-permissions -xzf /tmp/seed.tgz -C /tmp/gocache/seed",
  "  rm /tmp/seed.tgz",
  "fi",
  "umask 022",
  "cp -R /input/. /work/",
  'cd "/work/$3"',
  "shift 3",
  'exec "$@"',
].join("\n");

export async function runProcess(
  root: string,
  spec: ProcessSpec,
  signal: AbortSignal,
  isolated: boolean,
  verified?: Sandbox,
  onStart?: ProcessObserver,
  guard?: () => void,
  expected?: SandboxInputs,
  beforeStart?: () => void,
  onOutput?: OutputObserver,
  supervisor?: Supervised,
): Promise<ProcessResult> {
  const coldGo =
    isolated &&
    process.env.DOVETAIL_SANDBOX_RUNTIME &&
    spec.executable === "go";
  const timeout = spec.timeout ?? (coldGo ? 240000 : 120000),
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
    if (supervisor) throw Error("Background requires verified Docker");
    const { executable, cwd, env, cli } = resolveHost(root, spec);
    guard?.();
    return hostRun(
      executable,
      cli ? [cli, ...spec.argv] : spec.argv,
      cwd,
      env,
      signal,
      timeout,
      max,
      guard,
      onStart,
    );
  }
  environment(spec);
  const base = safePath(root, ".");
  const cwd = relative(base, safePath(root, spec.cwd ?? "."))
    .split(sep)
    .join("/");
  const {
    docker,
    prefix,
    id,
    env,
    runtime,
    goCacheDigest,
    goSdkDigest,
    largerSdk,
  } = (verified && probes.get(verified)) || (await backend(signal));
  if (verified) probes.delete(verified);
  const go = runtime && spec.executable === "go";
  const seed = (go && goCacheDigest) || "";
  const sdk = (go && goSdkDigest) || "";
  for (const [hash, file] of [
    [seed, "go/gocache.tar.gz"],
    [sdk, "go/sdk.tar.gz"],
  ]) {
    if (!hash) continue;
    if (!/^[a-f0-9]{64}$/i.test(hash))
      throw Error("Invalid pinned Go archive SHA256");
    const archive = statSync(safePath(runtime!, file));
    if (!archive.isFile() || archive.size > 100 * 1024 * 1024)
      throw Error("Invalid SDK seed archive");
  }
  const privateDir = mkdtempSync(join(tmpdir(), "dovetail-copy-"));
  const dir = join(privateDir, "input");
  const name = "dovetail-" + randomUUID();
  try {
    if (/[,\r\n"]/.test(dir)) throw Error("Unsupported temporary path");
    mkdirSync(dir);
    const inputs = await snapshot(base, dir, signal, guard);
    if (expected && JSON.stringify(inputs) !== JSON.stringify(expected))
      throw Error("Sandbox inputs changed after approval");
    chmodSync(dir, 0o755);
    const owner = supervisor?.owner ?? {
      home: privateDir,
      root,
      session: name,
      generation: "",
    };
    const claim = claimContainer(
      owner,
      supervisor?.id ?? randomUUID(),
      prefix,
      id,
      name,
      timeout,
      !!supervisor?.input,
    );
    const args = [
      ...prefix,
      "run",
      "--name",
      name,
      ...claimArgs(owner.home, claim),
      "--log-driver=local",
      "--log-opt=max-size=1m",
      "--log-opt=max-file=1",
      "--log-opt=compress=false",
      ...(supervisor?.input ? ["--interactive"] : []),
      ...isolation.map((arg) =>
        sdk &&
        largerSdk &&
        (arg === "--memory=512m" || arg === "--memory-swap=512m")
          ? arg.replace("512m", "1024m")
          : arg,
      ),
      ...runtimeOptions(base, runtime),
      ...(sdk ? ["--tmpfs", "/opt/sdk:rw,exec,size=320m,mode=1777"] : []),
      ...(seed || (sdk && largerSdk)
        ? ["--tmpfs", "/tmp/gocache:rw,noexec,size=220m,mode=1777"]
        : []),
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
      // A detached Docker daemon outlives a crashed client. Keep a second
      // deadline inside background containers. No fallback if timeout is missing.
      onOutput
        ? prepareContainer.replace(
            'exec "$@"',
            "exec /usr/bin/timeout -k 2 " + Math.ceil(timeout / 1000) + ' "$@"',
          )
        : prepareContainer,
      "dovetail",
      sdk,
      seed,
      cwd,
      ...(supervisor?.input
        ? [
            "python3",
            "-I",
            "-S",
            "-u",
            "-c",
            terminalRelay,
          ]
        : []),
      spec.executable,
      ...spec.argv,
    ];
    beforeStart?.();
    guard?.();
    supervisor?.onClaim(claim);
    guard?.();
    const result = await hostRun(
      docker,
      args,
      tmpdir(),
      env,
      signal,
      timeout,
      max,
      // JobSupervisor separately monitors its long-lived grant.
      supervisor ? undefined : guard,
      onStart ? (pid) => onStart(pid, name) : undefined,
      onOutput,
      supervisor?.input,
      supervisor?.detach,
    );
    if (result.detached && !result.cancelled && !result.timedOut)
      return result;
    if (
      result.cancelled ||
      result.timedOut ||
      (supervisor && result.code !== 0)
    ) {
      try {
        await inspectOwned(
          owner,
          claim,
          { docker, prefix, env },
          "stop",
          () => {},
        );
      } catch {
        throw Error("Verify Docker cleanup: " + name);
      }
    }
    discard(owner.home, claim);
    return result;
  } finally {
    rmSync(privateDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
