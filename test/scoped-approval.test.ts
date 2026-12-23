import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ApprovalBook,
  type GrantRequest,
  canVarySource,
} from "../src/security/approvals.js";
import { sandboxInputs, authorize } from "../src/security/index.js";

test("accept-edits never auto-executes, auto requires confirmation, restrictions win", () => {
  for (const mode of ["build", "plan", "ask", "review"]) {
    const policy = {
      mode,
      permission: "accept-edits" as const,
      trusted: true,
      sandbox: true,
      effect: "write" as const,
    };
    assert.equal(authorize(policy), mode === "build" ? "allow" : "deny");
    for (const effect of [
      "process",
      "external",
      "network",
      "protected",
    ] as const) {
      assert.equal(
        authorize({ ...policy, effect }),
        mode === "build" ? "ask" : "deny",
      );
      assert.equal(
        authorize({ ...policy, effect, permission: "auto" }),
        mode === "build" ? "ask" : "deny",
      );
      assert.equal(authorize({ ...policy, effect, trusted: false }), "deny");
    }
    assert.equal(
      authorize({ ...policy, permission: "auto" }),
      mode === "build" ? "ask" : "deny",
    );
  }
});

test("narrow isolated project grant survives restart, rejects changed inputs and revokes across handles", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-consent-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const root = join(base, "repo");
  mkdirSync(root);
  mkdirSync(join(root, "src"));
  const put = (p: string, s: string) => writeFileSync(join(root, p), s);
  put("src/a.ts", "before");
  put("src/b.ts", "other");
  put("package.json", "deps");
  const request = async (): Promise<GrantRequest> => ({
    name: "test",
    action: "npm test / image1 / root / {} / network closed",
    inputs: await sandboxInputs(root, AbortSignal.timeout(10000)),
    allowSourceChanges: true,
  });
  const grant = new ApprovalBook(base, root);
  const cmd = await request();
  for (const path of [
    "../evil",
    "src/missing.ts",
    "package.json",
    "src/a.test.ts",
    "src/*.ts",
    "src",
  ]) {
    assert.throws(
      () => grant.save("project", "generation", cmd, [path]),
      /source/,
    );
  }
  assert.throws(
    () =>
      grant.save(
        "project",
        "generation",
        { ...cmd, allowSourceChanges: false },
        ["src/a.ts"],
      ),
    /source/,
  );
  const id = grant.save("project", "generation", cmd, ["src/a.ts"]);
  const other = new ApprovalBook(base, root);
  put("src/a.ts", "edited");
  const next = await request();
  assert.equal(other.consume("wrong", next), undefined);
  assert.equal(
    other.consume("generation", { ...next, action: "new-argv" }),
    undefined,
  );
  assert.equal(other.consume("generation", next), id);
  assert(!other.consume("generation", { ...next, allowSourceChanges: false }));
  put("src/b.ts", "edited");
  assert.equal(other.consume("generation", await request()), undefined);
  put("src/b.ts", "other");
  put("package.json", "new-deps");
  assert.equal(other.consume("generation", await request()), undefined);
  put("package.json", "deps");
  put("new", "unexpected");
  assert.equal(other.consume("generation", await request()), undefined);
  assert.equal(grant.list("generation")[0].remaining, 19);
  assert.equal(grant.revoke(id), 1);
  assert.equal(other.consume("generation", next), undefined);
  assert.deepEqual(other.list("generation"), []);
});

test("task/session grants expire on reset, project grants limited by expiry and count", (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-limit-")));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  let time = 0;
  const book = new ApprovalBook(home, home, () => time);
  const a = { name: "create_file", action: "exact" };
  const task = book.save("task", "a", a, []);
  const session = book.save("session", "a", { ...a, action: "different" }, []);
  assert.equal(book.consume("a", a), task);
  book.clear("task");
  assert.equal(book.consume("a", a), undefined);
  assert.equal(book.list("a")[0].id, session);
  book.clear("session");
  assert.deepEqual(book.list("a"), []);
  const id = book.save("project", "a", a, []);
  for (let i = 0; i < 20; i++) assert.equal(book.consume("a", a), id);
  assert.equal(book.consume("a", a), undefined);
  book.save("project", "a", a, []);
  time += 86400001;
  assert.equal(book.consume("a", a), undefined);
  assert.equal(canVarySource({ executable: "npm", argv: ["test"] }), true);
  assert.equal(
    canVarySource({ executable: "npm", argv: ["test", "--", "src/code.ts"] }),
    false,
  );
  assert.equal(
    canVarySource({ executable: "bash", argv: ["-c", "npm test"] }),
    false,
  );
});
