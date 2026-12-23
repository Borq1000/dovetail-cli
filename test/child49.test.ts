import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { localDocker, runProcess } from "../src/security/process.js";

const image = process.env.DOVETAIL_WORKER_TEST_IMAGE;
const docker = {
  skip: image ? false : "Needs a trusted local Linux Node image",
};
const exec = promisify(execFile);

function fixture(t: TestContext, role: string, isolated = true) {
  const temp = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt-child-")),
  );
  const folder = (name: string) => {
    const dir = join(temp, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    return dir;
  };
  const parent = new Config(folder("state"), folder("parent"));
  parent.trust(true);
  const target =
    role === "parent"
      ? parent
      : new Config(folder("private"), folder("worker"));
  if (target !== parent) parent.bindChild(target);
  const db = new Store(target.root, target.home);
  const { id } = db.create("fixture", "build");
  const broker = new Broker(target, db, id, async () => true, "workspace");
  broker.auditAgent = role;
  if (target !== parent) broker.approveProcess = async () => true;
  const previous = {
    DOVETAIL_FIXTURE_PARENT: process.env.DOVETAIL_FIXTURE_PARENT,
    DOVETAIL_SANDBOX_IMAGE: process.env.DOVETAIL_SANDBOX_IMAGE,
    DOVETAIL_SANDBOX_RUNTIME: process.env.DOVETAIL_SANDBOX_RUNTIME,
  };
  delete process.env.DOVETAIL_SANDBOX_RUNTIME;
  if (isolated && image) process.env.DOVETAIL_SANDBOX_IMAGE = image;
  else delete process.env.DOVETAIL_SANDBOX_IMAGE;
  process.env.DOVETAIL_FIXTURE_PARENT = "not-for-container";
  t.after(async () => {
    await broker.jobs?.close();
    db.close();
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const root = target.root;
  fs.writeFileSync(join(root, ".env"), "hidden");
  fs.writeFileSync(join(root, ".dovetailignore"), "blocked\n");
  fs.writeFileSync(join(root, "blocked"), "hidden");
  fs.writeFileSync(join(root, "source"), "original");
  fs.writeFileSync(join(root, "check.cjs"), probe);
  const signal = new AbortController();
  const run = () =>
    broker.execute(
      {
        name: "test",
        id: "probe",
        arguments: {
          executable: "node",
          argv: ["check.cjs"],
          env: { CI: "fixture" },
          timeout: 60000,
        },
      },
      "build",
      signal.signal,
    );
  return {
    root,
    broker,
    parent,
    signal,
    run,
    events: (type: string) => db.events(id).filter((e) => e.type === type),
  };
}

// Each generation must demonstrate the same restrictions before reporting ready.
// Keep both writing in /work until cancellation, with a finite safety deadline.
const probe = `
const assert = require("node:assert/strict");
const fs = require("node:fs");
const child = process.argv[2] === "child";
require("node:test")("sandbox",async () => {
  assert.equal(process.cwd(),"/work");
  assert.equal(process.getuid(),65534);
  assert.equal(process.env.CI,"fixture");
  assert.equal(process.env.DOVETAIL_FIXTURE_PARENT,undefined);
  assert.equal(fs.readFileSync("source","utf8"),"original");
  for (const prefix of ["", "/input/"]) {
    for (const file of [".env", "blocked"])
      assert.throws(()=>fs.readFileSync(prefix+file), {code:"ENOENT"});
  }
  for(const path of ["/outside","/input/source"])
    assert.throws(()=>fs.writeFileSync(path,"bad"),e=>["EROFS","EACCES"].includes(e.code));
  await assert.rejects(new Promise((resolve,reject)=>{
    const socket = require("node:net").connect(443,"192.0.2.1",()=>{socket.destroy();resolve()});
    socket.on("error",reject);
  }), e=>["ENETUNREACH","EHOSTUNREACH"].includes(e.code));
  const tag = child ? "CHILD" : "ROOT";
  const write = () => fs.appendFileSync(tag,"tick");
  write();
  setInterval(write,100);
  console.log("READY",tag,process.pid,process.ppid);
  if (!child) require("node:child_process").spawn(process.execPath,["check.cjs","child"],{stdio:"inherit"});
  setTimeout(()=>process.exit(1),45000);
});
`;

async function until<T>(get: () => Promise<T | undefined>, ms: number) {
  const end = Date.now() + ms;
  do {
    const result = await get();
    if (result !== undefined) return result;
    await delay(100);
  } while (Date.now() < end);
  assert.fail("Timed out waiting for fixture");
}

for (const role of ["parent", "worker"]) {
  test(
    "F302 " +
      role +
      " denies a test without isolation or after trust revocation",
    async (t) => {
      const f = fixture(t, role, false);
      assert.equal((await f.run()).processDenial, "isolation");
      f.parent.trust(false);
      const revoked = await f.run();
      assert(revoked.denied);
      assert.equal(revoked.processDenial, undefined);
      assert.equal(f.events("operation.process").length, 0);
    },
  );
  for (const mode of ["cancel", "revoke"]) {
    test(
      "F063/F302 " + role + " " + mode + " stops both Docker processes",
      docker,
      async (t) => {
        const f = fixture(t, role);
        const files = fs.readdirSync(f.root).sort();
        const local = await localDocker();
        const cli = async (...args: string[]) =>
          (
            await exec(local.docker, [...local.prefix, ...args], {
              env: local.env,
              windowsHide: true,
              timeout: 10000,
            })
          ).stdout.trim();
        const running = f.run();
        const premature = running.then((r) =>
          assert.fail("Exited before ready: " + r.content),
        );
        try {
          const name = await Promise.race([
            premature,
            until(
              async () =>
                f.events("operation.process")[0]?.data.container as
                  string | undefined,
              45000,
            ),
          ]);
          assert.match(name, /^dovetail-[a-f0-9-]{36}$/);
          await Promise.race([
            premature,
            until(async () => {
              const logs = await cli("logs", name).catch((error) => {
                if (/No such (container|object)/i.test(error.stderr)) return "";
                throw error;
              });
              const root = /READY ROOT (\d+)/.exec(logs);
              const child = /READY CHILD (\d+) (\d+)/.exec(logs);
              if (!root || !child) return;
              assert.equal(child[2], root[1]);
              assert.notEqual(child[1], root[1]);
              return true;
            }, 30000),
          ]);
          const listed = () =>
            cli("ps", "-aq", "--filter", "name=^/" + name + "$");
          assert.match(await listed(), /^[a-f0-9]{12,64}$/);
          if (mode === "cancel") f.signal.abort();
          else f.parent.trust(false);
          const result = await Promise.race([
            running,
            delay(15000, undefined, { ref: false }),
          ]);
          assert(result, "Running tree survived " + mode);
          assert(!result.ok && !result.check);
          if (mode === "cancel")
            assert.equal(JSON.parse(result.content).cancelled, true);
          else assert(result.denied);
          const receipt = f.events("permission.outcome").at(-1)?.data;
          assert.equal(receipt?.revoked, mode === "revoke");
          assert.equal(receipt?.aborted, mode === "cancel");
          if (mode === "revoke") {
            assert((await f.run()).denied);
            assert.equal(f.events("operation.process").length, 1);
          }
          for (let i = 0; i < 2; i++) {
            assert.equal(await listed(), "");
            assert.equal(
              fs.readFileSync(join(f.root, "source"), "utf8"),
              "original",
            );
            assert.deepEqual(fs.readdirSync(f.root).sort(), files);
            await delay(250);
          }
        } finally {
          f.signal.abort();
          await running;
        }
      },
    );
  }
}

test("F063 the host guard interrupts a silent process on revocation", async (t) => {
  const f = fixture(t, "parent", false);
  const result = await runProcess(
    f.root,
    {
      executable: process.execPath,
      argv: ["-e", "setInterval(() => {}, 1000)"],
      timeout: 5000,
    },
    f.signal.signal,
    false,
    undefined,
    () => f.parent.trust(false),
    () => {
      if (!f.parent.trusted) throw Error("revoked");
    },
  );
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 130);
});

test("F063 cancelled and revoked background jobs cannot register for dispatch", async (t) => {
  const f = fixture(t, "parent", false);
  f.broker.enableJobs();
  const jobs = f.broker.jobs!;
  const launch = (authorized: boolean) =>
    jobs.start(
      "revoked",
      f.root,
      { executable: "node", argv: ["--version"] },
      f.signal.signal,
      { available: true, reason: "unused" },
      () => authorized,
      () => {},
    );
  await assert.rejects(launch(false), /Job access revoked/);
  f.signal.abort();
  await assert.rejects(launch(true), { name: "AbortError" });
  assert.deepEqual(jobs.list(), []);
  assert.equal(f.events("job.claim").length, 0);
});
