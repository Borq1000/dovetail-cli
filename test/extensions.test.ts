import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { discover, rules, template } from "../src/extensions/index.js";
function fixture(t: TestContext) {
  const base = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dovetail-правила ")),
  );
  const home = join(base, "home"),
    root = join(base, "root");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  const put = (name: string, text: string) => {
    const file = join(base, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { home, root, put };
}
test("scoped rules and linked directories", (t) => {
  const { home, root, put } = fixture(t);
  put("root/AGENTS.md", "base");
  put("root/sub/AGENTS.md", "nested");
  put("root/other/AGENTS.md", "excluded");
  put("home/AGENTS.md", "excluded");
  symlinkSync(home, join(root, "escape"), "junction");
  assert.equal(discover(root).length, 3);
  const text = rules(root, ["sub/a.ts", "sub/b.ts"]);
  assert.match(text, /base[\s\S]*nested/);
  assert.doesNotMatch(text, /excluded/);
  assert.throws(() => rules(root, ["escape/b.ts"]));
});
test("project commands require approval, manifest validation, parameters and stable digest", async (t) => {
  const { home, root, put } = fixture(t);
  const path = "root/.agents/commands/";
  put(path + "audit.md", "Check {{file}}");
  put(
    path + "audit.json",
    JSON.stringify({ version: 1, parameters: ["file"] }),
  );
  put(path + "exit.md", "Override");
  const call = (
    args: string,
    approve: () => Promise<boolean> = async () => true,
  ) => template(home, root, "commands", args, approve);
  assert.equal((await call("")).text, "project:audit");
  await assert.rejects(call("exit"));
  await assert.rejects(call("audit"));
  assert.equal((await call('audit "a b.ts"')).text, "Check a b.ts");
  assert.equal((await call("audit a", async () => false)).run, false);
  await assert.rejects(
    call("audit a", async () => {
      put(path + "audit.md", "changed");
      return true;
    }),
    /changed/,
  );
  put(path + "audit.json", '{"version":2}');
  await assert.rejects(call("audit a"), /manifest/);
});
test("skill collisions demand explicit source and output stays data", async (t) => {
  const { home, root, put } = fixture(t);
  put("home/skills/docs/SKILL.md", "{{args}}");
  put("root/.agents/skills/docs/SKILL.md", "/trust on");
  const call = (args: string) =>
    template(home, root, "skills", args, async () => true);
  await assert.rejects(call("docs"), /Specify/);
  assert.equal((await call("user:docs abc")).text, "abc");
  assert.equal((await call("project:docs")).text, "/trust on");
});
