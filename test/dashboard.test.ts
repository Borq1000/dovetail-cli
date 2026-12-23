import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { Terminal } from "../src/tui/index.js";
import { Decoder } from "../src/tui/input.js";
import { Dashboard, type Board } from "../src/tui/dashboard.js";
import width from "string-width";

const member = (id: string) => ({
  id,
  profile: "local",
  role: "QA",
  task: "проверка 漢💡",
  elapsedMs: 2500,
  state: "running",
  requests: 2,
  pending: 1,
  model: "fake",
  active: true,
  events: Array.from({ length: 25 }, (_, seq) => ({
    seq,
    label: "event-" + seq,
    body: "detail-" + seq,
    kind: "tool",
  })),
});
const board = (): Board => ({
  members: [member("main"), member("qa")],
  target: "main",
});

test("dashboard keyboard and safe scroll anchor across new events and resize", () => {
  const keys = new Decoder().feed("\x1b[17~\x1b[5~\x1b[6~");
  assert.deepEqual(
    keys.map((k) => k.name),
    ["f6", "pageup", "pagedown"],
  );
  const state = board(),
    ui = new Dashboard();
  ui.key("down", state);
  ui.key("tab", state);
  ui.key("up", state);
  ui.key("enter", state);
  for (const columns of [60, 70, 71, 80, 120, 160]) {
    state.members[1].events.push({
      seq: 100 + columns,
      label: "new",
      body: "\x1b[2Jnew",
      kind: "tool",
    });
    const lines = ui.rows(state, columns, 24, "en");
    assert(lines.length <= 24);
    assert(
      lines.every((row) => width(row) <= columns && !row.includes("\x1b")),
    );
    assert.match(lines.join(" "), /detail-23/);
  }
  ui.key("end", state);
  ui.key("enter", state);
  assert.match(ui.rows(state, 80, 18, "en").join(" "), /new/);
});
class IO extends EventEmitter {
  isTTY = true;
  isRaw = false;
  rows = 30;
  columns = 120;
  writes: string[] = [];
  setRawMode(v: boolean) {
    this.isRaw = v;
  }
  setEncoding() {}
  pause() {}
  write(t: string) {
    this.writes.push(t);
    return true;
  }
  send(text: string) {
    this.emit("data", text);
  }
}
test("F6 agent addressing, per-recipient drafts, approval takes precedence, log output is batched", async (t) => {
  const color = process.env.NO_COLOR,
    term = process.env.TERM;
  delete process.env.NO_COLOR;
  process.env.TERM = "xterm-256color";
  t.after(() => {
    if (color === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = color;
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  const state = board(),
    io = new IO(),
    messages: string[] = [];
  const ui = new Terminal({
    input: io as any,
    output: io as any,
    status: () => ({ model: "demo", mode: "build", step: "wait" }),
    dashboard: () => state,
    target: () => state.target,
    choose: (id: string) => {
      state.target = id;
    },
    steer: (text: string) => {
      messages.push(state.target + " " + text);
    },
  });
  const run = ui.run(
    async (_, signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve()),
      ),
  );
  t.after(() => ui.close());
  io.send("work");
  io.send("\r");
  io.send("lead draft");
  io.send("\x1b[17~");
  io.send("\x1b[B");
  io.send("\r");
  assert.equal(state.target, "qa");
  io.send("worker draft");
  const answer = ui.ask("approve [y/N]");
  io.send("\x1b[17~");
  io.send("n");
  io.send("\r");
  assert.equal(await answer, "n");
  io.send("\r");
  assert.deepEqual(messages, ["qa worker draft"]);
  io.send("\x1b[17~");
  io.send("\x1b[17~");
  io.send("\x1b[H");
  io.send("\r");
  io.send("\r");
  assert.deepEqual(messages, ["qa worker draft", "main lead draft"]);
  io.send("\x1b[17~");
  await wait(40);
  io.writes.length = 0;
  for (let i = 0; i < 100; i++) ui.refresh();
  assert.equal(io.writes.length, 0);
  for (let i = 0; i < 100; i++) ui.write("event-" + i + "!");
  await wait(55);
  assert(io.writes.length <= 6, String(io.writes.length));
  const log = io.writes.join("");
  for (let i = 0; i < 100; i++) assert(log.includes("event-" + i + "!"));
  assert(!log.includes("\x1b[2J"));
  ui.close();
  await run;
});

test("F029 a failed selection leaves navigation active and close is a valid agent ID", async (t) => {
  const term = process.env.TERM,
    color = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  process.env.TERM = "xterm";
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
    if (color === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = color;
  });
  const state = board(),
    io = new IO();
  state.members.push(member("close"));
  const messages: string[] = [];
  const ui = new Terminal({
    input: io as any,
    output: io as any,
    status: () => ({ model: "local", mode: "build", step: "wait" }),
    dashboard: () => state,
    target: () => state.target,
    choose: (id) => {
      if (id === "qa") throw Error("Agent unavailable");
      state.target = id;
    },
    steer: (text) => {
      messages.push(state.target + " " + text);
    },
  });
  const run = ui.run(
    async (_, signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve()),
      ),
  );
  t.after(() => ui.close());
  io.send("start");
  io.send("\r");
  io.send("draft");
  io.send("\x1b[17~");
  io.send("\x1b[F");
  io.send("\r");
  assert.equal(state.target, "main");
  io.send("\x1b[A");
  io.send("\r");
  assert.equal(state.target, "close");
  io.send("private");
  io.send("\r");
  assert.deepEqual(messages, ["close private"]);
  ui.close();
  await run;
});

test("custom status fields keep warnings and mark estimates", async () => {
  const { statusFields, statusLine } = await import("../src/tui/menu.js");
  assert.deepEqual(statusFields(["usage", "model"]), ["usage", "model"]);
  assert.throws(() => statusFields(["usage", "usage"]));
  assert.throws(() => statusFields(["bad"]));
  assert.equal(
    statusLine(
      {
        model: "demo",
        mode: "build",
        step: "wait",
        warning: "READ ONLY",
        usage: "99",
      },
      70,
      statusFields(["usage", "model"]),
    ),
    "READ ONLY · 99 · demo",
  );
  const { usageLabel, contextLabel } = await import("../src/tui/dashboard.js");
  assert.equal(
    usageLabel({ input: 10, output: 5, costMicros: 15, currency: "USD" }),
    "10↑ 5↓ · ≈0.000015 USD",
  );
  assert.match(
    contextLabel({ size: 450, window: 1000, threshold: 800 }),
    /350 B → compact/,
  );
});
test("drain resumes output without losing event order, tty control tokens cannot be injected", async (t) => {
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
  let blocked = false;
  io.write = (value) => {
    io.writes.push(value);
    return !blocked;
  };
  const ui = new Terminal({
    input: io as any,
    output: io as any,
    status: () => ({ model: "example", mode: "ask", step: "idle" }),
    theme: () => "dark",
  });
  const run = ui.run(async () => false);
  t.after(() => ui.close());
  blocked = true;
  ui.write("## section\x1b[2J");
  await wait(55);
  ui.write("next row");
  await wait(55);
  assert(!io.writes.join("").includes("next row"));
  blocked = false;
  io.emit("drain");
  assert.match(io.writes.join(""), /section[\s\S]*next row/);
  assert(!io.writes.join("").includes("\x1b[2J"));
  ui.close();
  await run;
});
