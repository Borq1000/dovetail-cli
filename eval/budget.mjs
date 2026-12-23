// Development controllers share this account even across worktrees and temporary
// CLI homes. Each CLI still meters individual requests against its own strict cap.
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { strictReservation } from "../dist/src/store/ledger.js";

const limit = 20_000_000;
// docs/eval.md, docs/openai-runs.json and docs/openai-live.json
const minimum = 1_251_610 + 43_982 + 34_048;
function micros(value) {
  if (
    typeof value !== "string" ||
    !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(value)
  )
    throw Error("Expected decimal USD with up to six fractional digits");
  const [whole, fraction = ""] = value.split(".");
  return Number(whole + fraction.padEnd(6, "0"));
}
function external(env) {
  const n = micros(env.EVAL_PREVIOUS_AND_PENDING_USD);
  if (n < minimum)
    throw Error(
      "Previous and pending costs below known minimum. See docs/eval-budget.md",
    );
  return n;
}

function account(home, create, operation) {
  const dir = join(home, ".dovetail-eval");
  const file = join(dir, "budget.sqlite");
  if (create) {
    // Neither a failed first initialization nor a missing database is an
    // invitation to reset. Only a genuinely new directory can be initialized.
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  }
  if (!lstatSync(dir).isDirectory() || !lstatSync(file).isFile())
    throw Error("Invalid evaluation budget path");
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE",
    );
    const result = operation(db);
    db.exec("COMMIT");
    return create ? { file, ...result } : result;
  } finally {
    // Closing also rolls back uncommitted changes on errors.
    db.close();
  }
}
export function initialize(home, env) {
  const previous = external(env);
  return account(home, true, (db) => {
    db.exec(`
      PRAGMA user_version=1;
      CREATE TABLE account (
        id INTEGER PRIMARY KEY CHECK(id=1),
        externalMicros INTEGER NOT NULL CHECK(externalMicros>=${minimum}),
        heldMicros INTEGER NOT NULL CHECK(heldMicros BETWEEN 0 AND ${limit})
      ) STRICT;
      CREATE TABLE holds (
        id INTEGER PRIMARY KEY,
        controller TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        micros INTEGER NOT NULL CHECK(micros BETWEEN 1 AND ${limit})
      ) STRICT;
    `);
    db.prepare("INSERT INTO account VALUES (1,?,0)").run(previous);
    return totals(db);
  });
}
function totals(db) {
  const row = db
    .prepare("SELECT externalMicros,heldMicros FROM account WHERE id=1")
    .get();
  if (
    db.prepare("PRAGMA user_version").get().user_version !== 1 ||
    db.prepare("PRAGMA quick_check").get().quick_check !== "ok" ||
    !row ||
    row.externalMicros < minimum ||
    row.heldMicros !==
      db.prepare("SELECT coalesce(sum(micros),0) AS n FROM holds").get().n
  )
    throw Error("Inconsistent evaluation budget ledger");
  return row;
}
export function status(home) {
  return account(home, false, (db) => ({
    ...totals(db),
    holds: db.prepare("SELECT * FROM holds ORDER BY id").all(),
  }));
}
function hold(home, controller, previous, amount) {
  const result = account(home, false, (db) => {
    const { externalMicros, heldMicros } = totals(db);
    if (previous < externalMicros)
      throw Error("Stale EVAL_PREVIOUS_AND_PENDING_USD");
    db.prepare("UPDATE account SET externalMicros=?").run(previous);
    // Persist a higher external figure even when the new batch cannot fit.
    if (previous + heldMicros + amount > limit) return {};
    const { lastInsertRowid: id } = db
      .prepare("INSERT INTO holds VALUES(NULL,?,?,?)")
      .run(controller, new Date().toISOString(), amount);
    db.prepare("UPDATE account SET heldMicros=heldMicros+?").run(amount);
    return { id, micros: amount, ...totals(db) };
  });
  if (!result.id)
    throw Error("Cumulative evaluation budget of USD 20 exceeded");
  return result;
}

export function plan(
  { controller, profiles, runs = 1, amount, currency },
  env = process.env,
) {
  if (
    !["live", "suite-v2", "compare", "probe"].includes(controller) ||
    profiles.length !== (controller === "compare" ? 3 : 1) ||
    (controller !== "live" && runs !== 1)
  )
    throw Error("Invalid evaluation plan");
  if (
    profiles.length === 1 &&
    /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/.test(
      profiles[0].baseURL,
    )
  ) {
    // The probe harness already requires --allow-live and --confirm-url.
    if (
      (controller !== "probe" && env.EVAL_ALLOW_LOCAL !== "yes") ||
      profiles[0].apiKeyEnv
    )
      throw Error(
        "Explicit local opt-in and keyless loopback profile required",
      );
    return { local: true, args: [], reserve() {} };
  }
  if (env.EVAL_ALLOW_PAID !== "yes" || currency !== "USD")
    throw Error("Explicit paid opt-in and USD required");
  const previous = external(env);
  const perRun = micros(amount);
  const total = perRun * runs;
  if (
    !Number.isSafeInteger(runs) ||
    runs <= 0 ||
    !Number.isSafeInteger(total) ||
    total <= 0
  )
    throw Error("Invalid evaluation count or cost cap");
  for (const p of profiles) {
    if (
      p.provider !== "openai" ||
      !["responses", "chat-completions"].includes(p.protocol) ||
      !["https://api.openai.com/v1", "https://api.openai.com/v1/"].includes(
        p.baseURL,
      ) ||
      !p.apiKeyEnv ||
      !env[p.apiKeyEnv]?.trim() ||
      /[\r\n]/.test(env[p.apiKeyEnv]) ||
      p.tariff?.currency !== "USD" ||
      ![
        p.tariff.input,
        p.tariff.output,
        p.tariff.cached ?? p.tariff.input,
        p.tariff.cacheWrite ?? p.tariff.input,
      ].every((rate) => Number.isFinite(rate) && rate > 0)
    )
      throw Error(
        "Only approved OpenAI profiles with a key and positive USD tariff are allowed",
      );
    if (strictReservation(p.tariff, 1, p) > perRun)
      throw Error("Request ceiling exceeds per-run budget");
  }
  return {
    local: false,
    args: ["--max-cost", amount, "--currency", "USD", "--strict-budget"],
    budget: { currency, maxCost: Number(amount), strict: true },
    reserve: (home = userInfo().homedir) =>
      hold(home, controller, previous, total),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , action] = process.argv;
  if (process.argv.length !== 3 || !["init", "status"].includes(action))
    throw Error("node eval/budget.mjs init|status");
  const home = userInfo().homedir;
  console.log(
    JSON.stringify(
      action === "init" ? initialize(home, process.env) : status(home),
      null,
      2,
    ),
  );
}
