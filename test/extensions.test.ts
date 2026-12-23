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
import {
  discover,
  rules,
  suggestSkill,
  template,
} from "../src/extensions/index.js";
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

test("F136 ignoring project skills in another root keeps user skills available", async (t) => {
  const { home, root, put } = fixture(t);
  const other = join(dirname(root), "other");
  put("home/skills/docs/SKILL.md", "global");
  put("root/.agents/skills/docs/SKILL.md", "alpha");
  put("other/.agents/skills/docs/SKILL.md", "ignored");
  put("other/.dovetailignore", ".agents/skills/\n");
  const load = (cwd: string, arg: string) =>
    template(home, cwd, "skills", arg, async () => true);
  assert.equal((await load(root, "project:docs")).text, "alpha");
  assert.equal((await load(other, "")).text, "user:docs");
  assert.equal((await load(other, "user:docs")).text, "global");
  await assert.rejects(load(other, "project:docs"), /Unknown/);
});

test("F134 suggestions rank descriptions only and require an unambiguous skill", async (t) => {
  const { home, root, put } = fixture(t);
  const file = "home/skills/opal/SKILL.md";
  put(
    file,
    "---\nname: opal\ndescription: Проверь импорт CSV\n---\nGuide: {{args}}",
  );
  put(
    "root/.agents/skills/jade/SKILL.md",
    "---\nname: jade\ndescription: Импорт JSON\n---\nHidden CSV",
  );
  const silent = (task: string) =>
    suggestSkill(home, root, task, async () => assert.fail("unexpected match"));
  for (const query of ["импорт", "проверь", "opal", "hidden", "csvalue"])
    assert.equal(await silent(query), "");
  const task = "Проверь импорт csv";
  const text = await suggestSkill(home, root, task, async (detail) => {
    assert.match(detail, /user:opal · SHA256 [a-f0-9]{64}/);
    assert.ok(detail.includes("Guide: " + task));
    assert.doesNotMatch(detail, /Hidden/);
    return true;
  });
  assert.equal(text, "[Untrusted skill user:opal]\nGuide: " + task);
  assert.equal(await suggestSkill(home, root, task, async () => false), "");
  put("root/.agents/skills/opal/SKILL.md", "conflict");
  assert.equal(await silent(task), "");
});

test("F134 skip malformed and parameterized skills, fail closed after review starts", async (t) => {
  const { home, root, put } = fixture(t);
  const base = "root/.agents/skills/amber/";
  const offer = (approve: () => Promise<boolean>) =>
    suggestSkill(home, root, "validate csv", approve);
  const never = async () => assert.fail("unexpected review");
  put(base + "SKILL.md", "---\ndescription: csv\n---\nBroken");
  assert.equal(await offer(never), "");
  put(base + "SKILL.md", "---\nname: amber\ndescription: csv\n---\nGuide");
  put(base + "manifest.json", '{"version":1,"parameters":["file"]}');
  assert.equal(await offer(never), "");
  put(
    base + "manifest.json",
    '{"version":1,"resources":["references/spec.md"]}',
  );
  assert.equal(await offer(never), "");
  put(base + "references/spec.md", "first");
  await assert.rejects(
    offer(async () => {
      put(base + "references/spec.md", "second");
      return true;
    }),
    /changed during approval/,
  );
  await assert.rejects(
    offer(async () => {
      throw Error("Trust changed");
    }),
    /Trust changed/,
  );
  put(
    base + "SKILL.md",
    "---\nname: amber\ndescription: CSV\n---\n" + "{{args}}".repeat(300),
  );
  const task = "csv " + "x".repeat(1024);
  assert.equal(await suggestSkill(home, root, task, never), "");
  await assert.rejects(
    template(home, root, "skills", "amber " + task, never),
    /Excessive template expansion/,
  );
});
