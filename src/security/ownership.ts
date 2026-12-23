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
}
const scope = (owner: Owner) => digest([owner.home, owner.root, owner.session]);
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
    issuer: digest(owner.generation),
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
export function checkClaim(
  owner: Owner,
  claim: Claim,
  local: Local,
  action: "stop" | "log" | "status",
) {
  if (
    !claim ||
    claim.owner !== scope(owner) ||
    digest(local.prefix) !== claim.host
  )
    throw Error("Session or Docker endpoint changed");
  if (
    action === "log" &&
    (!owner.generation ||
      claim.issuer !== digest(owner.generation) ||
      !Number.isSafeInteger(claim.expires) ||
      !Number.isSafeInteger(claim.started) ||
      claim.expires - claim.started > 600000 ||
      Date.now() < claim.started ||
      Date.now() >= claim.expires)
  )
    throw Error("Background access revoked or expired");
}
async function control(local: Local, args: string[]) {
  return exec(local.docker, [...local.prefix, ...args], {
    cwd: tmpdir(),
    env: local.env,
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 128 * 1024,
  });
}
// Do not guess ownership from a reused PID or a container name. The cidfile
// is created by the CLI in private state, outside every mounted volume.
export async function inspectOwned(
  owner: Owner,
  claim: Claim,
  local: Local,
  action: "stop" | "log" | "status",
  guard: () => void,
) {
  checkClaim(owner, claim, local, action);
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
  if (!result) return { id: claim.id, status: "gone" };
  const [info] = JSON.parse(result.stdout);
  if (
    info.Id !== cid ||
    info.Name !== "/" + claim.container ||
    info.Image !== claim.image ||
    !Object.entries(labels(claim)).every(
      ([k, v]) => info.Config?.Labels?.[k] === v,
    ) ||
    info.HostConfig?.NetworkMode !== "none" ||
    !info.HostConfig?.ReadonlyRootfs
  )
    throw Error("Container ownership mismatch");
  checkClaim(owner, claim, local, action);
  guard();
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
