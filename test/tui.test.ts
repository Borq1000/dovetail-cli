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
  type Options,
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
function harness(plain = false, options: Partial<Options> = {}) {
  const io = new MockTTY();
  const term = new Terminal({
    input: io as unknown as NodeJS.ReadStream,
    output: io as unknown as NodeJS.WriteStream,
    status: () => ({ model: "glm", mode: "ask", step: "2" }),
    plain,
    bindings: { "ctrl+g": "alt+enter" },
    ...options,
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
  assert.deepEqual(d.feed("busy\x03\r"), [{ name: "ctrl+c" }]);
  assert.deepEqual(d.feed("\x1b[200~a\x03b\x1b[201~"), [
    { name: "paste", text: "ab" },
  ]);
});

test("A23 editor keeps pasted tabs and survives focus changes in VS Code", async (t) => {
  const { term, io } = harness();
  t.after(() => term.close());
  const result = term.editor("a\t漢");
  io.send("\x1b[O");
  io.send("\x1b[I");
  io.send("\r");
  io.send("\t");
  io.send("\x1b[200~def test():\n\tpass\x1b[201~");
  io.send("\x13");
  assert.equal(await result, "a\t漢\n\tdef test():\n\tpass");
  const b = new BufferLine("a\t漢\n12345");
  b.move("up");
  assert.equal(b.cursor, 2);
  b.move("down");
  assert.equal(b.cursor, b.text.length);
});

test("pasted slash guard resets after clearing the whole buffer", () => {
  const b = new BufferLine();
  b.insert("/run", true);
  assert.equal(b.value(), "//run");
  b.edit("ctrl+u");
  b.insert("/help");
  assert.equal(b.value(), "/help");
});

test("volatile transcript and command history cannot restore forgotten input", async (t) => {
  const { term, io } = harness(false, {
    clean: (s) => s.replaceAll("sensitive", "[hidden]"),
  });
  t.after(() => term.close());
  const seen: string[] = [];
  const run = term.run(async (text) => {
    seen.push(text);
  });
  io.send("sensitive");
  io.send("\r");
  await tick();
  io.output = "";
  io.send("\x1b[A");
  assert.doesNotMatch(io.output, /sensitive/);
  io.send("\r");
  await tick();
  assert.deepEqual(seen, ["sensitive", "[hidden]"]);
  term.write("prior-transcript");
  term.clearHistory();
  io.output = "";
  io.send("\x1b[A");
  io.send("\r");
  io.send("/log");
  io.send("\r");
  await tick();
  assert.doesNotMatch(io.output, /prior-transcript/);
  assert.equal(seen.length, 2);
  term.close();
  await run;
});

test("A20 cancellation cannot reopen another approval prompt", async (t) => {
  const { term, io } = harness();
  t.after(() => term.close());
  let prompt: Promise<string> | undefined;
  const run = term.run(async (_, signal) => {
    await new Promise<void>((r) => signal.addEventListener("abort", () => r()));
    prompt = term.ask("should not appear");
    await prompt;
  });
  io.send("work");
  io.send("\r");
  io.send("\x03");
  await tick();
  assert.ok(prompt);
  await assert.rejects(prompt, { name: "AbortError" });
  assert.doesNotMatch(io.output, /should not appear/);
  term.close();
  await run;
});

test("A21 redirected stdout does not block waiting for a keyboard", async () => {
  const output = new MockTTY();
  output.isTTY = false;
  const { term, io } = harness(false, {
    output: output as unknown as NodeJS.WriteStream,
  });
  await term.run(async () => assert.fail("no command expected"));
  assert.equal(io.listenerCount("data"), 0);
});

test("N06 steering and stopping a sibling cannot answer another worker's question", async (t) => {
  const commands: string[] = [];
  const { term, io } = harness(false, {
    control(command) {
      commands.push(command);
      if (command.includes("unknown")) throw Error("No recipient");
      return true;
    },
  });
  t.after(() => term.close());
  const submitted: string[] = [];
  const run = term.run(async (text) => {
    submitted.push(text);
  });
  io.send("draft");
  const approval = { owner: "alpha", preview: "alpha review preview" };
  const prompt = term.ask("Allow once? [y/N]", false, approval);
  const enter = (value: string) => {
    io.send(value);
    io.send("\r");
  };
  enter("/tell unknown keep this");
  assert.match(io.output, /No recipient/);
  io.send("\x15");
  enter("/tell charlie private note");
  enter("/agent bravo stop");
  enter("/agent  bravo  stop");
  enter("n");
  assert.equal(await prompt, "n");
  assert.deepEqual(commands, [
    "/tell unknown keep this",
    "/tell charlie private note",
    "/agent bravo stop",
    "/agent  bravo  stop",
  ]);
  assert.match(io.output, /alpha review preview/);
  for (const command of ["/agent alpha stop", "/agent  alpha  stop"]) {
    const cancelled = term.ask("Allow once? [y/N]", false, approval);
    enter(command);
    await assert.rejects(cancelled, { name: "AbortError" });
  }
  const pasted = term.ask("Allow once? [y/N]", false, approval);
  io.send("\x1b[200~/tell bravo pasted\x1b[201~");
  io.send("\r");
  io.send("\x15");
  enter("n");
  assert.equal(await pasted, "n");
  assert.equal(commands.length, 6);
  const dismissed = term.ask("Allow once? [y/N]", false, approval);
  io.send("y");
  io.send("\x1b");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await dismissed, "n");
  io.send("\r");
  await tick();
  assert.deepEqual(submitted, ["draft"]);
  term.close();
  await run;
});

test("slash menu identifies actual recipient and explains a policy restriction", () => {
  const label = menu(
    "build",
    "https://example.test",
    "en",
    () => "/trust on",
  )[0].label;
  assert.match(label, /→ https:\/\/example.test/);
  assert.match(label, /× \/trust on/);
  assert.match(label, /Implement and verify/);
});
