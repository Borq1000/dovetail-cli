import { randomUUID } from "node:crypto";
import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import {
  host,
  endpoint,
  suite,
  validTask,
  tlsIdentity,
  boundedJson,
  statuses,
} from "./protocol.mjs";

// Call only from the trusted host application. Neither consent nor credentials
// belong in a model-visible tool schema.
export async function verify({
  credentials,
  port,
  revision,
  id = randomUUID(),
  signal,
  consent,
  ...extra
}) {
  const task = { v: 1, suite, id, revision };
  if (
    !validTask(task) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    Object.keys(extra).length
  )
    throw Error("Invalid verification scope");
  signal?.throwIfAborted();
  const { peer, identity, tls } = tlsIdentity(credentials);
  const scope = Object.freeze({ ...task, host, port, peer, identity });
  if (typeof consent !== "function" || (await consent(scope)) !== true)
    throw Error("Explicit transfer consent required");
  signal?.throwIfAborted();
  const body = JSON.stringify(task);
  const deadline = AbortSignal.timeout(105000);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...tls,
        host,
        port,
        path: endpoint,
        agent: false,
        method: "POST",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        maxHeaderSize: 4096,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        checkServerIdentity(name, cert) {
          if (cert.fingerprint256 !== peer)
            return Error("Wrong verification host");
          return checkServerIdentity(name, cert);
        },
      },
      async (res) => {
        try {
          if (res.statusCode !== 200) {
            res.destroy();
            throw Error("Verification refused " + res.statusCode);
          }
          const m = await boundedJson(res);
          if (
            !validTask(m) ||
            m.id !== id ||
            m.revision !== revision ||
            !statuses.includes(m.status) ||
            !Number.isSafeInteger(m.tests) ||
            m.tests < 0 ||
            m.tests > 100000 ||
            (m.status === "passed" && m.tests < 1) ||
            Object.keys(m).length !== 6
          )
            throw Error();
          resolve({ ...task, status: m.status, tests: m.tests });
        } catch (e) {
          reject(
            /^Verification refused [0-9]{3}$/.test(e?.message)
              ? e
              : Error("No verifiable receipt"),
          );
        }
      },
    );
    req.on("error", (e) =>
      reject(
        Error(
          e.name === "AbortError"
            ? "Aborted. Reconcile this request before retrying."
            : "No verifiable receipt. Do not retry automatically.",
        ),
      ),
    );
    req.end(body);
  });
}
