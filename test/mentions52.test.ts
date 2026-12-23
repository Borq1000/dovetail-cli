import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inlineRefs, MentionPicker } from "../src/tui/mentions.js";
import { dropIndex } from "../src/intelligence/index.js";
import { sha } from "../src/tools/files.js";

test("F280 only explicit quoted inline attachments are submitted, limited to eight distinct safe references", () => {
  assert.deepEqual(
    inlineRefs('team@host mail @"a b.ts:2-2" @docs @"a b.ts:2-2"'),
    ["a b.ts:2-2"],
  );
  for (const name of [
    "../out",
    ".env",
    "folder/.git/config",
    "C:/file",
    "x:1-1:1",
    "ab\u202ecd",
    "a?",
  ]) {
    assert.throws(() => inlineRefs('Look @"' + name + '"'), /Invalid @/);
  }
  assert.throws(
    () =>
      inlineRefs(
        Array.from({ length: 9 }, (_, i) => '@"f' + i + '"').join(" "),
      ),
    /eight/,
  );
});

test("F280 stale file candidates and late approvals never re-enter a new trust epoch", async () => {
  let generation = "before",
    finish!: (values: string[]) => void;
  const picker = new MentionPicker(
    ".",
    () => generation,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    (s) => s,
  );
  const old = picker.complete("a");
  generation = "after";
  finish(["a.ts"]);
  assert.deepEqual(await old, []);
  const newer = picker.complete("a");
  picker.reset();
  finish(["a.ts"]);
  assert.deepEqual(await newer, []);
  const live = picker.complete("a");
  finish([".env", "a.ts", "dir/.git/HEAD", "../another", "a b.ts:1-2"]);
  assert.deepEqual(await live, ["a.ts", "a b.ts:1-2"]);
});

test("F280 structured symbol results distinguish paths and stay bound to the displayed revision", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-picker52-")));
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const body = "export function dispatchEvent52() { return 1; }\n";
  writeFileSync(join(root, "one file.ts"), body);
  writeFileSync(join(root, "two.ts"), "// module two\n" + body);
  writeFileSync(join(root, ".env"), body);
  let generation = "one";
  const picker = new MentionPicker(
    root,
    () => generation,
    async () => [],
    (s) => s,
  );
  const options = await picker.complete("#dispatchEvent52");
  assert.equal(options.length, 2);
  assert.deepEqual(
    options.map((x) => (typeof x === "string" ? x : x.ref)).sort(),
    ["one file.ts:1-1", "two.ts:2-2"],
  );
  const item = options.find(
    (x) => typeof x !== "string" && x.ref === "one file.ts:1-1",
  );
  assert(item && typeof item !== "string");
  item.select();
  const data = JSON.stringify({ hash: sha(body) });
  picker.verify(item.ref, data);
  assert.throws(
    () => picker.verify(item.ref, JSON.stringify({ hash: sha("other") })),
    /Stale/,
  );
  generation = "two";
  assert.throws(() => picker.verify(item.ref, data), /Stale/);
  assert.throws(() => item.select(), /Stale/);
  picker.release(item.ref);
  picker.verify(item.ref, data);
});
