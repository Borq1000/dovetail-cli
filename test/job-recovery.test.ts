import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  realpathSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { localDocker } from "../src/security/process.js";
import { inspectOwned, type Claim } from "../src/security/ownership.js";

test(
  "F177 crash, reattach logs to verified receipt, reject another owner and stop after revocation",
  { skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE },
  async (t) => {
    const base = realpathSync.native(
      mkdtempSync(join(tmpdir(), "dt-interrupted-")),
    );
    t.after(() =>
      rmSync(base, { recursive: true, force: true, maxRetries: 5 }),
    );
    const root = join(base, "repo"),
      home = join(base, "state"),
      temp = join(base, "temporary");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(temp);
    writeFileSync(
      join(root, "run.py"),
      'import time\nprint("API_KEY=never_publish",flush=True)\nprint("READY",flush=True)\ntime.sleep(100)\n',
    );
    // The child deliberately exits without running Broker or Store cleanup.
    const script = [
      'import {Broker} from "./dist/src/broker.js"',
      'import {Store} from "./dist/src/store/index.js"',
      'import {Config} from "./dist/src/config.js"',
      'import {setTimeout as delay} from "node:timers/promises"',
      "const [home,root]=process.argv.slice(1)",
      "const c=new Config(home,root);c.trust(true)",
      "const db=new Store(root,home)",
      'const {id}=db.create("demo","build")',
      'db.append(id,"message.user",{content:"test job recovery"})',
      'const b=new Broker(c,db,id,async()=>true,"workspace");b.enableJobs()',
      'const start=await b.execute({name:"start_process",id:"start",arguments:{executable:"python3",argv:["run.py"],timeout:120000}},"build",AbortSignal.timeout(120000))',
      "if(!start.ok)throw Error(start.content)",
      "const job=JSON.parse(start.content).id",
      'for(let i=0;i<450 && b.jobs.active && !b.jobs.log(job).stdout.includes("READY");i++)await delay(100)',
      'if(!b.jobs.log(job).stdout.includes("READY")) { const reason = JSON.stringify(b.jobs.log(job)); await b.jobs.close(); throw Error(reason) }',
      "console.log(JSON.stringify({id,job}));process.exit(0)",
    ].join(";\n");
    const stdout = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script, home, root],
      {
        encoding: "utf8",
        timeout: 120000,
        windowsHide: true,
        env: {
          ...process.env,
          TMP: temp,
          TEMP: temp,
          TMPDIR: temp,
          DOVETAIL_SANDBOX_IMAGE: process.env.DOVETAIL_TEST_PYTHON_IMAGE,
        },
      },
    );
    const { id, job } = JSON.parse(stdout.trim());
    const db = new Store(root, home);
    const config = new Config(home, root);
    const session = db.resume(id);
    assert(!session.readOnly);
    const b = new Broker(config, db, id, async () => false, "ask");
    b.enableJobs();
    const jobs = b.jobs!;
    const signal = AbortSignal.timeout(30000);
    try {
      const open = await jobs.lost(signal);
      assert.equal(open.length, 1);
      assert.equal(open[0].status, "running");
      const receipt = db.events(id).find((e) => e.type === "job.claim")!
        .data as Claim;
      const local = await localDocker(signal);
      const owner = {
        session: id,
        root,
        home,
        generation: config.trustVersion,
      };
      await assert.rejects(
        inspectOwned(
          { ...owner, session: "wrong" },
          receipt,
          local,
          "stop",
          () => {},
        ),
        /Session/,
      );
      await assert.rejects(
        inspectOwned(
          owner,
          { ...receipt, image: "wrong" },
          local,
          "stop",
          () => {},
        ),
        /ownership/,
      );
      await assert.rejects(
        inspectOwned(
          owner,
          { ...receipt, expires: Date.now() - 1 },
          local,
          "log",
          () => {},
        ),
        /expired/,
      );
      const log = await jobs.recover("log", job, signal);
      assert.match(JSON.stringify(log), /READY/);
      assert.doesNotMatch(JSON.stringify(log), /never_publish/);
      config.trust(false);
      await assert.rejects(jobs.recover("log", job, signal), /revoked/);
      assert.equal(
        (await jobs.recover("stop", job, signal)).status,
        "cancelled",
      );
      assert.deepEqual(await jobs.lost(signal), []);
      assert(!readdirSync(home).some((p) => p.endsWith(".cid")));
    } finally {
      try {
        if ((await jobs.lost(signal)).length)
          await jobs.recover("stop", job, signal);
      } finally {
        db.close();
      }
    }
  },
);
