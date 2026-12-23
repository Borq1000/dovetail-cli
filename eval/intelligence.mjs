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
  // Place a control cohort first for all sizes, including incomplete sweeps.
  for (let i = 0; i < count; i++)
    put(i, "export const item" + i + " = " + i + "\n");
  const baseline = process.memoryUsage().rss;
  const t0 = performance.now();
  const first = await search("item900");
  const cold = performance.now() - t0;
  const hits = [];
  const start = performance.now();
  if (first.includes("item900"))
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
  if (count === 1000) {
    assert.equal(hits.length, 100);
    assert(ok);
  }
} finally {
  dropIndex(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
