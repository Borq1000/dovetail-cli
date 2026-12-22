import { FileTools } from "../dist/src/tools/index.js";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const home = mkdtempSync(join(tmpdir(), "dovetail-perf-"));
const root = realpathSync.native(process.argv[2] || "src");
const tools = new FileTools(root, home, "benchmark");
const durations = [];
const cancellation = [];
const pulse = [];
const count = 20;
let files;
try {
  const args = { query: "class FileTools" };
  const ctl = new AbortController();
  files = (await tools.search("list_files", {}, ctl.signal))
    .trim()
    .split("\n").length;
  const started = performance.now();
  const expected = tools.read("search_text", args);
  const syncMs = performance.now() - started;
  assert.match(expected, /index.ts:/);
  for (let trial = 0; trial < count; trial++) {
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      pulse.push(now - last);
      last = now;
    }, 5);
    try {
      const start = performance.now();
      const result = await tools.search("search_text", args, ctl.signal);
      durations.push(performance.now() - start);
      assert.equal(result, expected);
      const stop = new AbortController();
      const searching = tools.search("search_text", args, stop.signal);
      await delay(20);
      const abort = performance.now();
      stop.abort();
      await assert.rejects(searching, { name: "AbortError" });
      cancellation.push(performance.now() - abort);
    } finally {
      clearInterval(timer);
    }
  }
  const p95 = (xs) =>
    Number(
      xs
        .slice()
        .sort((x, y) => x - y)
        [Math.ceil(0.95 * xs.length) - 1].toFixed(3),
    );
  console.log(
    JSON.stringify(
      {
        version: process.version,
        count,
        files,
        syncMs,
        searchP95Ms: p95(durations),
        abortP95Ms: p95(cancellation),
        tickP95Ms: p95(pulse),
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
