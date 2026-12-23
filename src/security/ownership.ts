import { createHash, randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { readChecked } from "./path.js";

const exec = promisify(execFile);
const digest = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
interface Local {
  docker: string;
  prefix: string[];
  env: NodeJS.ProcessEnv;
}
export interface Owner {
  home: string;
  root: string;
  session: string;
  generation: string;
  policy?: string;
}
export interface Attachment {
  pid: number;
  startedAt: string;
  policy?: string;
}
export interface Claim {
  id: string;
  owner: string;
  issuer: string;
  nonce: string;
  host: string;
  image: string;
  container: string;
  started: number;
  expires: number;
  pty: boolean;
  attachment?: Attachment;
}
const scope = (owner: Owner) => digest([owner.home, owner.root, owner.session]);
export const issuer = (owner: Owner) => digest(owner.generation);
function file(home: string, claim: Claim) {
  if (!/^[a-f0-9-]{36}$/.test(claim.nonce)) throw Error("Invalid job nonce");
  return join(home, "docker-" + claim.nonce + ".cid");
}
export function claimContainer(
  owner: Owner,
  id: string,
  host: string[],
  image: string,
  container: string,
  timeout: number,
  pty: boolean,
): Claim {
  const started = Date.now();
  return {
    id,
    owner: scope(owner),
    issuer: issuer(owner),
    nonce: randomUUID(),
    host: digest(host),
    image,
    container,
    started,
    expires: started + timeout,
    pty,
  };
}
function labels(claim: Claim) {
  return {
    "io.dovetail.scope": claim.owner,
    "io.dovetail.job": claim.id,
    "io.dovetail.nonce": claim.nonce,
  };
}
export function claimArgs(home: string, claim: Claim) {
  return [
    "--cidfile",
    file(home, claim),
    ...Object.entries(labels(claim)).flatMap(([k, v]) => [
      "--label",
      k + "=" + v,
    ]),
  ];
}
export function discard(home: string, claim: Claim) {
  rmSync(file(home, claim), { force: true });
}
type Action = "stop" | "log" | "status" | "detach" | "input";
export function checkClaim(
  owner: Owner,
  claim: Claim,
  local: Local,
  action: Action,
) {
  if (
    !claim ||
    claim.owner !== scope(owner) ||
    digest(local.prefix) !== claim.host
  )
    throw Error("Session or Docker endpoint changed");
  if (
    (action === "log" || action === "detach" || action === "input") &&
    (!owner.generation ||
      claim.issuer !== issuer(owner) ||
      (claim.attachment && claim.attachment.policy !== owner.policy) ||
      !Number.isSafeInteger(claim.expires) ||
      !Number.isSafeInteger(claim.started) ||
      claim.expires - claim.started > 600000 ||
      Date.now() < claim.started ||
      Date.now() >= claim.expires)
  )
    throw Error("Background access revoked or expired");
  if (action === "input" && (!claim.pty || !claim.attachment))
    throw Error("No matching detached PTY grant");
}
async function control(local: Local, args: string[], line?: string) {
  const pending = exec(local.docker, [...local.prefix, ...args], {
    cwd: tmpdir(),
    env: local.env,
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 128 * 1024,
  });
  if (line !== undefined) {
    const stdin = pending.child.stdin!;
    stdin.on("error", () => stdin.destroy());
    stdin.end(line + "\n");
  }
  return pending;
}

export function validateInput(text: string) {
  if (Buffer.byteLength(text) > 4095 || /[\x00-\x1f\x7f]/.test(text))
    throw Error("PTY input unavailable or invalid");
}

// Keep the master of the PTY inside the container. A separate feeder copies
// the original Docker stdin, which may reach EOF when the terminal leaves.
// The parent keeps the FIFO open so EOF never closes the child's terminal.
export const terminalRelay = `import os, pty, sys
path = "/tmp/dovetail-input"
os.mkfifo(path, 0o600)
fifo = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
if os.fork() == 0:
    while True:
        data = os.read(0, 4096)
        if not data:
            os._exit(0)
        os.write(fifo, data)
os.dup2(fifo, 0)
os.close(fifo)
code = os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:]))
sys.exit(code if code >= 0 else 128-code)`;

// Fixed in-container code only. Never put a line of user input in argv,
// shell source, a host file, the event stream or a Docker command label.
const sendLine = `import os, stat, sys
fd = os.open("/tmp/dovetail-input", os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
if not stat.S_ISFIFO(os.fstat(fd).st_mode):
    sys.exit(1)
data = sys.stdin.buffer.read(4097)
if not data.endswith(b"\\n") or len(data) > 4096 or os.write(fd, data) != len(data):
    sys.exit(1)`;
// Do not guess ownership from a reused PID or a container name. The cidfile
// is created by the CLI in private state, outside every mounted volume.
export async function inspectOwned(
  owner: Owner,
  claim: Claim,
  local: Local,
  action: Action,
  guard: () => void,
  line?: string,
) {
  checkClaim(owner, claim, local, action);
  if (action === "input") {
    if (line === undefined) throw Error("Missing PTY input");
    validateInput(line);
  }
  const path = file(owner.home, claim);
  if (!existsSync(path))
    throw Error("Missing Docker container receipt. No automatic action.");
  const cid = readChecked(path, 128).toString("utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(cid)) throw Error("Invalid container ID");
  const result = await control(local, ["container", "inspect", cid]).catch(
    (error) => {
      if (/No such (container|object)/i.test(String(error.stderr))) return null;
      throw Error("Cannot verify Docker ownership");
    },
  );
  if (!result) {
    if (action === "input" || action === "detach")
      throw Error("Container no longer available");
    return { id: claim.id, status: "gone" };
  }
  const [info] = JSON.parse(result.stdout);
  if (
    info.Id !== cid ||
    info.Name !== "/" + claim.container ||
    info.Image !== claim.image ||
    (claim.attachment &&
      (claim.attachment.pid !== info.State?.Pid ||
        claim.attachment.startedAt !== info.State?.StartedAt)) ||
    !Object.entries(labels(claim)).every(
      ([k, v]) => info.Config?.Labels?.[k] === v,
    ) ||
    info.HostConfig?.NetworkMode !== "none" ||
    !info.HostConfig?.ReadonlyRootfs
  )
    throw Error("Container ownership mismatch");
  checkClaim(owner, claim, local, action);
  guard();
  if (action === "detach" || action === "input") {
    const { Pid: pid, StartedAt: startedAt, Running: running } = info.State;
    if (
      !running ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof startedAt !== "string" ||
      !Date.parse(startedAt)
    )
      throw Error("No live container process");
    if (action === "detach")
      return {
        id: claim.id,
        status: "detach-on-exit",
        attachment: { pid, startedAt, policy: owner.policy } as Attachment,
      };
    await control(
      local,
      [
        "exec",
        "-i",
        "--user",
        "65534:65534",
        cid,
        "python3",
        "-I",
        "-S",
        "-c",
        sendLine,
      ],
      line,
    ).catch(() => {
      throw Error("Could not write to detached PTY");
    });
    guard();
    return { id: claim.id, status: "sent" };
  }
  if (action === "stop") {
    await control(local, ["rm", "-f", cid]).catch(() => {
      throw Error("Could not stop verified container");
    });
    return { id: claim.id, status: "cancelled" };
  }
  const status = info.State.Running ? "running" : String(info.State.Status);
  if (action === "status")
    return { id: claim.id, status, expires: claim.expires, pty: claim.pty };
  const logs = await control(local, ["logs", "--tail", "100", cid]).catch(
    () => {
      throw Error("Bounded Docker log unavailable");
    },
  );
  guard();
  checkClaim(owner, claim, local, action);
  return { id: claim.id, status, stdout: logs.stdout, stderr: logs.stderr };
}
