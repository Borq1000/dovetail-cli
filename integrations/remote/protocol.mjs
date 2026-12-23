import { X509Certificate } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

export const host = "127.0.0.1",
  endpoint = "/v1/check",
  suite = "node-tests";
export const statuses = [
  "passed",
  "failed",
  "inconclusive",
  "cancelled",
  "timeout",
  "unknown",
  "stale",
];
export const revisionPattern = /^[0-9a-f]{64}$/;
export function validTask(task) {
  return (
    task?.v === 1 &&
    task.suite === suite &&
    typeof task.id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      task.id,
    ) &&
    typeof task.revision === "string" &&
    revisionPattern.test(task.revision)
  );
}
export function tlsIdentity(dir) {
  const privateMode = (stat) =>
    process.platform === "win32" ||
    (stat.uid === process.getuid() && !(stat.mode & 0o077));
  if (
    !isAbsolute(dir) ||
    relative(dir, realpathSync.native(dir)) !== "" ||
    !privateMode(lstatSync(dir))
  )
    throw Error("Private credential directory required");
  function load(file) {
    const path = join(dir, file),
      stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 16384 ||
      (file === "key.pem" && !privateMode(stat))
    )
      throw Error("Unsafe credential file");
    return readFileSync(path);
  }
  const cert = load("cert.pem"),
    key = load("key.pem"),
    ca = load("peer.pem");
  const peer = new X509Certificate(ca).fingerprint256;
  const identity = new X509Certificate(cert).fingerprint256;
  if (peer === identity)
    throw Error("Use different client and worker identities");
  return {
    peer,
    identity,
    tls: { key, cert, ca, minVersion: "TLSv1.3", rejectUnauthorized: true },
  };
}
export async function boundedJson(stream) {
  const chunks = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > 1024) throw Error("Excessive message");
    chunks.push(part);
  }
  const text = Buffer.concat(chunks).toString("utf8"),
    obj = JSON.parse(text);
  if (JSON.stringify(obj) !== text) throw Error("Invalid encoding");
  return obj;
}
