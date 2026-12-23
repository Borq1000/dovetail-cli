import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  chmodSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { Config } from "../../dist/src/config.js";
import { verify } from "./client.mjs";

const server = fileURLToPath(new URL("server.mjs", import.meta.url));
function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-executor-")));
  const dir = (name) => {
    const p = join(base, name);
    mkdirSync(p, { mode: 0o700 });
    return p;
  };
  const root = dir("repo"),
    home = dir("server"),
    client = dir("client"),
    other = dir("other");
  const config = new Config(home, root);
  config.trust(true);
  const openssl = process.env.DOVETAIL_TEST_OPENSSL || "openssl";
  for (const location of [home, client, other]) {
    const service = location === home;
    execFileSync(
      openssl,
      [
        "req",
        "-new",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-days",
        "1",
        "-nodes",
        "-subj",
        service ? "/CN=127.0.0.1" : "/CN=test-client",
        "-addext",
        "basicConstraints=critical,CA:FALSE",
        "-addext",
        "extendedKeyUsage=" + (service ? "serverAuth" : "clientAuth"),
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        "key.pem",
        "-out",
        "cert.pem",
      ],
      { cwd: location, windowsHide: true, stdio: "pipe" },
    );
    chmodSync(join(location, "key.pem"), 0o600);
  }
  copyFileSync(join(client, "cert.pem"), join(home, "peer.pem"));
  for (const d of [client, other])
    copyFileSync(join(home, "cert.pem"), join(d, "peer.pem"));
  const file = join(root, "check.test.cjs");
  const write = (source) => writeFileSync(file, source);
  const env = {
    DOVETAIL_HOME: home,
    DOVETAIL_SANDBOX_IMAGE: process.env.DOVETAIL_WORKER_TEST_IMAGE,
  };
  for (const k of [
    "PATH",
    "SystemRoot",
    "HOME",
    "TMP",
    "TEMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramFiles",
  ])
    if (process.env[k]) env[k] = process.env[k];
  let child;
  async function close() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    if (child.connected) child.disconnect();
    await done;
  }
  t.after(async () => {
    await close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const events = [];
  async function wait(kind, id) {
    for (let i = 0; i < 600; i++) {
      const event = events.find((e) => e.kind === kind && (!id || e.id === id));
      if (event) return event;
      if (child.exitCode !== null) break;
      await delay(50);
    }
    throw Error("No event " + kind + " " + JSON.stringify(events));
  }
  async function start(timeoutMs = 30000) {
    await close();
    events.length = 0;
    const args = [server, "inspect", root];
    const receipt = JSON.parse(
      execFileSync(process.execPath, args, {
        env,
        windowsHide: true,
        encoding: "utf8",
        timeout: 60000,
      }),
    );
    child = fork(server, ["serve", root, receipt.revision, String(timeoutMs)], {
      env,
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      windowsHide: true,
    });
    child.on("message", (m) => events.push(m));
    const ready = await wait("ready");
    assert.equal(ready.host, "127.0.0.1");
    assert.notEqual(child.pid, process.pid);
    return {
      credentials: client,
      port: ready.port,
      revision: receipt.revision,
      consent: async (scope) =>
        scope.suite === "node-tests" && scope.revision === receipt.revision,
    };
  }
  return {
    root,
    home,
    client,
    other,
    events,
    file,
    write,
    wait,
    start,
    config,
  };
}

function raw(options, payload) {
  const read = (name) => readFileSync(join(options.credentials, name + ".pem"));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: "/v1/check",
        method: "POST",
        key: read("key"),
        cert: read("cert"),
        ca: read("peer"),
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}
test(
  "F303 declined requests do not open a transport or send credentials",
  { skip: !process.env.DOVETAIL_TEST_OPENSSL },
  async (t) => {
    const x = fixture(t);
    let connections = 0;
    const trap = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    trap.listen(0, "127.0.0.1");
    await once(trap, "listening");
    t.after(() => trap.close());
    const opt = {
      port: trap.address().port,
      revision: "8".repeat(64),
      credentials: x.client,
    };
    await assert.rejects(verify(opt), /consent/);
    await assert.rejects(
      verify({
        ...opt,
        consent: async (scope) => {
          assert(Object.isFrozen(scope));
          assert.doesNotMatch(
            JSON.stringify(scope),
            /PRIVATE KEY|key\.pem|credentials/,
          );
          return false;
        },
      }),
      /consent/,
    );
    assert.equal(connections, 0);
  },
);
const docker = {
  skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE,
  timeout: 240000,
};
test(
  "F303 separate TLS peers, strict scope, no checkout mutation, no unapproved replay or output",
  docker,
  async (t) => {
    const x = fixture(t);
    const script =
      'const test=require("node:test");test("secret name 571",()=>{require("node:fs").writeFileSync("test-effect","marker");console.log("PRIVATE_2044",process.env.DOVETAIL_HOME)});';
    x.write(script);
    const opt = await x.start();
    const id = randomUUID();
    const body = { v: 1, suite: "node-tests", id, revision: opt.revision };
    await assert.rejects(
      verify({ ...opt, id, consent: async () => false }),
      /consent/,
    );
    await assert.rejects(
      verify({ ...opt, id, consent: async () => 1 }),
      /consent/,
    );
    await assert.rejects(verify({ ...opt, id, credentials: x.other }));
    copyFileSync(join(x.other, "cert.pem"), join(x.client, "peer.pem"));
    await assert.rejects(verify({ ...opt, id }));
    copyFileSync(join(x.home, "cert.pem"), join(x.client, "peer.pem"));
    await assert.rejects(verify({ ...opt, id, host: "example.invalid" }));
    assert.equal(
      await raw(opt, JSON.stringify({ ...body, command: "unexpected" })),
      400,
    );
    assert.equal(
      await raw(opt, JSON.stringify({ ...body, suite: "other" })),
      400,
    );
    assert.equal(
      await raw(opt, JSON.stringify({ ...body, revision: "1".repeat(64) })),
      409,
    );
    assert.equal(await raw(opt, "x".repeat(1025)), 413);
    assert.equal(x.events.filter((e) => e.kind === "start").length, 0);
    const result = await verify({ ...opt, id });
    assert.equal(result.status, "passed", JSON.stringify(result));
    assert.equal(result.tests, 1);
    assert.equal(result.id, id);
    assert.equal(existsSync(join(x.root, "test-effect")), false);
    assert.equal(readFileSync(x.file, "utf8"), script);
    assert.doesNotMatch(
      JSON.stringify([result, x.events]),
      /PRIVATE_2044|secret name|BEGIN.*KEY/,
    );
    await assert.rejects(verify({ ...opt, id }), /409/);
    const retry = await x.start();
    await assert.rejects(verify({ ...retry, id }), /409/);
    x.write(script + "\n// stale");
    await assert.rejects(verify(retry), /409/);
    x.write(script);
    x.config.trust(false);
    await assert.rejects(verify(retry));
    assert.equal(x.events.filter((e) => e.kind === "start").length, 0);
  },
);
test(
  "F303 time bound, failed suite, no empty success, concurrency and cancellation",
  docker,
  async (t) => {
    const x = fixture(t);
    x.write('require("node:test")("bad",()=>{throw Error("SECRET_FAIL")})');
    let opt = await x.start();
    const failed = await verify(opt);
    assert.equal(failed.status, "failed");
    assert.doesNotMatch(JSON.stringify(failed), /SECRET_FAIL/);
    x.write('require("node:test").skip("no evidence",()=>{})');
    opt = await x.start();
    assert.equal((await verify(opt)).status, "inconclusive");
    x.write(
      'require("node:test")("slow",async()=>new Promise(r=>setTimeout(r,45000)))',
    );
    opt = await x.start(2200);
    assert.equal((await verify(opt)).status, "timeout");
    opt = await x.start();
    const id = randomUUID(),
      abort = new AbortController();
    const pending = verify({ ...opt, id, signal: abort.signal });
    await x.wait("observed", id);
    await assert.rejects(verify(opt), /429/);
    abort.abort();
    await assert.rejects(pending, /abort/i);
    const stopped = await x.wait("end", id);
    assert.equal(stopped.status, "cancelled");
    await assert.rejects(verify({ ...opt, id }), /409/);
    const revoke = randomUUID();
    const revoking = verify({ ...opt, id: revoke });
    await x.wait("observed", revoke);
    x.config.trust(false);
    assert.equal((await revoking).status, "cancelled");
  },
);
