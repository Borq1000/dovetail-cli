import test, { type TestContext } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  linkSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";

function paths(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-display-")));
  const home = join(dir, "state"),
    root = join(dir, "project");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return { home, root };
}

test("N11 natural event loop exit drains a burst and a partial final batch", (t) => {
  const { root, home } = paths(t);
  const entry = new URL("../src/store/index.js", import.meta.url);
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { Store } from ${JSON.stringify(entry.href)};
    const store = new Store(process.argv[1], process.argv[2]);
    const id = store.create("demo").id;
    for (let i=0; i<129; i++) store.appendActivity(id, "attempt", { i });
  `,
      root,
      home,
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const store = new Store(root, home);
  try {
    const session = store.resume();
    assert.equal(session.readOnly, false);
    assert.deepEqual(
      store.events(session.id).map((e) => e.data.i),
      Array.from({ length: 129 }, (_, i) => i),
    );
  } finally {
    store.close();
  }
});

test("N11 display snapshots include accepted rows and their timestamps", (t) => {
  const { root, home } = paths(t);
  const store = new Store(root, home);
  try {
    const { id } = store.create("demo");
    const observer = new DatabaseSync(join(home, "history.sqlite"));
    try {
      observer.exec("UPDATE sessions SET updated=0");
    } finally {
      observer.close();
    }
    store.appendActivity(id, "attempt", { detail: "queued" });
    const result = JSON.parse(store.export(id));
    assert.equal(result.session.updated, Date.parse(result.events[0].time));
    store.appendActivity(id, "attempt", { detail: "second" });
    assert.equal(
      (store.previewForget(id) as Record<string, unknown>).events,
      2,
    );
  } finally {
    store.close();
  }
});

test("N11 a failed display batch blocks dispatch and never advertises a completed member", (t) => {
  const { root, home } = paths(t);
  const store = new Store(root, home);
  const { id } = store.create("demo");
  const team = new Team(store, id);
  const channel = team.start(
    "qa",
    "demo",
    "reviewer",
    "inspect",
    new AbortController().signal,
  );
  const key = store.reserve(id, "demo", { input: 1, output: 1 });
  const observer = new DatabaseSync(join(home, "history.sqlite"));
  try {
    observer.exec(
      "CREATE TRIGGER refusal BEFORE INSERT ON events WHEN NEW.type='runtime.activity' BEGIN SELECT RAISE(ABORT,'disk fault'); END",
    );
    for (let i = 0; i < 64; i++)
      channel.event("tool.result", { content: String(i) });
    assert.throws(() => store.assertDispatch(id, key), /journal/i);
    assert.throws(() => store.assertResolved(), /journal/i);
    assert.throws(
      () => store.markChargeUnknown(id, key, { reason: "failure" }),
      /journal/i,
    );
    assert.throws(() => store.remember("unconfirmed"), /journal/i);
    assert.throws(() => channel.finish("completed", "done"), /journal/i);
    const member = team.board().members[0];
    assert.equal(member.state, "interrupted");
    assert.equal(member.active, false);
    assert.equal(member.summary, undefined);
    assert.equal(observer.prepare("SELECT count(*) n FROM events").get()?.n, 1);
    assert.equal(
      observer.prepare("SELECT finished FROM ledger").get()?.finished,
      null,
    );
  } finally {
    observer.close();
    assert.throws(() => store.close(), /journal/i);
  }
});

test("N11 stale ownership rolls the entire mixed session batch back", (t) => {
  const { root, home } = paths(t);
  const store = new Store(root, home);
  const first = store.create("demo").id,
    second = store.create("demo").id;
  const observer = new DatabaseSync(join(home, "history.sqlite"));
  try {
    store.appendActivity(first, "attempt", {});
    store.appendActivity(second, "attempt", {});
    observer
      .prepare("UPDATE sessions SET owner='new-writer' WHERE id=?")
      .run(second);
    for (let i = 2; i < 64; i++) store.appendActivity(first, "attempt", {});
    assert.throws(() => store.release(first), /journal/i);
    assert.throws(() => store.close(), /journal/i);
    assert.equal(observer.prepare("SELECT count(*) n FROM events").get()?.n, 0);
    assert.equal(
      observer.prepare("SELECT owner FROM sessions WHERE id=?").get(second)
        ?.owner,
      "new-writer",
    );
  } finally {
    observer.close();
  }
});

test("N11 a worker rechecks project identity after waiting for the writer lock", async (t) => {
  const { root, home } = paths(t);
  const store = new Store(root, home);
  const id = store.create("demo").id;
  for (let i = 0; i < 64; i++) store.appendActivity(id, "attempt", {});
  assert.equal(store.events(id).length, 64);
  const observer = new DatabaseSync(join(home, "history.sqlite"));
  try {
    observer.exec("BEGIN IMMEDIATE");
    try {
      for (let i = 0; i < 64; i++) store.appendActivity(id, "attempt", {});
      await delay(100);
      renameSync(root, root + "-old");
      mkdirSync(root);
    } finally {
      observer.exec("ROLLBACK");
    }
    assert.throws(() => store.close(), /journal/i);
    assert.equal(
      observer.prepare("SELECT count(*) n FROM events").get()?.n,
      64,
    );
  } finally {
    observer.close();
  }
});

for (const warm of [false, true])
  test(
    "N11 rejects a new hard link to history on " +
      (warm ? "a running worker" : "an immediate write"),
    (t) => {
      const { root, home } = paths(t);
      const store = new Store(root, home);
      const id = store.create("demo").id;
      const path = join(home, "history.sqlite");
      const link = join(home, "other.sqlite");
      if (warm) {
        for (let i = 0; i < 64; i++) store.appendActivity(id, "attempt", {});
        assert.equal(store.events(id).length, 64);
      }
      store.appendActivity(id, "attempt", { detail: "unsafe" });
      linkSync(path, link);
      try {
        assert.throws(() => store.begin(id, "op", {}), /journal|unsafe/i);
      } finally {
        unlinkSync(link);
        assert.throws(() => store.close(), /journal/i);
      }
      const fresh = new Store(root, home);
      try {
        assert.equal(fresh.events(id).length, warm ? 64 : 0);
        assert.equal(fresh.outstanding().length, 0);
      } finally {
        fresh.close();
      }
    },
  );

test("N11 display traffic never waits for the writer lock on the keystroke path, while decisions and effects follow all observations", async (t) => {
  const { home, root } = paths(t);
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
  const { home, root } = paths(t);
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
