import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestChanges } from "../src/core/regression.js";
import type { Result } from "../src/core/index.js";
import type { Call } from "../src/providers/index.js";
import { line } from "../src/store/context.js";

const path = "limit.test.cjs";
const content = 'require("node:test")("upper endpoint", () => check(10));';
const hash = createHash("sha256").update(content).digest("hex");
const call = {
  id: "edit",
  name: "create_file",
  arguments: { path: "./" + path, content },
};
const result = {
  ok: true,
  paths: [path],
  content: JSON.stringify({ changes: [{ path, hash }] }),
};

test("F238 only a committed, matching, non-comment test edit survives restart", () => {
  const examples: [Call, Result][] = [
    [{ ...call, name: "test" }, result],
    [{ ...call, arguments: { path, content: "// assertion" } }, result],
    [call, { ...result, ok: false }],
    [call, { ...result, content: "ok" }],
    [call, { ...result, paths: ["other.test.cjs"] }],
    [
      call,
      {
        ...result,
        content: JSON.stringify({ changes: [{ path, hash: null }] }),
      },
    ],
  ];
  for (const [request, response] of examples) {
    const edits = new TestChanges();
    edits.observe(request, response);
    assert.deepEqual(edits.snapshot(), []);
  }
});

test("F001 resuming a test edit rechecks live bytes, access and deletion", (t) => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-test-edit-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const original = new TestChanges();
  original.observe(call, result);
  const testEdits = original.snapshot();
  assert.deepEqual(testEdits, [{ path, sha256: hash }]);
  // Keep the durable recovery field out of model context.
  const history = line({
    seq: 1,
    type: "goal.updated",
    data: { testEdits },
    time: "",
    turnId: "t",
  });
  assert(!history.includes(hash));
  const restored = new TestChanges(testEdits);
  assert(restored.missing);
  restored.verify(() => root);
  assert(restored.missing);
  writeFileSync(join(root, path), content);
  restored.verify(() => root);
  assert(!restored.missing);
  restored.verify(() => {
    throw Error("Read access revoked");
  });
  assert(restored.missing);
  writeFileSync(join(root, path), content + "\n");
  restored.verify(() => root);
  assert(restored.missing);
  writeFileSync(join(root, path), content);
  restored.verify(() => root);
  assert(!restored.missing);
  restored.observe(
    { ...call, name: "delete_file" },
    { ...result, content: "deleted" },
  );
  assert.deepEqual(restored.snapshot(), []);
  restored.verify(() => root);
  assert(restored.missing);
});
