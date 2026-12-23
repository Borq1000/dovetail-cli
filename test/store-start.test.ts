import test from "node:test";
import assert from "node:assert/strict";
import { Worker, workerData, parentPort } from "node:worker_threads";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { open } from "../src/store/schema.js";

const count = 6;
if (parentPort && workerData?.type === "cold-history") {
  const { root, base, id } = workerData;
  const start: Int32Array = workerData.start;
  for (let round = 0; round < start.length; round++) {
    // All clients are ready before the first open of each new shared home.
    if (Atomics.add(start, round, 1) === count - 1)
      Atomics.notify(start, round);
    for (;;) {
      const current = Atomics.load(start, round);
      if (current === count) break;
      assert.notEqual(Atomics.wait(start, round, current, 15000), "timed-out");
    }
    const db = open(root, join(base, String(round)));
    try {
      assert.equal(
        db.prepare("PRAGMA journal_mode").get()?.journal_mode,
        "wal",
      );
      db.exec("CREATE TABLE IF NOT EXISTS startup(client INTEGER PRIMARY KEY)");
      db.prepare("INSERT INTO startup VALUES (?)").run(id);
    } finally {
      db.close();
    }
  }
} else {
  test("SDK concurrent first use from six projects migrates one WAL database and preserves all writes", async (t) => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-cold-")));
    t.after(() =>
      rmSync(base, { recursive: true, force: true, maxRetries: 3 }),
    );
    const start = new Int32Array(
      new SharedArrayBuffer(8 * Int32Array.BYTES_PER_ELEMENT),
    );
    const roots = Array.from({ length: count }, (_, id) => {
      const root = join(base, "project" + id);
      mkdirSync(root);
      return root;
    });
    const children = roots.map(
      (root, id) =>
        new Worker(new URL(import.meta.url), {
          workerData: { type: "cold-history", root, base, start, id },
        }),
    );
    try {
      await Promise.all(
        children.map(
          (child) =>
            new Promise<void>((resolve, reject) => {
              child.once("error", reject);
              child.once("exit", (code) =>
                code === 0 ? resolve() : reject(Error("client exit " + code)),
              );
            }),
        ),
      );
    } finally {
      await Promise.all(children.map((child) => child.terminate()));
    }
    for (let round = 0; round < start.length; round++) {
      const db = open(roots[0], join(base, String(round)));
      try {
        assert.equal(
          db.prepare("SELECT count(*) AS n FROM startup").get()?.n,
          count,
        );
        assert.equal(
          db.prepare("PRAGMA integrity_check").get()?.integrity_check,
          "ok",
        );
      } finally {
        db.close();
      }
    }
  });
}
