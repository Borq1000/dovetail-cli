import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { revision, suite } from "../src/evidence.js";
test("A19 no help, empty or collection-only output as verification", () => {
  const node = { executable: "node", argv: ["--test"] };
  assert.equal(suite(node, "# tests 0\n# pass 0", true), false);
  assert.equal(suite(node, "# tests 2\n# pass 2", true), true);
  assert.equal(
    suite({ ...node, argv: ["--test", "--help"] }, "# pass 1", true),
    false,
  );
  assert.equal(
    suite({ executable: "pytest", argv: ["--collect-only"] }, "1 passed", true),
    false,
  );
  assert.equal(
    suite(
      { executable: "python", argv: ["-m", "unittest"] },
      "Ran 0 tests",
      true,
    ),
    false,
  );
});
test("A14 unknown MCP outcome survives reopen and blocks duplicate dispatch, A19 external edit invalidates witness", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "broker-"))),
    root = join(dir, "src"),
    home = join(dir, "home");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const c = new Config(home, root);
  c.trust(true);
  const before = revision(root);
  writeFileSync(join(root, "file"), "edit");
  assert.notEqual(before, revision(root));
  let db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = db.create("fixture", "build");
  let counter = 0;
  async function fire() {
    const b = new Broker(c, db, id, async () => true, "workspace");
    b.extension = {
      tools: [{ name: "remote", description: "Counter", parameters: {} }],
      call: async () => {
        counter++;
        throw Error("response lost");
      },
    };
    await b.execute(
      { id: "c", name: "remote", arguments: {} },
      "build",
      new AbortController().signal,
    );
  }
  await assert.rejects(fire, /response lost/);
  db.close();
  db = new Store(root, home);
  db.resume(id);
  assert.equal(db.unknown(id).length, 1);
  await assert.rejects(fire, /unknown/);
  assert.equal(counter, 1);
});

test("Transcript never releases a partial credential or repeats a completed line", async () => {
  const { Transcript } = await import("../src/output.js");
  const lines: string[] = [];
  const out = new Transcript(
    (s) => s.replaceAll("personal-secret", "hidden"),
    (s) => lines.push(s),
  );
  out.push("one\npersonal-");
  assert.deepEqual(lines, ["one"]);
  out.push("secret\nlast");
  out.finish("one\npersonal-secret\nlast");
  assert.deepEqual(lines, ["one", "hidden", "last"]);
});

test("direct argv preserves spaces, empty arguments, Windows paths and fails on unmatched quotes", async () => {
  const { parseCommand } = await import("../src/interactive.js");
  assert.deepEqual(
    parseCommand(String.raw`"C:\Code Dir\node.exe" 'a b' "" --arg="x y"`),
    [String.raw`C:\Code Dir\node.exe`, "a b", "", "--arg=x y"],
  );
  assert.throws(() => parseCommand('node "a'), /Unterminated/);
  assert.throws(() => parseCommand(""), /required/);
});
test("A04 account for provider wire overhead before charging", async () => {
  const { ensureFits } = await import("../src/runner.js");
  assert.throws(
    () =>
      ensureFits(
        {
          provider: "custom",
          protocol: "chat-completions",
          baseURL: "http://localhost:3001",
          model: "m",
          capabilities: { contextTokens: 4096 },
          params: { stop: ["a".repeat(2048), "b".repeat(2048)] },
        },
        { messages: [] },
      ),
    /Context too large/,
  );
});
