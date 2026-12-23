import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { localDocker } from "../src/security/process.js";
import { checkDetachedJobs } from "../src/security/jobs.js";
import {
  inspectOwned,
  validateInput,
  type Attachment,
  type Claim,
} from "../src/security/ownership.js";

function setup(t: TestContext, image?: string) {
  const base = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-process56-")),
  );
  const root = join(base, "repo"),
    home = join(base, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  config.trust(true);
  const store = new Store(root, home);
  const { id } = store.create("demo", "build");
  const broker = new Broker(config, store, id, async () => true, "ask");
  broker.enableJobs();
  const jobs = broker.jobs!;
  const old = process.env.DOVETAIL_SANDBOX_IMAGE;
  if (image) process.env.DOVETAIL_SANDBOX_IMAGE = image;
  else delete process.env.DOVETAIL_SANDBOX_IMAGE;
  t.after(async () => {
    if (old) process.env.DOVETAIL_SANDBOX_IMAGE = old;
    else delete process.env.DOVETAIL_SANDBOX_IMAGE;
    await jobs.close();
    store.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const signal = AbortSignal.timeout(90000);
  const launch = () =>
    broker.execute(
      {
        name: "start_pty",
        id: "start",
        arguments: { executable: "python3", argv: ["worker.py"] },
      },
      "build",
      signal,
    );
  return { root, home, config, store, id, jobs, signal, launch };
}

test("F175 PTY refuses absent isolation, embedded controls and overlong UTF-8 lines", async (t) => {
  const { jobs, launch } = setup(t);
  assert((await launch()).denied);
  assert.deepEqual(jobs.list(), []);
  for (const bad of ["a\nb", "\x1b[A", "\x7f", "я".repeat(2048)])
    assert.throws(() => validateInput(bad), /invalid/);
  validateInput("я".repeat(2047) + "a");
});

test("F176 F177 aliases and bounded non-PTY output stay in the originating session", (t) => {
  const { jobs, store, id } = setup(t);
  for (const key of ["", "a b", "../foo", "a".repeat(33), "123"])
    assert.throws(() => jobs.validateName(key), /name/);
  store.append(id, "job.named", { id: "abc", name: "one" });
  store.append(id, "job.finished", {
    id: "abc",
    code: 17,
    archive: { stdout: "ARCHIVE_ONLY" },
  });
  assert.equal(jobs.resolve("one"), "abc");
  assert.throws(() => jobs.validateName("one"), /used/);
  assert(!store.export(id).includes("ARCHIVE_ONLY"));
  const fork = store.fork(id);
  assert(!store.events(fork.id).some((event) => event.type.startsWith("job.")));
});

test(
  "F295 verified Docker refuses changed PID, start stamp, owner, expired or changed grant",
  {
    skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE,
  },
  async (t) => {
    const { root, home, config, store, id, jobs, signal, launch } = setup(
      t,
      process.env.DOVETAIL_TEST_PYTHON_IMAGE,
    );
    writeFileSync(
      join(root, "worker.py"),
      'print("READY",flush=True)\nwhile True: print("ACK_"+input(),flush=True)\n',
    );
    const started = await launch();
    assert(started.ok, started.content);
    const key = JSON.parse(started.content).id;
    jobs.name(key, "service");
    for (
      let i = 0;
      i < 450 && jobs.active && !jobs.log(key).stdout?.includes("READY");
      i++
    )
      await delay(100);
    assert.match(jobs.log(key).stdout!, /READY/);
    await jobs.detach(key, signal);
    assert.throws(
      () => checkDetachedJobs(id, store.jobEvents(id)),
      /jobs stop/,
    );
    const events = store.events(id);
    const attachment = events.find((e) => e.type === "job.detached")!.data
      .attachment as Attachment;
    const claim: Claim = {
      ...(events.find((e) => e.type === "job.claim")!.data as Claim),
      attachment,
    };
    const owner = {
      root,
      home,
      session: id,
      generation: config.trustVersion,
      policy: attachment.policy,
    };
    const local = await localDocker(signal);
    const guard = () => signal.throwIfAborted();
    for (const changed of [
      { pid: attachment.pid + 1 },
      { startedAt: "changed" },
    ]) {
      const bad = { ...claim, attachment: { ...attachment, ...changed } };
      for (const action of ["log", "input", "stop"] as const)
        await assert.rejects(
          inspectOwned(owner, bad, local, action, guard, "NEVER"),
          /ownership/,
        );
    }
    await assert.rejects(
      inspectOwned(
        { ...owner, session: "wrong" },
        claim,
        local,
        "input",
        guard,
        "NEVER",
      ),
      /Session/,
    );
    await assert.rejects(
      inspectOwned(
        { ...owner, policy: "changed" },
        claim,
        local,
        "input",
        guard,
        "NEVER",
      ),
      /revoked/,
    );
    await assert.rejects(
      inspectOwned(
        owner,
        { ...claim, expires: Date.now() - 1 },
        local,
        "input",
        guard,
        "NEVER",
      ),
      /expired/,
    );
    await assert.rejects(
      inspectOwned(
        owner,
        { ...claim, attachment: undefined },
        local,
        "input",
        guard,
        "NEVER",
      ),
      /grant/,
    );
    await assert.rejects(
      inspectOwned(
        owner,
        claim,
        local,
        "input",
        () => {
          throw Error("revoked");
        },
        "NEVER",
      ),
      /revoked/,
    );
    await inspectOwned(owner, claim, local, "input", guard, "GOOD");
    for (let i = 0; i < 100 && !jobs.log(key).stdout?.includes("ACK_GOOD"); i++)
      await delay(100);
    assert.match(jobs.log(key).stdout!, /ACK_GOOD/);
    assert.doesNotMatch(jobs.log(key).stdout!, /NEVER/);
    assert.equal((await jobs.stop(key)).status, "cancelled");
    checkDetachedJobs(id, store.jobEvents(id));
    assert.equal(jobs.active, 0);
    assert.deepEqual(await jobs.lost(signal), []);
  },
);
