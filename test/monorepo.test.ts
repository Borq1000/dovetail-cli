import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
  rmSync,
  linkSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { queryProject, dropIndex } from "../src/intelligence/index.js";

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-mono-")));
  const put = (p: string, s: string) => {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), s);
  };
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const impact = (paths: string[], bytes = 4096, authorize = () => true) =>
    queryProject(root, "impact", "", { paths, bytes, authorize });
  return { root, put, impact };
}
test("F291 F292 reverse import graph selects an actual failing downstream test and last matching owner", async (t) => {
  const { root, put, impact } = fixture(t);
  put(
    ".github/CODEOWNERS",
    "* @general\n/packages/ @pkg\n/packages/core/ @org/platform\n",
  );
  put("packages/core/calc.mjs", "export const sum = (a,b)=>a+b");
  put(
    "packages/store/order.mjs",
    "import {sum} from '../core/calc.mjs'; export const total = ()=>sum(1,2)",
  );
  put(
    "packages/store/order.test.mjs",
    "import {total} from './order.mjs'; import assert from 'node:assert/strict'; assert.equal(total(),3)",
  );
  put("other/irrelevant.test.mjs", "throw Error('wrong suite')");
  const run = () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(
      process.execPath,
      ["--test", "packages/store/order.test.mjs"],
      { cwd: root, env, windowsHide: true, encoding: "utf8" },
    );
    assert.match(run.stdout, /order.test.mjs/);
    if (run.status === 1)
      assert.match(run.stdout, /AssertionError|ERR_ASSERTION/);
    return run;
  };
  assert.equal(run().status, 0);
  put("packages/core/calc.mjs", "export const sum = (a,b)=>a-b");
  const report = await impact(["packages/core/calc.mjs"]);
  assert.match(report, /packages\/core\/calc.mjs.*@org\/platform/);
  assert.match(report, /test.*packages\/store\/order.test.mjs.*order.mjs/);
  assert.doesNotMatch(report, /irrelevant|@general/);
  assert.equal(run().status, 1);
  put("packages/core/calc.mjs", "export const sum = (a,b)=>a+b");
  assert.equal(run().status, 0);
});
test("F291 JS workspace dependency, Python import and Go module ownership, with cycles", async (t) => {
  const { put, impact } = fixture(t);
  put(
    "packages/a/package.json",
    JSON.stringify({ name: "@repo/a", dependencies: { b: "*" } }),
  );
  put(
    "packages/b/package.json",
    JSON.stringify({
      name: "b",
      devDependencies: { "@repo/a": "workspace:*" },
    }),
  );
  put("packages/a/src/value.ts", "export const n = 1");
  put("packages/b/tests/unit.ts", "import {n} from '@repo/a';");
  put("packages/b/tests/integration.ts", "export const doRun=true");
  put("py/value.py", "n = 1");
  put("py/test_calc.py", "from .value import n\nassert n == 1");
  put("go/go.mod", "module example.test/sys\n");
  put("go/common/value.go", "package common\nconst N=1\n");
  put(
    "go/api/view.go",
    'package api\nimport "example.test/sys/common"\nvar N = common.N',
  );
  put("go/api/view_test.go", "package api\n");
  const report = await impact([
    "packages/a/src/value.ts",
    "py/value.py",
    "go/common/value.go",
  ]);
  for (const name of [
    "packages/b/tests/unit.ts",
    "packages/b/tests/integration.ts",
    "py/test_calc.py",
    "go/api/view_test.go",
  ])
    assert.ok(report.includes(name), report);
});
test("F293 review flags changed focused tests and import of deleted dependency with line evidence", async (t) => {
  const { put, impact } = fixture(t);
  put(
    "app/user.test.ts",
    "import {login} from './removed.js';\ntest.only('broken',()=>login())",
  );
  put("app/ok.test.ts", "const sample = 'test.only(1)'");
  const report = await impact([
    "app/removed.ts",
    "app/user.test.ts",
    "app/ok.test.ts",
  ]);
  assert.match(report, /user\.test\.ts:2.*focused/);
  assert.match(report, /user\.test\.ts:1.*deleted/);
  assert.doesNotMatch(report, /ok.test.ts:\d/);
});
test("F291-F293 deny paths, apply current exclusions and bounded JSON context, do not read credentials", async (t) => {
  const { root, put, impact } = fixture(t);
  put("lib.ts", "export const foo = 1");
  put("private/member.test.ts", "import {foo} from '../lib'");
  put("secret.test.ts", "import './lib'");
  put("normal.test.ts", "import './lib'");
  linkSync(join(root, "normal.test.ts"), join(root, "shadow.test.ts"));
  put(".dovetailignore", "private/");
  const result = await impact(["lib.ts"]);
  assert.doesNotMatch(result, /secret|private|shadow|normal/);
  await assert.rejects(
    impact(["lib.ts"], 1024, () => false),
    /revoked/,
  );
  await assert.rejects(impact(["../outside.ts"]));
  await assert.rejects(impact(["private/member.test.ts"]));
  for (let i = 0; i < 30; i++)
    put("перевод" + i + ".test.ts", "import './lib'");
  const narrow = await impact(["lib.ts"], 320);
  assert.ok(Buffer.byteLength(JSON.stringify(narrow)) <= 320, narrow);
  assert.match(narrow, /partial/);
  assert.match(narrow, /перевод/);
  assert.equal(await impact(["lib.ts"], 0), "");
  put(".dovetailignore", "private/\nперевод*");
  assert.doesNotMatch(await impact(["lib.ts"]), /перевод/);
});

test("F292 direct and transitive import evidence outranks same-package guesses within budget", async (t) => {
  const { put, impact } = fixture(t);
  put("package.json", '{"name":"root"}');
  put("z.ts", "export const x=1");
  put("consumer.ts", "export * from './z'");
  put("strong.test.ts", "import './consumer'");
  for (let i = 0; i < 16; i++) put("a" + i + ".test.ts", "export const q=1");
  const report = await impact(["z.ts"], 192);
  assert.match(report, /test strong.test.ts via import consumer.ts/);
  assert.doesNotMatch(report, /a0.test.ts/);
  assert.match(report, /partial/);
});
test("F291 request fails closed when read trust changes in flight", async (t) => {
  const { put, impact } = fixture(t);
  put("fixture.ts", "export const x=1;");
  let trust = true;
  const pending = impact(["fixture.ts"], 4096, () => trust);
  trust = false;
  await assert.rejects(pending, /revoked/);
});
