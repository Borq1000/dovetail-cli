import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";

test("N11 display traffic never waits for the writer lock on the keystroke path, while decisions and effects follow all observations", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-display-")));
  const home = join(dir, "state"),
    root = join(dir, "project");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  let store = new Store(root, home, (text) =>
    text.replaceAll("DO_NOT_SHOW", "[redacted]"),
  );
  const id = store.create("demo").id;
  const team = new Team(store, id);
  const channel = team.start(
    "qa",
    "demo",
    "reviewer",
    "inspect",
    new AbortController().signal,
  );
  const observer = new DatabaseSync(join(home, "history.sqlite"));
  try {
    observer.exec("BEGIN IMMEDIATE");
    let keys = 0;
    const queued = performance.now();
    try {
      for (let i = 0; i < 32; i++)
        channel.event("tool.result", {
          name: "test",
          content: "DO_NOT_SHOW " + i,
        });
      assert.ok(performance.now() - queued < 1000);
      await delay(120);
      keys++;
      const entries = team.board().members[0].events;
      assert.equal(entries.length, 32);
      assert.equal(entries[0].body, "[redacted] 0");
      assert.equal(
        observer
          .prepare(
            "SELECT count(*) n FROM events WHERE type='runtime.activity'",
          )
          .get()?.n,
        0,
      );
    } finally {
      observer.exec("ROLLBACK");
    }
    assert.equal(keys, 1);
    team.send("qa", "stop");
    store.begin(id, "op1", { name: "review" });
    assert.equal(
      observer
        .prepare("SELECT count(*) n FROM events WHERE type='runtime.activity'")
        .get()?.n,
      32,
    );
    store.finish(id, "op1", { ok: true });
    for (let i = 32; i < 100; i++)
      channel.event("tool.result", {
        name: "test",
        content: "DO_NOT_SHOW " + i,
      });
    store.close();
    store = new Store(root, home);
    store.resume(id);
    const records = store.runtimeEvents(id);
    const messages = records.filter((e) => e.type === "runtime.activity");
    assert.deepEqual(
      messages.map((e) => e.data.detail),
      Array.from({ length: 100 }, (_, i) => "[redacted] " + i),
    );
    assert.equal(
      records.find((e) => e.type === "runtime.mail")!.seq,
      messages[31].seq + 1,
    );
    assert.doesNotMatch(store.export(id), /DO_NOT_SHOW/);
  } finally {
    observer.close();
    store.close();
  }
});

test("N11 journal write failure rolls back the batch and blocks the next effect", async (t) => {
  const dir = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-display-fail-")),
  );
  const home = join(dir, "state"),
    root = join(dir, "project");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const store = new Store(root, home);
  const id = store.create("demo").id;
  const team = new Team(store, id);
  const channel = team.start(
    "qa",
    "demo",
    "reviewer",
    "inspect",
    new AbortController().signal,
  );
  const observer = new DatabaseSync(join(home, "history.sqlite"));
  try {
    observer.exec(
      "CREATE TRIGGER refusal BEFORE INSERT ON events WHEN NEW.type='runtime.activity' AND NEW.data LIKE '%reject%' BEGIN SELECT RAISE(ABORT,'disk fault'); END",
    );
    channel.event("tool.result", { name: "test", content: "first" });
    channel.event("tool.result", { name: "test", content: "reject" });
    await delay(80);
    assert.throws(() => store.begin(id, "op1", { name: "write" }), /journal/i);
    assert.throws(
      () => store.append(id, "task.queue", { state: "completed" }),
      /journal/i,
    );
    assert.throws(() => store.close(), /journal/i);
    assert.equal(
      observer
        .prepare("SELECT count(*) n FROM events WHERE type='runtime.activity'")
        .get()?.n,
      0,
    );
    assert.equal(observer.prepare("SELECT count(*) n FROM ops").get()?.n, 0);
  } finally {
    observer.close();
  }
});
