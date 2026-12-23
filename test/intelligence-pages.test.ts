import { test } from "node:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { dropIndex, queryProject } from "../src/intelligence/index.js";

test("F180 incremental pages prioritize edits outside traversal, cover tail and never emit revoked paths", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-pages-")));
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  mkdirSync(join(root, "nested"));
  const put = (name: string, text: string) =>
    writeFileSync(join(root, "nested", name), text);
  const search = (q: string) =>
    queryProject(root, "search", q, { authorize: () => true });
  for (let i = 0; i < 4110; i++)
    put("a" + i + ".ts", "const item" + i + " = " + i);
  put("z.ts", "const hiddenAtTail = true");
  const cold = await search("hiddenAtTail");
  assert.match(cold, /pending [1-9].*partial/);
  put("z.ts", "const editedAtTail = true");
  let result = await search("editedAtTail");
  assert.match(result, /z.ts:1/);
  let turns = 0;
  while (/pending [1-9]/.test(result) && turns++ < 20)
    result = await search("editedAtTail");
  assert.match(result, /indexed 4111 .*pending 0/);
  assert.doesNotMatch(await search("hiddenAtTail"), /z.ts:1/);
  writeFileSync(join(root, ".dovetailignore"), "nested/z.ts");
  assert.doesNotMatch(await search("editedAtTail"), /z.ts|editedAtTail/);
});

test("F180 abort and trust revocation prevent delivery while the worker is preparing results", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-abort-")));
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  writeFileSync(join(root, "entry.ts"), "const neverSent=true");
  let allowed = true;
  const pending = queryProject(root, "search", "neverSent", {
    authorize: () => allowed,
  });
  allowed = false;
  await assert.rejects(pending, /revoked/i);
  const controller = new AbortController();
  const cancelled = queryProject(root, "symbol", "neverSent", {
    authorize: () => true,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
});
