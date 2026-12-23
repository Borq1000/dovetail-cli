import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
test("archive excludes from resume --last, explicit ID and message content search retain access", () => {
  const db = new Store(".", ":memory:");
  try {
    const a = db.create("demo").id;
    db.append(a, "message.user", { content: "previous" });
    const b = db.create("demo").id;
    db.append(b, "message.user", { content: "Найди меня" });
    assert.equal(db.resume().id, b);
    db.archive(b, true);
    assert.equal(db.resume().id, a);
    assert.equal(db.search("найди")[0].id, b);
    db.archive(db.resume(b).id, false);
    assert.equal(db.resume().id, b);
  } finally {
    db.close();
  }
});
test("rewind branches the visible dialogue at a completed message, preserves spend, never replays effects", () => {
  const db = new Store(".", ":memory:");
  try {
    const id = db.create("demo").id;
    db.append(id, "message.user", { content: "private" });
    db.transfer(id, "demo", "allowed");
    const event = db.append(id, "message.user", { content: "before" });
    db.append(id, "message.assistant", { content: "after" });
    db.append(id, "budget", { currency: "USD", maxCost: 1 });
    const key = db.reserve(
      id,
      "demo",
      { input: 1, output: 2 },
      { currency: "USD", input: 1, output: 1 },
    );
    db.settle(key, { input: 1, output: 2 });
    assert.throws(() => db.rewind(id, 1));
    const fresh = db.rewind(id, event.seq);
    assert.equal(fresh.parent, id);
    assert.equal(db.usage(fresh.id).byCurrency.USD.spentMicros, 3);
    assert.match(db.context(fresh.id), /before/);
    assert.doesNotMatch(db.context(fresh.id), /private|after/);
    assert.match(db.context(id), /after/);
    assert.equal(db.unknown(fresh.id).length, 0);
  } finally {
    db.close();
  }
});
