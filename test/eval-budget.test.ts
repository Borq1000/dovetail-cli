import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const moduleUrl = new URL("../../eval/budget.mjs", import.meta.url);
const { initialize, status, plan } = await import(moduleUrl.href);
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "eval-budget-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
}
const env = {
  EVAL_ALLOW_PAID: "yes",
  EVAL_PREVIOUS_AND_PENDING_USD: "1.329640",
  FIXTURE_TOKEN: "synthetic",
};
const scope = {
  baseURL: "https://api.openai.com/v1",
  protocol: "responses",
  model: "fixture",
};
const ceiling = {
  ...scope,
  expiresAt: "2099-12-01T00:00:00Z",
  maxRequestMicros: 1,
};
const tariff = {
  currency: "USD",
  source: "fixture",
  version: "1",
  input: 1,
  output: 1,
  ceiling,
};
const profile = {
  ...scope,
  provider: "openai",
  apiKeyEnv: "FIXTURE_TOKEN",
  tariff,
};
const spec = {
  controller: "live",
  profiles: [profile],
  amount: "0.5",
  currency: "USD",
};

test("paid eval requires exact OpenAI scope, positive versioned prices and a valid ceiling for every worker", () => {
  for (const change of [
    { baseURL: scope.baseURL + ".other" },
    { baseURL: "https://api.openai.com@other.invalid/v1" },
    { baseURL: "https://other.invalid/v1" },
    { baseURL: "https://api.openai.com:443/v1" },
    { provider: "custom" },
    { protocol: "ollama" },
    { apiKeyEnv: "MISSING" },
    { tariff: undefined },
    ...[
      { input: 0 },
      { output: 0 },
      { cached: 0 },
      { cacheWrite: 0 },
      { currency: "EUR" },
      { source: " " },
      { version: "" },
      { ceiling: undefined },
      ...[
        { model: "different" },
        { protocol: "different" },
        { baseURL: "https://other.invalid/v1" },
        { expiresAt: "2020-01-01T00:00:00Z" },
        { expiresAt: "2099-02-31T00:00:00Z" },
        { maxRequestMicros: 0 },
        { maxRequestMicros: 500001 },
      ].map((patch) => ({ ceiling: { ...ceiling, ...patch } })),
    ].map((patch) => ({ tariff: { ...tariff, ...patch } })),
  ]) {
    const p = { ...profile, ...change };
    // Test the endpoint allowlist independently from ceiling scope binding.
    if ("baseURL" in change)
      p.tariff = { ...tariff, ceiling: { ...ceiling, baseURL: p.baseURL } };
    assert.throws(() =>
      plan(
        { ...spec, controller: "compare", profiles: [profile, profile, p] },
        env,
      ),
    );
  }
  assert.throws(() => plan(spec, { ...env, EVAL_ALLOW_PAID: "" }));
  assert.throws(() => plan({ ...spec, currency: "EUR" }, env));
  for (const amount of [
    "",
    "0",
    "-1",
    "1e-1",
    "1.0000001",
    " 2",
    "0x1",
    "Infinity",
    "9999999999999999999",
    undefined,
  ])
    assert.throws(() => plan({ ...spec, amount }, env));
  for (const runs of [0, -1, 1.5, Number.MAX_SAFE_INTEGER])
    assert.throws(() => plan({ ...spec, runs }, env));
  for (const previous of [
    "1.251610",
    "1.329639",
    "1.3296401",
    "2e0",
    undefined,
  ])
    assert.throws(() =>
      plan(spec, { ...env, EVAL_PREVIOUS_AND_PENDING_USD: previous }),
    );
});

test("loopback requires opt-in and no credentials, and needs no budget state", (t) => {
  const local = {
    ...profile,
    baseURL: "http://127.0.0.1:8080/v1",
    apiKeyEnv: undefined,
  };
  const options = { controller: "suite-v2", profiles: [local] };
  const localEnv = { EVAL_ALLOW_LOCAL: "yes" };
  assert.throws(() => plan(options, env));
  assert.throws(() =>
    plan(
      { ...options, profiles: [{ ...local, apiKeyEnv: "FIXTURE_TOKEN" }] },
      localEnv,
    ),
  );
  const p = plan(options, localEnv);
  assert.ok(p.local);
  assert.deepEqual(p.args, []);
  assert.equal(p.reserve(fixture(t)), undefined);
});

test("one full hold per batch, comparison or probe session, exact inclusive cap and monotonic external charges", (t) => {
  const home = fixture(t);
  const batch = plan({ ...spec, runs: 6 }, env);
  assert.throws(() => batch.reserve(home));
  initialize(home, env);
  assert.throws(() => initialize(home, env));
  assert.deepEqual(batch.args, [
    "--max-cost",
    "0.5",
    "--currency",
    "USD",
    "--strict-budget",
  ]);
  const receipt = batch.reserve(home);
  assert.equal(receipt.micros, 3_000_000);
  const compare = plan(
    { ...spec, controller: "compare", profiles: [profile, profile, profile] },
    env,
  );
  assert.equal(compare.budget.strict, true);
  compare.reserve(home);
  assert.equal(status(home).heldMicros, 3_500_000);
  const raised = { ...env, EVAL_PREVIOUS_AND_PENDING_USD: "16.499999" };
  assert.throws(() => plan(spec, raised).reserve(home));
  assert.throws(() => plan(spec, env).reserve(home));
  const probe = plan(
    { ...spec, controller: "probe", amount: "0.000001" },
    raised,
  );
  probe.reserve(home);
  assert.throws(() =>
    plan({ ...spec, amount: "0.000001" }, raised).reserve(home),
  );
  assert.equal(status(home).heldMicros, 3_500_001);
  assert.equal(status(home).externalMicros, 16_499_999);
});

test("the approved ceiling is fixed at creation across months and processes", (t) => {
  const home = fixture(t);
  for (const limit of ["70.000001", "-1", "1", "70e0"])
    assert.throws(() =>
      initialize(home, { ...env, EVAL_TOTAL_LIMIT_USD: limit }),
    );
  const account = {
    ...env,
    EVAL_TOTAL_LIMIT_USD: "70",
    EVAL_PREVIOUS_AND_PENDING_USD: "20",
  };
  initialize(home, account);
  plan({ ...spec, amount: "50" }, account).reserve(home);
  assert.equal(status(home).heldMicros, 50_000_000);
  assert.throws(() => plan(spec, account).reserve(home), /USD 70/);
  const original = fixture(t);
  initialize(original, env);
  assert.throws(() => plan(spec, account).reserve(original), /USD 20/);
});

test("legacy ledgers keep their previous charges and fixed USD 20 ceiling", (t) => {
  const home = fixture(t);
  const { file } = initialize(home, env);
  plan({ ...spec, amount: "18.5" }, env).reserve(home);
  const db = new DatabaseSync(file);
  db.exec("ALTER TABLE account DROP COLUMN limitMicros; PRAGMA user_version=1");
  db.close();
  const old = status(home);
  assert.equal(old.limitMicros, 20_000_000);
  assert.equal(old.heldMicros, 18_500_000);
  assert.throws(
    () => plan(spec, { ...env, EVAL_TOTAL_LIMIT_USD: "70" }).reserve(home),
    /USD 20/,
  );
});

test("a missing, truncated or inconsistent ledger never grants a fresh allocation", (t) => {
  const home = fixture(t);
  const { file } = initialize(home, env);
  plan(spec, env).reserve(home);
  const db = new DatabaseSync(file);
  db.exec("DELETE FROM holds");
  db.close();
  assert.throws(() => plan(spec, env).reserve(home));
  truncateSync(file);
  assert.throws(() => plan(spec, env).reserve(home));
  rmSync(file);
  assert.throws(() => plan(spec, env).reserve(home));
  assert.throws(() => initialize(home, env));
});

test("concurrent processes across controllers cannot oversubscribe or release holds on abrupt exit", async (t) => {
  const home = fixture(t);
  const { file } = initialize(home, env);
  const controllers = ["live", "compare", "suite-v2", "probe"];
  const exits = await Promise.all(
    controllers.map(async (controller) => {
      const profiles =
        controller === "compare" ? [profile, profile, profile] : [profile];
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import { plan } from ${JSON.stringify(moduleUrl.href)};
      const instance = plan(${JSON.stringify({ ...spec, controller, profiles, amount: "9" })}, ${JSON.stringify(env)});
      try { instance.reserve(${JSON.stringify(home)}); }
      catch (e) { if (/USD 20/.test(e.message)) process.exit(4); throw e; }
      process.exit(17);`,
        ],
        { windowsHide: true },
      );
      let error = "";
      child.stderr.on("data", (chunk) => (error += chunk));
      const [exit] = await once(child, "close");
      assert.ok(exit === 4 || exit === 17, error);
      return exit;
    }),
  );
  assert.deepEqual(
    exits.sort((a, b) => a - b),
    [4, 4, 17, 17],
  );
  assert.equal(status(home).heldMicros, 18_000_000);
  const interrupted = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec("BEGIN IMMEDIATE; DELETE FROM holds; UPDATE account SET heldMicros=0");
    process.exit(23);`,
    ],
    { windowsHide: true },
  );
  assert.equal(interrupted.status, 23);
  assert.equal(status(home).heldMicros, 18_000_000);
});

test("controllers reject a caller-approved foreign URL before sandbox setup or HTTP, and probe reserves before first fetch", (t) => {
  const home = fixture(t);
  const file = join(home, "profiles.json");
  const marker = join(home, "request");
  const preload = join(home, "offline.mjs");
  writeFileSync(
    preload,
    `
    import os from "node:os";
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { writeFileSync } from "node:fs";
    const home = ${JSON.stringify(home)};
    os.userInfo = () => ({ homedir: home });
    child.spawn = child.spawnSync = child.execFile = child.execFileSync = () => {
      throw Error("No child processes permitted");
    };
    syncBuiltinESMExports();
    globalThis.fetch = () => {
      writeFileSync(${JSON.stringify(marker)}, "mock");
      throw Error("Offline");
    };
  `,
  );
  function configure(baseURL: string) {
    const p = {
      ...profile,
      baseURL,
      tariff: { ...tariff, ceiling: { ...ceiling, baseURL } },
    };
    writeFileSync(
      file,
      JSON.stringify({ version: 1, defaultProfile: "f", profiles: { f: p } }),
    );
  }
  function run(script: string, ...args: string[]) {
    const path = fileURLToPath(new URL("../../" + script, import.meta.url));
    const child = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preload).href, path, ...args],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
        env: {
          ...env,
          EVAL_COST_PER_RUN: "0.5",
          EVAL_CURRENCY: "USD",
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: home,
          TMP: home,
          TMPDIR: home,
        },
      },
    );
    assert.equal(child.status, 1, child.stderr + child.stdout);
    return child;
  }
  function probe(url: string, cap = "0.5") {
    return run(
      "scripts/live.mjs",
      "--allow-live",
      "--profiles",
      file,
      "--profile",
      "f",
      "--confirm-url",
      url,
      "--currency",
      "USD",
      "--max-cost",
      cap,
    );
  }
  const foreign = "https://other.invalid/v1";
  configure(foreign);
  for (const result of [
    run("eval/live.mjs", file, "f", "py-import"),
    run("eval/suite-v2.mjs", "py-import", file, "f"),
    run("eval/compare.mjs", file, "f", "f", "f", foreign, "0.5"),
    probe(foreign),
  ])
    assert.match(result.stderr, /Only approved OpenAI/);
  configure(scope.baseURL);
  initialize(home, env);
  const over = JSON.parse(probe(scope.baseURL, "19").stdout);
  assert.match(over.error, /USD 20/);
  assert.ok(!existsSync(marker));
  const failed = JSON.parse(probe(scope.baseURL).stdout);
  assert.ok(existsSync(marker));
  assert.equal(failed.budget.strict, true);
  assert.equal(failed.reservation.micros, 500_000);
  assert.equal(status(home).heldMicros, 500_000);
  assert.ok(!JSON.stringify(status(home)).includes(env.FIXTURE_TOKEN));
});

test("manual review retains a safety margin, rejects partial and repeated reports", async (t) => {
  const { reviewSuite } = await import(moduleUrl.href);
  const home = fixture(t);
  initialize(home, env);
  const reservation = plan(
    { ...spec, controller: "suite-v2", amount: "4" },
    env,
  ).reserve(home);
  const report = {
    kind: "OpenAI live",
    reservation,
    calls: 2,
    usage: {
      calls: 2,
      httpAttempts: 2,
      tokenReports: 2,
      pending: 0,
      errors: 0,
      unknownOutcomes: 0,
      unpriced: 0,
      retries: 0,
      manualReports: 0,
      inferredHttpAttempts: 0,
      conservativeCharges: 0,
      unclassifiedInput: 0,
      missingTokenReports: { input: 0, output: 0, cacheWrite: 0, cached: 0 },
      byCurrency: { USD: { spentMicros: 800000, reservedMicros: 0 } },
    },
    budget: {
      strict: true,
      currency: "USD",
      maxCost: 4,
      spentMicros: 800000,
      reservedMicros: 0,
      remainingMicros: 3200000,
    },
  };
  for (const change of [
    { pending: 1 },
    { tokenReports: 1 },
    { missingTokenReports: { ...report.usage.missingTokenReports, output: 1 } },
    { unknownOutcomes: 1 },
    { retries: 1 },
  ])
    assert.throws(() =>
      reviewSuite(
        home,
        { ...report, usage: { ...report.usage, ...change } },
        1,
      ),
    );
  assert.throws(() => reviewSuite(home, report, 2));
  assert.throws(() =>
    reviewSuite(
      home,
      {
        ...report,
        reservation: { ...reservation, createdAt: "different receipt" },
      },
      1,
    ),
  );
  assert.equal(status(home).heldMicros, 4000000);
  assert.equal(reviewSuite(home, report, 1).heldMicros, 1600000);
  assert.equal(status(home).reviews[0].original, 4000000);
  assert.throws(() => reviewSuite(home, report, 1));
  assert.equal(status(home).heldMicros, 1600000);
  const { reviewTeam } = await import(moduleUrl.href);
  const team = {
    ...report,
    finished: new Date().toISOString(),
    reservation: plan(
      { ...spec, controller: "team", amount: "4" },
      env,
    ).reserve(home),
  };
  const journal = join(home, "worker.sqlite");
  const db = new DatabaseSync(journal);
  try {
    db.exec(`CREATE TABLE ledger(session,finished,actual,currency,cost,meta);
      INSERT INTO ledger VALUES('root',1,1,'USD',400000,'{"strict":true}'),
                                ('root',NULL,NULL,'USD',400000,'{"strict":true}')`);
    assert.throws(() => reviewTeam(home, team, 2, journal), /Incomplete/);
    db.exec("UPDATE ledger SET finished=1,actual=1");
    assert.throws(() => reviewSuite(home, team, 2), /mismatch/);
    assert.equal(reviewTeam(home, team, 2, journal).heldMicros, 3200000);
    assert.throws(() => reviewTeam(home, team, 2, journal));
  } finally {
    db.close();
  }
});
