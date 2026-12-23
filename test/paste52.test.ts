import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as wait } from "node:timers/promises";
import { Terminal, type Options } from "../src/tui/index.js";
import { BufferLine, Decoder } from "../src/tui/input.js";

const start = "\x1b[200~";
const end = "\x1b[201~";
const body = "/exit\n" + "const x=1;\n".repeat(24000) + "конец";
const up = "\x1b[A",
  down = "\x1b[B",
  left = "\x1b[D";

function harness(
  t: TestContext,
  options: Partial<Options> = {},
  dispatch?: (signal: AbortSignal) => Promise<void>,
) {
  const io = Object.assign(new EventEmitter(), {
    isTTY: true,
    rows: 16,
    columns: 80,
    output: "",
    setEncoding() {},
    setRawMode() {},
    pause() {},
    write(s: string) {
      this.output += s;
      return true;
    },
  });
  const saved = { color: process.env.NO_COLOR, term: process.env.TERM };
  delete process.env.NO_COLOR;
  process.env.TERM = "xterm-256color";
  t.after(() => {
    if (saved.color === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved.color;
    if (saved.term === undefined) delete process.env.TERM;
    else process.env.TERM = saved.term;
  });
  const ui = new Terminal({
    input: io as unknown as NodeJS.ReadStream,
    output: io as unknown as NodeJS.WriteStream,
    status: () => ({ model: "demo", mode: "ask", step: "idle" }),
    lang: "en",
    ...options,
  });
  const seen: string[] = [];
  const run = ui.run(async (text, signal) => {
    seen.push(text);
    await dispatch?.(signal);
  });
  t.after(async () => {
    ui.close();
    await run;
  });
  const send = (...chunks: string[]) => {
    for (const chunk of chunks) io.emit("data", chunk);
  };
  return { io, ui, send, seen };
}

test("F279 partial paste markers survive Escape timeout, including after a split ESC", () => {
  for (let n = 1; n < start.length; n++) {
    const d = new Decoder();
    assert.deepEqual(d.feed(start.slice(0, n)), []);
    d.flush();
    assert.deepEqual(
      d.feed(start.slice(n) + "/exit\r\n" + end.slice(0, n)),
      [],
    );
    assert.deepEqual(d.flush(), []);
    assert.deepEqual(d.feed(end.slice(n)), [
      { name: "paste", text: "/exit\n" },
    ]);
  }
});

test("F279 count UTF-8 bytes before sanitizing, discard overflow through a split closer", () => {
  const d = new Decoder();
  const half = "ы".repeat(262144);
  assert.deepEqual(d.feed(start + half), []);
  assert.deepEqual(d.feed(half + end), [{ name: "paste", text: half + half }]);
  assert.deepEqual(d.feed(start + half + half + "\0"), [
    { name: "paste-overflow" },
  ]);
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(d.feed(half + "/exit\r\n"), []);
    assert.ok(
      JSON.stringify(d).length < 1024,
      "decoder retained rejected data",
    );
  }
  assert.deepEqual(d.feed(end.slice(0, 3)), []);
  assert.deepEqual(d.feed(end.slice(3)), []);
  assert.deepEqual(d.feed("safe"), [{ name: "text", text: "safe" }]);
  const exact = "💡".repeat(262144);
  assert.deepEqual(d.feed(start + exact.slice(0, 3)), []);
  const result = d.feed(exact.slice(3) + end);
  assert.equal(result.length, 1);
  assert.equal(result[0].name, "paste");
  assert.ok(result[0].text === exact);
  // The rejected closer and a new opener can share the same OS read.
  assert.deepEqual(
    d.feed(start + "x".repeat(1048577) + end + start.slice(0, 4)),
    [{ name: "paste-overflow" }],
  );
  assert.deepEqual(d.feed(start.slice(4) + "/exit\r" + end), [
    { name: "paste", text: "/exit\n" },
  ]);
});

test("F279 split opener with embedded control bytes does not interrupt or leak commands", () => {
  const d = new Decoder();
  assert.deepEqual(d.feed(start.slice(0, 3)), []);
  assert.deepEqual(d.feed(start.slice(3) + "foo\x03\r/exit"), []);
  assert.deepEqual(d.feed(end), [{ name: "paste", text: "foo\n/exit" }]);
});

test("F279 plain terminal summarizes a single multiline read without enabling VT or reinterpreting a slash", async (t) => {
  const { send, seen, io } = harness(t, { plain: true });
  send(body);
  assert.deepEqual(seen, []);
  assert.match(io.output, /264016 B/);
  send("\r");
  await tick();
  assert.ok(seen[0] === "/" + body);
  assert.doesNotMatch(io.output, /const x=1;|\x1b/);
});

test("F279 cancel unclosed paste without losing a draft or leaving the CLI", async (t) => {
  const { send, seen, io } = harness(t);
  send(start + "partial", "\x03", "draft", start + "oops", "\x03", "\r");
  await tick();
  assert.deepEqual(seen, ["draft"]);
  send("keep", start + "x".repeat(1048577), "/exit\r", end, "\r");
  await wait(35);
  assert.match(io.output, /MiB/);
  assert.deepEqual(seen, ["draft", "keep"]);
});

test("F279 cancellation during active work preserves the turn and pasted controls reach steering literally", async (t) => {
  const messages: string[] = [];
  let active!: AbortSignal;
  const { send, seen } = harness(
    t,
    {
      steer: (text) => {
        messages.push(text);
      },
    },
    (signal) =>
      new Promise((resolve) => {
        active = signal;
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  );
  send("work", "\r", start + "/pause", "\x03");
  assert.equal(active.aborted, false);
  send(start + "/stop" + end, "\r", up, "\r");
  assert.equal(active.aborted, false);
  assert.deepEqual(seen, ["work"]);
  assert.deepEqual(messages, ["/stop", "/stop"]);
  send("/stop", "\r");
  assert.equal(active.aborted, true);
});

test("F279 a new recipient or secret prompt cannot inherit a split paste", async (t) => {
  let target = "main";
  const { send, seen, ui, io } = harness(t, { target: () => target });
  send(start.slice(0, 4));
  target = "qa";
  ui.refresh();
  send(start.slice(4) + "OTHER_RECIPIENT" + end, "\r");
  assert.deepEqual(seen, []);
  send(start + "LOST_PREFIX");
  const prompt = ui.ask("password", true);
  send("LOST_TAIL" + end, "private", "\r");
  assert.equal(await prompt, "private");
  send(start + "FORGOTTEN");
  ui.clearHistory();
  send(end, up, "\r");
  assert.deepEqual(seen, []);
  assert.doesNotMatch(io.output, /OTHER_RECIPIENT|LOST_|FORGOTTEN|private/);
});

test("F279 compact review follows the effective binding and refreshes the byte estimate after edits", async (t) => {
  const { send, seen, io } = harness(t, {
    bindings: { "ctrl+o": "ctrl+l", "ctrl+k": "ctrl+o" },
  });
  const text = "/exit\n" + "漢\n".repeat(7) + "last";
  send(start + text + end);
  assert.match(io.output, /38 B.*Ctrl\+K/i);
  send("\x0b", up, "е\u0301", "\x0b");
  assert.match(io.output, /42 B/);
  send("\r");
  assert.deepEqual(seen, ["/" + text.replace("漢\nlast", "漢е\u0301\nlast")]);
});

test("F279 one compact 264016-byte draft, exact submit, bounded transcript and literal history", async (t) => {
  const { send, seen, io } = harness(t);
  assert.equal(Buffer.byteLength(body), 264016);
  send(start.slice(0, 3), start.slice(3));
  for (let i = 0; i < body.length; i += 1021) send(body.slice(i, i + 1021));
  send(end.slice(0, 2), end.slice(2));
  assert.deepEqual(seen, []);
  assert.match(io.output, /264016 B.*24002/);
  assert.ok(io.output.length < 2048);
  send("\r");
  await tick();
  assert.equal(seen.length, 1);
  assert.ok(seen[0] === "/" + body);
  await wait(35);
  send(up);
  assert.ok((io.output.match(/264016 B/g)?.length ?? 0) >= 2);
  assert.ok(io.output.length < 4096);
  send("\x01", "\x1b[3~", "\r");
  assert.ok(
    seen[1] === body.slice(1),
    "recall should contain the original slash count",
  );
});

test("F279 editing a pasted argument cannot promote the payload to a new command", () => {
  const b = new BufferLine("/ask ");
  b.insert("/exit", true);
  assert.equal(b.value(), "/ask /exit");
  b.edit("ctrl+a");
  for (let n = 0; n < 5; n++) b.edit("delete");
  assert.equal(b.value(), "//exit");
});

test("F278 switching recipients while recalling preserves draft, position, grapheme cursor and guard", async (t) => {
  let target = "main";
  const { send, seen, ui } = harness(t, { target: () => target });
  send("old", "\r");
  await tick();
  send(start + "/exit\nёж👩‍💻漢" + end, left, up);
  target = "qa";
  ui.refresh();
  send("qa", "\r");
  await tick();
  send("qa draft", up);
  target = "main";
  ui.refresh();
  send(down, "\x7f", "е\u0301", "\r");
  await tick();
  target = "qa";
  ui.refresh();
  send(down, "\r");
  assert.deepEqual(seen, ["old", "qa", "//exit\nёже\u0301漢", "qa draft"]);
});

test("F278 vertical motion through short lines retains a preferred cell column and grapheme edits remain atomic", () => {
  const b = new BufferLine("漢е\u0301👩‍💻x\nь\nabcde");
  b.move("up");
  b.move("up");
  assert.equal(b.cursor, "漢е\u0301👩‍💻".length);
  b.move("down");
  b.move("down");
  assert.equal(b.cursor, b.text.length);
  b.replace("👩💻");
  b.edit("left");
  b.insert("\u200d");
  b.edit("backspace");
  assert.equal(b.text, "");
  b.replace("abc漢");
  b.edit("left");
  assert.deepEqual(b.view(4), { text: "bc漢", cursor: 2 });
});

test("F278 conflicting aliases and unknown actions are diagnosed, valid remaps work", async (t) => {
  const { send, io, seen } = harness(t, {
    bindings: {
      "ctrl+i": "left",
      tab: "right",
      "ctrl+z": "missing",
      "ctrl+g": "alt+enter",
    },
  });
  assert.match(io.output, /conflict.*tab/i);
  assert.match(io.output, /unknown.*ctrl\+z/i);
  send("hello", "\x07", "漢", "\r");
  assert.deepEqual(seen, ["hello\n漢"]);
});
