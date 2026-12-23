import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { test, type TestContext } from "node:test";
import { dropIndex, queryProject } from "../src/intelligence/index.js";
import { scan } from "../src/tools/scan.js";

const pricing = "packages/core/pricing.mjs",
  round = "packages/core/round.mjs",
  scale = "packages/core/scale.mjs",
  cart = "packages/web/cart.mjs",
  invoice = "packages/api/invoice.mjs",
  ui = "packages/web/cart.test.mjs",
  api = "packages/api/invoice.test.mjs";
const formula = "export const pricing = n => round(n * 2)";
const current = "import {round} from './round.mjs'; " + formula;
const rules = [
  "* @default",
  "/packages/ @fallback",
  "/packages/core/** @shop/platform",
  "/packages/api/ @shop/service",
  "/packages/web/ @shop/frontend",
  "**/cart.test.mjs @shop/qa @cart",
].join("\n");

function workspace(t: TestContext, forbidden = false) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-selection-")),
  );
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  put(
    "package.json",
    JSON.stringify({ private: true, workspaces: ["packages/*"] }),
  );
  put("CODEOWNERS", "* @lower-priority");
  put(".github/CODEOWNERS", rules);
  for (const name of ["core", "api", "web"])
    put(
      "packages/" + name + "/package.json",
      JSON.stringify({
        name: "@shop/" + name,
        dependencies: name === "core" ? {} : { "@shop/core": "workspace:*" },
      }),
    );
  put(pricing, current);
  put(
    round,
    "import {scale} from './scale.mjs'; export const round = n => Math.round(n * scale) / scale",
  );
  put(scale, "export const scale = 100");
  put(
    cart,
    "import {pricing} from '../core/pricing.mjs'; export const cart = n => pricing(n) + 1",
  );
  put(
    invoice,
    "import {pricing} from '../core/pricing.mjs'; export const invoice = n => pricing(n) - 1",
  );
  put(
    ui,
    "import assert from 'node:assert/strict'; import {cart} from './cart.mjs'; assert.equal(cart(3), 7)",
  );
  put(
    api,
    "import assert from 'node:assert/strict'; import {invoice} from './invoice.mjs'; assert.equal(invoice(3), 5)",
  );
  put("examples/legacy.mjs", "// historical pricing, round and cart defaults");
  put("examples/games.mjs", "export const round = cart => cart.turn + 1");
  put("docs/help.md", "How to round a cart subtotal on the pricing page");
  if (forbidden) {
    put(".dovetailignore", "excluded/\n");
    put(
      "excluded/internal.test.mjs",
      "import {pricing} from '../packages/core/pricing.mjs'; // FORBIDDEN",
    );
    put(
      "credentials.test.mjs",
      "import {pricing} from './packages/core/pricing.mjs'; // FORBIDDEN",
    );
  }
  const impact = (path: string, bytes = 1024) =>
    queryProject(root, "impact", "", {
      paths: [path],
      bytes,
      authorize: () => true,
    });
  return { root, impact, put };
}

const reported = (report: string, kinds = "scope|test|related") =>
  [...report.matchAll(new RegExp("^(?:" + kinds + ") (\\S+) ", "gm"))].map(
    (m) => m[1],
  );

test("F291 two downstream packages, ownership and observed regression", async (t) => {
  const { root, impact, put } = workspace(t);
  const run = (paths: string[], expected: number) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", ...paths],
      {
        cwd: root,
        env,
        windowsHide: true,
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.equal(result.status, expected, result.stdout + result.stderr);
    for (const path of paths)
      assert.ok(result.stdout.includes(parse(path).base), result.stdout);
    if (expected) {
      assert.match(result.stdout, /ERR_ASSERTION/);
      assert.match(result.stdout, /# fail 2\b/);
    } else assert.match(result.stdout, /# pass 2\b/);
  };
  const plan = reported(await impact(pricing), "test").sort();
  assert.deepEqual(plan, [api, ui]);
  run(plan, 0);
  put(pricing, current.replace("* 2", "* 3"));
  const broken = await impact(pricing);
  assert.deepEqual(reported(broken, "test").sort(), plan);
  assert.match(
    broken,
    /scope packages\/core\/pricing.mjs owner @shop\/platform/,
  );
  assert.match(
    broken,
    /test packages\/api\/invoice.test.mjs .* owner @shop\/service/,
  );
  assert.match(
    broken,
    /test packages\/web\/cart.test.mjs .* owner @shop\/qa,@cart/,
  );
  assert.doesNotMatch(broken, /@default|@lower-priority|@fallback|partial/);
  assert.match(
    broken,
    /related packages\/web\/cart.mjs .* owner @shop\/frontend/,
  );
  run(plan, 1);
  put(pricing, current);
  run(plan, 0);
  put("packages/api/large.mjs", " ".repeat(192 * 1024 + 1));
  assert.match(await impact(pricing), /partial/);
});

const cost = (s: string) => Buffer.byteLength(JSON.stringify(s));
const denied = /excluded|credentials|FORBIDDEN/;
function measure(chosen: string[], required: string[]) {
  const unique = new Set(chosen);
  const hits = required.filter((p) => unique.has(p)).length;
  return {
    selected: unique.size,
    hits,
    precision: hits / unique.size,
    recall: hits / required.length,
  };
}

test("F292 labeled context selection vs search_text, same JSON input budget per task", async (t) => {
  const { root, put, impact } = workspace(t, true);
  const budget = 768;
  const downstream = [cart, invoice, api, ui];
  const labels = [
    {
      seed: pricing,
      literalHits: 3,
      required: [pricing, round, scale, ...downstream],
    },
    {
      seed: round,
      literalHits: 2,
      required: [round, scale, pricing, ...downstream],
    },
    { seed: cart, literalHits: 2, required: [cart, ui, pricing, round, scale] },
    {
      seed: invoice,
      literalHits: 2,
      required: [invoice, api, pricing, round, scale],
    },
  ];
  for (const { seed, required, literalHits } of labels) {
    // Rank the seed first, discard excerpts, non-source hits and duplicates.
    // Both inputs pay for the seed within the same byte cap.
    const matches = scan(root, "search_text", { query: parse(seed).name });
    assert.doesNotMatch(matches, denied);
    const baseline = new Set([seed]);
    for (const [, path] of matches.matchAll(/^([^:\n]+):\d+: /gm))
      if (
        path.endsWith(".mjs") &&
        cost([...baseline, path].join("\n")) <= budget
      )
        baseline.add(path);
    const plain = [...baseline].join("\n");
    const report = await impact(seed, budget);
    const narrow = await impact(seed, 320);
    assert.ok(cost(plain) <= 320 && cost(narrow) <= 320);
    assert.doesNotMatch(narrow, denied);
    assert.match(narrow, /partial/);
    assert.deepEqual(
      reported(narrow, "test").sort(),
      required.filter((p) => p === api || p === ui).sort(),
    );
    assert.doesNotMatch(report, denied);
    assert.ok(cost(plain) <= budget && cost(report) <= budget);
    const search = measure([...baseline], required);
    assert.equal(
      search.hits,
      literalHits,
      "verify that simple search is working",
    );
    const graph = measure(reported(report), required);
    t.diagnostic(
      JSON.stringify({
        seed,
        budget,
        search: { bytes: cost(plain), ...search },
        graph: { bytes: cost(report), ...graph },
        narrowGraph: {
          budget: 320,
          bytes: cost(narrow),
          ...measure(reported(narrow), required),
        },
      }),
    );
    assert.deepEqual(reported(report).sort(), [...required].sort(), report);
    assert.ok(
      graph.precision >= search.precision && graph.recall > search.recall,
    );
  }
  // Repeat on the same worker after changing imports, policy and owners.
  put(pricing, "import {round} from './math.mjs'; " + formula);
  put("packages/core/math.mjs", "export const round = Math.round");
  put(".dovetailignore", "excluded/\npackages/api/\n");
  put(".github/CODEOWNERS", "* @changed");
  const fresh = await impact(pricing, budget);
  assert.deepEqual(
    reported(fresh).sort(),
    [pricing, "packages/core/math.mjs", cart, ui].sort(),
  );
  assert.match(fresh, /owner @changed/);
  assert.doesNotMatch(fresh, /round.mjs|scale.mjs|invoice|@shop/);
  assert.doesNotMatch(fresh, denied);
});

test("F292 package fallback tests never displace proven input or output dependencies", async (t) => {
  const { put, impact } = workspace(t);
  for (let i = 0; i < 20; i++)
    put("packages/web/other" + i + ".test.mjs", "export {}");
  const report = await impact(pricing, 768);
  assert.match(report, /partial/);
  for (const file of [ui, api, round, scale, cart, invoice])
    assert.ok(reported(report).includes(file), report);
  assert.ok(cost(report) <= 768);
});

test("F292 revision binds unprinted intermediate dependencies, workspace manifests and owner precedence", async (t) => {
  const { root, put } = workspace(t);
  let allowed = true;
  const capture = async (seed: string, bytes = 1024) => {
    let verify: (() => void) | undefined;
    const text = await queryProject(root, "impact", "", {
      paths: [seed],
      bytes,
      authorize: () => allowed,
      bindImpact: (check) => {
        verify = check;
      },
    });
    assert.ok(verify);
    verify();
    return { text, verify };
  };
  const small = await capture(scale, 240);
  assert.match(small.text, /test packages\//);
  assert.doesNotMatch(small.text, /round.mjs/);
  put(round, "export const round = Math.round");
  assert.throws(small.verify, /Impact context changed/);

  const byManifest = await capture("packages/core/package.json");
  assert.match(
    byManifest.text,
    /test packages\/api\/invoice.test.mjs via package test/,
  );
  put("packages/api/package.json", '{"name":"@shop/api"}');
  assert.throws(byManifest.verify, /Impact context changed/);
  unlinkSync(join(root, ".github/CODEOWNERS"));
  const owners = await capture(pricing);
  assert.match(owners.text, /owner @lower-priority/);
  put(".github/CODEOWNERS", rules);
  assert.throws(owners.verify, /Impact context changed/);

  const before = await capture(pricing);
  put(".dovetailignore", "packages/web/");
  assert.throws(before.verify, /Impact context changed/);
  allowed = false;
  assert.throws(before.verify, /Read revoked/);
});

test("F292 local workspace imports resolve static entries and subpaths without selecting sibling clients", async (t) => {
  const { impact, put } = workspace(t);
  put(
    "packages/core/package.json",
    JSON.stringify({
      name: "@shop/core",
      exports: { ".": "./pricing.mjs", "./round": "./round.mjs" },
    }),
  );
  put(
    cart,
    "import {pricing} from '@shop/core'; export const cart = n => pricing(n) + 1",
  );
  const client = await impact(cart);
  assert.deepEqual(
    reported(client).sort(),
    [cart, ui, pricing, round, scale].sort(),
    client,
  );
  put(
    cart,
    "import {round} from '@shop/core/round'; export const cart = round",
  );
  const subpath = await impact(cart);
  assert.deepEqual(
    reported(subpath).sort(),
    [cart, ui, round, scale].sort(),
    subpath,
  );
  put(cart, "import '@shop/core'");
  put(
    "packages/core/package.json",
    '{"name":"@shop/core","main":"pricing.mjs"}',
  );
  assert.deepEqual(
    reported(await impact(cart)).sort(),
    reported(client).sort(),
  );
  put(
    "packages/core/package.json",
    '{"name":"@shop/core","exports":{"import":"./pricing.mjs"}}',
  );
  const ambiguous = await impact(cart);
  assert.match(ambiguous, /partial/);
  assert.doesNotMatch(ambiguous, /pricing.mjs/);
});
