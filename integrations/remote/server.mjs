import { createServer } from "node:https";
import { createHash } from "node:crypto";
import { join, isAbsolute } from "node:path";
import { writeFileSync, realpathSync, lstatSync, existsSync } from "node:fs";
import { Config, stateDir } from "../../dist/src/config.js";
import {
  runProcess,
  sandboxInputs,
  sandboxStatus,
} from "../../dist/src/security/process.js";
import {
  host,
  endpoint,
  suite,
  validTask,
  tlsIdentity,
  boundedJson,
  revisionPattern,
} from "./protocol.mjs";

const command = { executable: "node", argv: ["--test", "--test-reporter=tap"] };
function requireSafe(value) {
  if (!value) throw Error("Unavailable");
}
function event(value) {
  if (process.send) {
    if (process.connected) process.send(value, () => {});
  } else console.log(JSON.stringify(value));
}
function interpret(result) {
  if (result.timedOut) return { status: "timeout", tests: 0 };
  if (result.cancelled) return { status: "cancelled", tests: 0 };
  if (result.code !== 0) return { status: "failed", tests: 0 };
  const lines = result.stdout.trim().split(/\r?\n/);
  const count = (label) => {
    const counts = lines.filter((line) => line.startsWith("# " + label + " "));
    const n = counts.length === 1 ? counts[0].split(" ")[2] : "";
    return /^\d{1,5}$/.test(n) ? Number(n) : null;
  };
  const tests = count("tests");
  if (
    !tests ||
    result.truncated ||
    count("pass") !== tests ||
    ["fail", "cancelled", "skipped", "todo"].some((k) => count(k) !== 0)
  )
    return { status: "inconclusive", tests: 0 };
  return { status: "passed", tests };
}
async function main() {
  const [action, directory, approved, limit, portArg = "0"] =
    process.argv.slice(2);
  requireSafe(
    isAbsolute(directory) &&
      isAbsolute(process.env.DOVETAIL_HOME) &&
      !process.env.DOVETAIL_SANDBOX_RUNTIME &&
      process.env.DOVETAIL_SANDBOX_IMAGE,
  );
  const root = realpathSync.native(directory);
  requireSafe(lstatSync(root).isDirectory());
  const home = stateDir(root, false),
    config = new Config(home, root),
    lease = config.trustVersion;
  const { peer, identity, tls } = tlsIdentity(home);
  function trusted() {
    requireSafe(lease && lease === config.trustVersion);
  }
  function guard() {
    trusted();
    const current = tlsIdentity(home);
    requireSafe(current.peer === peer && current.identity === identity);
  }
  async function snapshot(signal) {
    guard();
    const sandbox = await sandboxStatus(signal);
    requireSafe(sandbox.available);
    const inputs = await sandboxInputs(root, signal, trusted);
    guard();
    const revision = createHash("sha256")
      .update(
        JSON.stringify([
          1,
          suite,
          command,
          sandbox.reason,
          inputs,
          identity,
          peer,
          lease,
        ]),
      )
      .digest("hex");
    return { sandbox, inputs, revision };
  }
  const first = await snapshot(AbortSignal.timeout(30000));
  if (action === "inspect" && process.argv.length === 4) {
    event({ suite, revision: first.revision, peer, identity });
    return;
  }
  const timeout = Number(limit),
    port = Number(portArg);
  requireSafe(
    action === "serve" &&
      (process.argv.length === 6 || process.argv.length === 7) &&
      Number.isInteger(timeout) &&
      timeout >= 1000 &&
      timeout <= 60000 &&
      Number.isInteger(port) &&
      port >= 0 &&
      port <= 65535 &&
      revisionPattern.test(approved) &&
      approved === first.revision,
  );
  let active,
    remaining = 20;
  async function handle(req, res) {
    const deny = (code) => {
      if (!res.destroyed && !res.headersSent)
        res.writeHead(code, { connection: "close" }).end();
    };
    if (
      !req.socket.authorized ||
      req.socket.getPeerCertificate().fingerprint256 !== peer
    )
      return deny(403);
    if (
      req.method !== "POST" ||
      req.url !== endpoint ||
      req.headers["content-type"] !== "application/json" ||
      req.headers["transfer-encoding"] ||
      req.headers["content-encoding"] ||
      req.headers.authorization ||
      req.headers.cookie
    )
      return deny(400);
    const length = Number(req.headers["content-length"]);
    if (!Number.isInteger(length) || length < 1 || length > 1024)
      return deny(413);
    let task;
    try {
      task = await boundedJson(req);
    } catch {
      return deny(400);
    }
    if (!validTask(task) || Object.keys(task).length !== 4) return deny(400);
    if (task.revision !== approved) return deny(409);
    if (active || !remaining) return deny(429);
    const receipt = join(home, "check-" + task.id + ".json");
    if (existsSync(receipt)) return deny(409);
    const abort = (active = new AbortController());
    const { signal } = abort;
    const cancel = () => abort.abort();
    res.once("close", cancel);
    const watchdog = setTimeout(cancel, timeout + 30000);
    const revoke = setInterval(() => {
      try {
        guard();
      } catch {
        cancel();
      }
    }, 500);
    let started = false,
      observed = false,
      settled = false,
      result = { status: "unknown", tests: 0 };
    try {
      if (res.destroyed) return;
      // Persist the claim before starting Docker. Never replay a claim whose
      // outcome is absent, including after a worker crash or disconnect.
      guard();
      writeFileSync(receipt, JSON.stringify(task), {
        flag: "wx",
        flush: true,
        mode: 0o600,
      });
      remaining--;
      const pre = await snapshot(signal);
      if (pre.revision !== approved) return deny(409);
      const isolated = await runProcess(
        root,
        { ...command, timeout, maxOutput: 32768 },
        signal,
        true,
        pre.sandbox,
        () => {
          started = true;
          event({ kind: "start", id: task.id });
        },
        () => {
          guard();
          signal.throwIfAborted();
        },
        pre.inputs,
        undefined,
        (stream) => {
          if (stream === "stdout" && !observed) {
            observed = true;
            event({ kind: "observed", id: task.id });
          }
        },
      );
      settled = true;
      guard();
      const current = await sandboxInputs(root, signal, trusted);
      guard();
      signal.throwIfAborted();
      result =
        JSON.stringify(current) === JSON.stringify(pre.inputs)
          ? interpret(isolated)
          : { status: "stale", tests: 0 };
    } catch {
      if (signal.aborted && settled) result = { status: "cancelled", tests: 0 };
      if (!started) return deny(409);
      // A failure while terminating Docker is indeterminate. Leave its
      // receipt unknown rather than claiming the cancellation succeeded.
    } finally {
      clearInterval(revoke);
      clearTimeout(watchdog);
      res.off("close", cancel);
      if (started) {
        const data = { ...task, ...result };
        try {
          writeFileSync(receipt + ".result", JSON.stringify(data), {
            flag: "wx",
            flush: true,
            mode: 0o600,
          });
          event({ kind: "end", id: task.id, ...result });
          if (!res.destroyed)
            res
              .writeHead(200, {
                "content-type": "application/json",
                connection: "close",
              })
              .end(JSON.stringify(data));
        } catch {
          deny(503);
        }
      }
      active = undefined;
    }
  }
  const app = createServer(
    {
      ...tls,
      requestCert: true,
      maxHeaderSize: 4096,
      handshakeTimeout: 5000,
      headersTimeout: 5000,
      requestTimeout: 8000,
    },
    (req, res) => {
      handle(req, res).catch(() => res.destroy());
    },
  );
  app.maxConnections = 8;
  app.maxRequestsPerSocket = 1;
  app.setTimeout(95000);
  const stop = () => {
    active?.abort();
    app.close();
    app.closeAllConnections();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.once("disconnect", stop);
  app.once("error", () => {
    process.exitCode = 1;
    stop();
  });
  app.listen(port, host, () =>
    event({ kind: "ready", host, port: app.address().port }),
  );
}
main().catch(() => {
  console.error(
    "Refused. Check local trust, TLS identity, snapshot, limits and Docker availability.",
  );
  process.exitCode = 1;
});
