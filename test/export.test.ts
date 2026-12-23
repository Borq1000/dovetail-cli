import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { prepareExport } from "../src/tools/export.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt-export-")),
  );
  t.after(() =>
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }),
  );
  return { root, ...prepareExport(root, "history.json") };
}
const text = JSON.stringify({ content: "Данные проекта" });

test("F228 a concurrent writer wins at publication without losing a byte", (t) => {
  const { root, path, publish } = fixture(t);
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (from: string, to: string) => {
    assert.equal(to, path);
    assert.equal(fs.readFileSync(from, "utf8"), text);
    if (process.platform !== "win32")
      assert.equal(fs.statSync(from).mode & 0o077, 0);
    fs.writeFileSync(to, "concurrent writer", { flag: "wx" });
    link(from, to);
  });
  assert.throws(() => publish(text, () => {}), { code: "EEXIST" });
  assert.deepEqual(fs.readdirSync(root), ["history.json"]);
  assert.equal(fs.readFileSync(path, "utf8"), "concurrent writer");
});

test("F228 a partial write never reaches the requested file", (t) => {
  const { root, path, publish } = fixture(t);
  t.mock.method(fs, "writeFileSync", (fd: number) => {
    fs.writeSync(fd, text.slice(0, 7));
    assert.equal(fs.existsSync(path), false);
    throw Error("disk full");
  });
  assert.throws(() => publish(text, () => {}), /disk full/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("F228 revocation after flush removes the stage and cancels publication", (t) => {
  const { root, path, publish } = fixture(t);
  function authorize() {
    const [stage] = fs.readdirSync(root);
    if (!stage) return;
    assert.equal(fs.existsSync(path), false);
    assert.equal(fs.readFileSync(join(root, stage), "utf8"), text);
    throw Error("revoked");
  }
  assert.throws(() => publish(text, authorize), /revoked/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("F228 a staging file truncated before publication is discarded", (t) => {
  const { root, publish } = fixture(t);
  function authorize() {
    const [stage] = fs.readdirSync(root);
    if (stage) fs.truncateSync(join(root, stage), 3);
  }
  assert.throws(() => publish(text, authorize), /staging file changed/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("F228 a same-size modification after flush is never published", (t) => {
  const { root, publish } = fixture(t);
  function authorize() {
    const [stage] = fs.readdirSync(root);
    if (stage)
      fs.writeFileSync(join(root, stage), "x".repeat(Buffer.byteLength(text)));
  }
  assert.throws(() => publish(text, authorize), /staging file changed/);
  assert.deepEqual(fs.readdirSync(root), []);
});
