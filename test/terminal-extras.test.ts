import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { Terminal } from "../src/tui/index.js";
import { Painter } from "../src/tui/painter.js";

test("safe markdown and lexical highlighting continue over separate writes; no external OSC or control text", () => {
  const painter = new Painter();
  const sample = [
    "# Example",
    "**Heading** and `safe`",
    "```typescript",
    'const path = "Привет"; // note',
    "```",
    "+ addition",
    "- removal",
  ];
  const frames = sample.map((row) => painter.render(row, "dark"));
  assert.deepEqual(frames.map(stripVTControlCharacters), sample);
  assert.match(frames[3], /\x1b\[\d+mconst/);
  assert.match(frames[3], /\x1b\[\d+m"Привет"/);
  assert.match(frames[5], /\x1b\[32m/);
  assert.match(frames[6], /\x1b\[31m/);
  assert.equal(
    painter.render("\x1b]0;title\x07\x1b[2Jabc\u202e", "light"),
    "abc",
  );
  assert.equal(painter.render(sample[1], "plain"), sample[1]);
});
class IO extends EventEmitter {
  isTTY = true;
  isRaw = false;
  columns = 100;
  rows = 26;
  text = "";
  setRawMode(v: boolean) {
    this.isRaw = v;
  }
  setEncoding() {}
  pause() {}
  write(t: string) {
    this.text += t;
    return true;
  }
  send(text: string) {
    this.emit("data", text);
  }
}
test("palette restores draft on escape, fills approved command without sending, then restores draft; notifications are grouped", async (t) => {
  const old = process.env.TERM,
    color = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  process.env.TERM = "xterm";
  t.after(() => {
    if (old === undefined) delete process.env.TERM;
    else process.env.TERM = old;
    if (color === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = color;
  });
  const io = new IO();
  const submitted: string[] = [];
  const ui = new Terminal({
    input: io as any,
    output: io as any,
    lang: "en",
    status: () => ({ model: "demo", mode: "build", step: "wait" }),
  });
  const run = ui.run(async (text) => {
    submitted.push(text);
  });
  t.after(() => ui.close());
  io.send("draft💡");
  io.send("\x10");
  io.send("doc");
  assert.match(io.text, /doctor/);
  io.send("\x1b");
  await wait(105);
  io.send("\x10");
  io.send("help");
  io.send("\r");
  assert.equal(submitted.length, 0);
  io.send("\r");
  await wait(5);
  io.send("\r");
  await wait(30);
  assert.deepEqual(
    submitted.map((x) => x.trim()),
    ["/help", "draft💡"],
  );
  io.text = "";
  for (let i = 0; i < 30; i++) ui.notify("A" + i, "completed");
  ui.notify("QA", "blocked");
  ui.notify("QA", "blocked");
  await wait(250);
  assert.match(io.text, /30/);
  assert.match(io.text, /QA/);
  assert.doesNotMatch(io.text, /A18/);
  assert.equal((io.text.match(/QA/g) ?? []).length, 1);
  ui.close();
  await run;
});

test("clipboard import reads only with current consent, rejects non-PNG and oversized frames", async () => {
  const { clipboardImage } = await import("../src/tui/clipboard.js");
  let count = 0,
    current = true;
  const check = () => {
    if (!current) throw Error("revoked");
  };
  const raw =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const load = async () => {
    count++;
    return raw;
  };
  const signal = new AbortController().signal;
  await assert.rejects(
    clipboardImage(signal, async () => false, check, load),
    /denied/,
  );
  await assert.rejects(
    clipboardImage(
      signal,
      async () => {
        current = false;
        return true;
      },
      check,
      load,
    ),
    /revoked/,
  );
  assert.equal(count, 0);
  current = true;
  await assert.rejects(
    clipboardImage(
      signal,
      async () => true,
      check,
      async () => "not an image",
    ),
    /PNG/,
  );
  const tooLarge = Buffer.from(raw, "base64");
  tooLarge.writeUInt32BE(4097, 16);
  await assert.rejects(
    clipboardImage(
      signal,
      async () => true,
      check,
      async () => tooLarge.toString("base64"),
    ),
    /limit/,
  );
  assert.deepEqual(
    await clipboardImage(signal, async () => true, check, load),
    { mimeType: "image/png", data: raw },
  );
  await assert.rejects(
    clipboardImage(
      signal,
      async () => true,
      check,
      async () => {
        current = false;
        return raw;
      },
    ),
    /revoked/,
  );
});

test("live board matches SQLite activity, keeps parents and hides provider-only fields on recovery", async (t) => {
  const { Store } = await import("../src/store/index.js");
  const { Team } = await import("../src/runtime/team.js");
  const { Dashboard } = await import("../src/tui/dashboard.js");
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const id = db.create("demo").id;
  const team = new Team(db, id, undefined, (t) =>
    t.replaceAll("PRIVATE", "[removed]"),
  );
  const signal = new AbortController().signal;
  const first = team.start("alice", "left", "analyst", "Read code", signal);
  const second = team.start(
    "bob",
    "right",
    "qa",
    "Check code",
    signal,
    "alice",
  );
  const completed: string[] = [];
  team.onFinish = (k, s) => completed.push(k + " " + s);
  second.event("ui.model", {
    model: "local-qa",
    window: 10000,
    threshold: 8000,
  });
  second.event("request.reserved", { size: 1200 });
  second.event("ui.usage", {
    input: 100,
    output: 12,
    cost: 1200,
    currency: "USD",
  });
  second.event("tool.started", { name: "shell", native: ["HIDDEN"] });
  second.event("ui.command", { content: "run PRIVATE" });
  second.event("ui.diff", { content: "+ line" });
  const view = team.board();
  assert.equal(view.members[1].parent, "alice");
  assert.equal(view.members[1].tool, "shell");
  assert.deepEqual(
    view.members.map((m) => m.active),
    [true, true],
  );
  const board = new Dashboard();
  board.key("down", view);
  const rows = board.rows(view, 160, 20, "en").join("\n");
  for (const text of [
    "Check code",
    "right",
    "local-qa",
    "100↑ 12↓",
    "0.001200 USD",
    "6800 B",
    "shell",
    "run [removed]",
  ])
    assert.ok(rows.includes(text), text + " missing: " + rows);
  assert.doesNotMatch(JSON.stringify(db.runtimeEvents(id)), /PRIVATE|HIDDEN/);
  second.event("tool.result", {
    name: "shell",
    ok: false,
    content: "test failed",
  });
  second.finish("blocked", "Check failed");
  assert.deepEqual(completed, ["bob blocked"]);
  assert.equal(team.active.get("alice"), first);
  const replay = new Team(db, id).board();
  const recovered = replay.members.find((m) => m.id === "bob")!;
  assert.equal(recovered.state, "blocked");
  assert.equal(recovered.summary, "Check failed");
  assert.equal(recovered.input, 100);
  assert.equal(recovered.tool, undefined);
  assert.equal(recovered.events.find((e) => e.kind === "diff")?.body, "+ line");
  assert.equal(
    replay.members.find((m) => m.id === "alice")?.state,
    "interrupted",
  );
});
