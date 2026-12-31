import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { dropIndex, queryProject } from "../src/intelligence/index.js";

function project(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-bookings-")));
  function put(file: string, value: string) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), value);
  }
  t.after(() => {
    dropIndex(root);
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  });
  async function impact(seed: string, bytes = 4096) {
    let verify: (() => void) | undefined;
    const text = await queryProject(root, "impact", "", {
      paths: [seed],
      bytes,
      authorize: () => true,
      bindImpact: (check) => {
        verify = check;
      },
    });
    assert.ok(verify);
    verify();
    assert.ok(Buffer.byteLength(JSON.stringify(text)) <= bytes);
    return { text, verify };
  }
  return { put, impact };
}

test("F292 Next.js alias consumers and tests outrank unrelated package tests in a tight window", async (t) => {
  const { put, impact } = project(t);
  put("package.json", '{"name":"stays"}');
  put(
    "tsconfig.json",
    `{
    // Match the exact rule first, then the longest matching prefix.
    "compilerOptions": { "paths": {
      "@/*": ["./decoy/*"],
      "@/rates/*": ["./src/lib/*"],
      "@/rates/quote": ["./src/pricing"],
    } }
  }`,
  );
  put("src/lib/tax.ts", "export const tax = 0.1");
  put("src/lib/quote.ts", "export const quote = 0");
  put("decoy/rates/tax.ts", "export const tax = 0");
  put("src/pricing/index.ts", "export { tax as quote } from '@/rates/tax'");
  put(
    "app/page.tsx",
    "import { quote } from '@/rates/quote'; export default () => <div>{quote}</div>",
  );
  put("app/page.test.tsx", "import Page from './page'");
  for (let i = 0; i < 20; i++) put("a" + i + ".test.ts", "export {}");
  for (const seed of ["app/page.tsx", "src/lib/tax.ts"]) {
    const { text } = await impact(seed, 320);
    const rows = [...text.matchAll(/^(?:scope|test|related) (\S+)/gm)].map(
      (m) => m[1],
    );
    assert.deepEqual(
      rows.sort(),
      [
        "app/page.test.tsx",
        "app/page.tsx",
        "src/lib/tax.ts",
        "src/pricing/index.ts",
      ],
      text,
    );
  }
});

test("F292 a selected alias pins its mapping and closer config precedence across consent", async (t) => {
  const { put, impact } = project(t);
  put(
    "tsconfig.json",
    '{"compilerOptions":{"baseUrl":"./src","paths":{"@/*":["*"]}}}',
  );
  put("src/data.ts", "export {}");
  put("app/detail.ts", "import '@/data'");
  const old = await impact("app/detail.ts");
  assert.match(old.text, /related src\/data.ts/);
  put("app/tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./lib/*"]}}}');
  put("app/lib/data.ts", "export {}");
  assert.throws(old.verify, /Impact context changed/);
  const local = await impact("app/detail.ts");
  assert.match(local.text, /related app\/lib\/data.ts/);
  assert.doesNotMatch(local.text, /src\/data.ts/);
  put("app/tsconfig.json", "{}");
  assert.throws(local.verify, /Impact context changed/);
  assert.doesNotMatch((await impact("app/detail.ts")).text, /data.ts/);
});

test("F292 malformed, denied and external mappings cannot supply graph edges or expose paths", async (t) => {
  const { put, impact } = project(t);
  put("app.ts", "import '@/data'");
  put("lib/data.ts", "export {}");
  for (const config of [
    "{BROKEN",
    '{"compilerOptions":{"paths":{"@/*":["../../outside/*"]}}}',
    '{"compilerOptions":{"paths":{"@/*":["./lib/*"]}}}',
  ]) {
    put("jsconfig.json", config);
    if (config.includes("./lib/")) put(".dovetailignore", "lib/");
    const { text } = await impact("app.ts");
    assert.match(text, /partial/);
    assert.doesNotMatch(text, /BROKEN|outside|lib\/data/);
  }
});

test("F292 jsconfig paths select the first existing fallback, prefer a file over an index, and respect denied overrides", async (t) => {
  const { put, impact } = project(t);
  put(
    "jsconfig.json",
    '{"compilerOptions":{"paths":{"@/*":["./generated/*","./lib/*"]}}}',
  );
  put("app/detail.jsx", "import '@/price'");
  put("lib/price.tsx", "export {}");
  put("lib/price/index.ts", "export {}");
  const old = await impact("app/detail.jsx");
  assert.match(old.text, /related lib\/price.tsx/);
  assert.doesNotMatch(old.text, /index\.ts/);
  put("app/tsconfig.json", "{}");
  put(".dovetailignore", "app/tsconfig.json");
  assert.throws(old.verify, /Impact context changed/);
  const local = await impact("app/detail.jsx");
  assert.match(local.text, /partial/);
  assert.doesNotMatch(local.text, /lib\/price|tsconfig/);
});
