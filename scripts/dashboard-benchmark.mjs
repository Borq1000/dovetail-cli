// Run node scripts/dashboard-benchmark.mjs after building. Counts stream
// writes and event preservation, not the terminal host's actual paint rate.
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Terminal } from "../dist/src/tui/index.js";
delete process.env.NO_COLOR;
process.env.TERM = "xterm-256color";
class IO extends EventEmitter {
  isTTY = true;
  isRaw = false;
  columns = 120;
  rows = 30;
  frames = [];
  setRawMode(v) {
    this.isRaw = v;
  }
  setEncoding() {}
  pause() {}
  write(t) {
    this.frames.push(t);
    return true;
  }
}
const io = new IO();
const ui = new Terminal({
  input: io,
  output: io,
  status: () => ({ model: "demo", mode: "build", step: "wait" }),
});
let draft;
const run = ui.run(async (text) => {
  draft = text;
  return false;
});
io.emit("data", "черновик 漢💡");
io.frames = [];
for (let i = 0; i < 100; i++) ui.refresh();
assert.equal(io.frames.length, 0);
for (let i = 0; i < 100; i++) ui.write("burst " + i);
await sleep(50);
const burstWrites = io.frames.length;
assert(burstWrites > 0 && burstWrites <= 6);
io.frames = [];
const t = performance.now();
for (let i = 0; i < 6000; i++) {
  const delay = t + i * 10 - performance.now();
  if (delay > 0) await sleep(delay);
  ui.write("event-" + i + "!");
}
await sleep(70);
const text = io.frames.join("");
const ids = [...text.matchAll(/event-(\d+)!/g)].map((m) => Number(m[1]));
assert.deepEqual(
  ids,
  Array.from({ length: 6000 }, (_, i) => i),
);
assert(!text.includes("\x1b[2J"));
const writes = io.frames.length;
io.emit("data", "\r");
await run;
assert.equal(draft, "черновик 漢💡");
assert.equal(io.isRaw, false);
console.log(
  JSON.stringify({
    identicalWrites: 0,
    burstWrites,
    events: ids.length,
    writes,
    durationMs: Math.round(performance.now() - t),
    preservedDraft: true,
  }),
);
