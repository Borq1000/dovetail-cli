import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import {
  Terminal,
  commands,
  help,
  reference,
  suggest,
} from "../src/tui/index.js";
import { menu, statusLine } from "../src/tui/menu.js";
import { BufferLine, Decoder, sanitize, fit } from "../src/tui/input.js";

test("registry covers the spec, menu, help, reference and completion", () => {
  const spec = readFileSync("mds/task.md", "utf8")
    .split("### Реестр команд")[1]
    .split("У каждой команды")[0];
  const names = new Set(commands.map((c) => c.name));
  assert.equal(names.size, commands.length);
  for (const [, name] of spec.matchAll(/`\/(\w+)/g))
    assert.ok(names.has(name), name);
  for (const c of commands) {
    const first = menu(c.name, "test")[0];
    assert.equal(first.value, "/" + c.name);
    assert.ok(help(c.name, "test").includes(first.label));
    assert.ok(reference().includes(first.value));
    if (c.network) assert.match(first.label, /→ test/);
  }
  assert.match(
    menu("test", "demo", "en", () => "disabled")[0].label,
    /disabled/,
  );
  assert.equal(suggest("/buld")[0], "/build");
});
test("A23 graphemes, cell widths, narrow status and control stripping", () => {
  const b = new BufferLine("ёж漢👩‍💻е\u0301");
  b.edit("left");
  b.edit("backspace");
  assert.equal(b.text, "ёж漢е\u0301");
  assert.deepEqual(b.view(4), { text: "ж漢е\u0301", cursor: 3 });
  assert.equal(fit("Ж漢💡", 4), "Ж漢");
  assert.equal(
    statusLine(
      { model: "glm", mode: "ask", step: "2", warning: "!!", usage: "cost" },
      40,
    ),
    "glm · ask · 2 · !!",
  );
  assert.equal(sanitize("a\x1b[2Jb\x1b]0;title\x07\u202e\x00"), "ab");
});
test("A23 split paste keeps commands inert, including literal double slash", () => {
  const input = "\x1b[200~  /exit\r\n/stop\x1b[201~";
  for (let i = 0; i < input.length; i++) {
    const d = new Decoder();
    const keys = [...d.feed(input.slice(0, i)), ...d.feed(input.slice(i))];
    assert.deepEqual(keys, [{ name: "paste", text: "  /exit\n/stop" }]);
    const b = new BufferLine();
    b.insert(keys[0].text!, true);
    assert.equal(b.value(), "//exit\n/stop");
  }
  assert.equal(new Decoder().feed("/run x\r/exit\r")[0].name, "paste");
});

class MockTTY extends EventEmitter {
  isTTY = true;
  isRaw = false;
  columns = 80;
  rows = 18;
  output = "";
  setRawMode(v: boolean) {
    this.isRaw = v;
  }
  setEncoding() {}
  pause() {}
  write(text: string) {
    this.output += text;
  }
  send(text: string) {
    this.emit("data", text);
  }
}
function harness(plain = false) {
  const io = new MockTTY();
  const term = new Terminal({
    input: io as unknown as NodeJS.ReadStream,
    output: io as unknown as NodeJS.WriteStream,
    status: () => ({ model: "glm", mode: "ask", step: "2" }),
    plain,
    bindings: { "ctrl+g": "alt+enter" },
  });
  return { term, io };
}
test("A20 busy cancellation and next input, menu, multiline, hidden input, restoration", async (t) => {
  const { term, io } = harness();
  t.after(() => term.close());
  const seen: string[] = [];
  const run = term.run(async (text, signal) => {
    seen.push(text);
    if (text === "busy")
      await new Promise<void>((r) =>
        signal.addEventListener("abort", () => r()),
      );
    if (text === "/exit") return false;
  });
  try {
    io.send("busy");
    io.send("\r");
    io.send("\x03");
    await tick();
    io.send("а");
    io.send("\x07");
    io.send("б");
    io.send("\r");
    await tick();
    const key = term.ask("password", true);
    io.send("top-secret");
    io.send("\r");
    assert.equal(await key, "top-secret");
    assert.ok(!io.output.includes("top-secret"));
    if (process.env.NO_COLOR === undefined && process.env.TERM !== "dumb") {
      io.send("/doc");
      io.send("\t");
      io.send("\r");
      await tick();
      assert.equal(seen.pop(), "/doctor ");
    }
    assert.deepEqual(seen, ["busy", "а\nб"]);
    io.send("/exit");
    io.send("\r");
    await run;
    assert.equal(io.isRaw, false);
  } finally {
    term.close();
  }
});
test("plain output avoids screen escapes", async () => {
  const { term, io } = harness(true);
  const run = term.run(async () => false);
  term.write("external\x1b[32m");
  io.send("/exit");
  io.send("\r");
  await run;
  assert.ok(!io.output.includes("\x1b"));
});

test("multiline editing preserves cursor columns and cancellation interrupts partial escape", async (t) => {
  const { term, io } = harness();
  t.after(() => term.close());
  const result = term.editor("a漢c\nabc");
  io.send("\x1b[A");
  io.send("!");
  io.send("\x13");
  assert.equal(await result, "a漢!c\nabc");
  const d = new Decoder();
  d.feed("\x1b[200~fragment");
  assert.deepEqual(d.feed("\x03"), [{ name: "ctrl+c" }]);
});
