import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { queryProject, dropIndex } from "../dist/src/intelligence/index.js";
const count = Number(process.argv[2] ?? 1000);
assert([1000, 10000, 100000].includes(count));
const root = realpathSync.native(
  mkdtempSync(join(tmpdir(), "dt-intel-bench-")),
);
const delays = [];
const put = (i, text) => writeFileSync(join(root, "bulk", i + ".ts"), text);
const search = async (q) =>
  queryProject(root, "search", q, { authorize: () => true });
try {
  mkdirSync(join(root, "bulk"));
  // Creation order does not imply filesystem traversal order.
  for (let i = 0; i < count; i++)
    put(i, "export const item" + i + " = " + i + "\n");
  const baseline = process.memoryUsage().rss;
  const t0 = performance.now();
  const first = await search("item900");
  const cold = performance.now() - t0;
  const hits = [];
  let page = first,
    steps = 1,
    earlyRefreshMs,
    earlyEditVisible;
  const unfinished = () => /pending [1-9]/.test(page.split("\n")[0]);
  if (unfinished()) {
    // Exercise the exact edit missed by the old first-page-only implementation.
    const begin = performance.now();
    put(900, "export const edited = 1\n");
    page = await search("edited");
    steps++;
    earlyRefreshMs = performance.now() - begin;
    earlyEditVisible = page.includes("edited = 1");
    put(900, "export const item900 = 900\n");
    page = await search("item900");
    steps++;
  }
  while (unfinished() && steps < 80) {
    page = await search("item900");
    steps++;
  }
  const totalBuildMs = performance.now() - t0;
  const start = performance.now();
  if (page.includes("item900"))
    for (let i = 900; i < 1000; i++) {
      const t = performance.now();
      const result = await search("item" + i);
      delays.push(performance.now() - t);
      if (result.includes("item" + i + " = " + i)) hits.push(i);
      if (performance.now() - start > 30000) break;
    }
  const lookup = performance.now() - start;
  const edit = performance.now();
  put(900, "export const edited = 1\n");
  const updated = await search("edited");
  const refresh = performance.now() - edit;
  const ok = updated.includes("edited = 1");
  delays.sort((a, b) => a - b);
  const report = {
    files: count,
    coldMs: cold,
    initialHit: first.includes("item900 = 900"),
    steps,
    totalBuildMs,
    earlyRefreshMs,
    earlyEditVisible,
    finalCoverage: page.split("\n")[0],
    queries: delays.length,
    hits: hits.length,
    lookupTotalMs: lookup,
    p95Ms: delays[Math.ceil(delays.length * 0.95) - 1] ?? null,
    refreshMs: refresh,
    editVisible: ok,
    rssDeltaMiB: (process.memoryUsage().rss - baseline) / 1048576,
    coverage: first.split("\n")[0],
  };
  console.log(JSON.stringify(report));
  assert.equal(hits.length, 100);
  assert(ok);
  assert.notEqual(earlyEditVisible, false);
  assert(!unfinished());
  assert(page.includes("indexed " + count + " •"));
} finally {
  dropIndex(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
