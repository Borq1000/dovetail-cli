import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  realpathSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Broker } from "../src/broker.js";
import { replay } from "../src/parallel/verification.js";
import { demoFiles } from "../src/core/demo.js";

for (const after of [1, 2]) {
  test(
    "I06 checkout revision must remain the same through replay receipt " +
      after,
    async (t) => {
      const dir = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-checkout-replay-")),
      );
      const root = join(dir, "project"),
        home = join(dir, "state");
      mkdirSync(root);
      mkdirSync(home, { mode: 0o700 });
      const config = new Config(home, root);
      config.trust(true);
      const db = new Store(root, home);
      t.after(() => {
        db.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
      });
      for (const [name, value] of Object.entries(demoFiles))
        writeFileSync(
          join(root, name),
          value.replace('"student": 15', '"student": 10'),
        );
      const broker = new Broker(
        config,
        db,
        db.create("demo").id,
        async () => false,
        "workspace",
      );
      const checks = Array.from({ length: 2 }, () => ({
        name: "demo_test" as const,
        arguments: {},
      }));
      const calls = t.mock.method(broker, "execute");
      const receipts: string[] = [];
      await assert.rejects(
        replay(
          broker,
          checks,
          new AbortController().signal,
          () => {},
          (_name, check) => {
            receipts.push(check.revision);
            if (receipts.length === after)
              writeFileSync(join(root, "dependency.ts"), "// new user code");
          },
        ),
        /changed during verification/i,
      );
      assert.equal(receipts.length, after);
      assert.equal(calls.mock.callCount(), after);
    },
  );
}
