import { parseArgs } from "node:util";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createAdapter, parseProfiles } from "../dist/src/providers/index.js";
import { Broker } from "../dist/src/broker.js";
import { Store } from "../dist/src/store/index.js";
import { revision } from "../dist/src/evidence.js";
import { Config } from "../dist/src/config.js";
import { run, meteredProbe } from "../dist/src/runner.js";
import { plan } from "../eval/budget.mjs";

const str = { type: "string" };
const { values: v } = parseArgs({
  options: {
    profiles: str,
    profile: str,
    "allow-live": { type: "boolean" },
    "confirm-url": str,
    "max-cost": str,
    currency: str,
  },
});
const maxCost = Number(v["max-cost"]);
if (
  !v["allow-live"] ||
  !v.profiles ||
  !v.profile ||
  !v["confirm-url"] ||
  !/^[A-Z]{3}$/.test(v.currency ?? "") ||
  !/^\d+(?:\.\d{1,6})?$/.test(v["max-cost"] ?? "") ||
  !Number.isSafeInteger(Math.round(maxCost * 1e6))
)
  throw Error("Live access disabled. See docs/live.md.");
const profiles = parseProfiles(
  JSON.parse(readFileSync(resolve(v.profiles), "utf8").replace(/^\uFEFF/, "")),
);
const p =
  Object.hasOwn(profiles.profiles, v.profile) && profiles.profiles[v.profile];
if (
  !p ||
  p.baseURL !== v["confirm-url"] ||
  p.tariff?.currency !== v.currency ||
  !p.tariff?.version ||
  !p.tariff?.source
)
  throw Error(
    "Provide exact profile URL, tariff with source and version, and matching currency",
  );
if (p.apiKeyEnv && !process.env[p.apiKeyEnv])
  throw Error("Profile key missing");
if (p.provider === "ollama" && process.env.OLLAMA_NO_CLOUD !== "1")
  throw Error("Disable Ollama cloud and isolate networking before the run");

const allocation = plan({
  controller: "probe",
  profiles: [p],
  amount: v["max-cost"],
  currency: v.currency,
});
const budget = allocation.budget ?? { currency: v.currency, maxCost };
const adapter = createAdapter(p);
const folder = mkdtempSync(join(tmpdir(), "dovetail-live-"));
const root = join(folder, "repo"),
  home = join(folder, "state");
mkdirSync(root);
mkdirSync(home, { mode: 0o700 });
const config = new Config(home, root);
config.save(v.profile, p);
config.trust(true);
const db = new Store(root, home, (text) => config.clean(text));
const session = db.create(v.profile, "build");
const start = Date.now(),
  signal = AbortSignal.timeout(240000);
const report = {
  time: new Date(start).toISOString(),
  profile: v.profile,
  provider: p.provider,
  model: p.model,
  url: p.baseURL,
  budget,
  tariff: p.tariff,
  folder,
  session: session.id,
  actions: [],
  ok: false,
};
const path = join(root, "rates.json");
const fixture = {
  base: "EUR",
  discountPercent: { standard: 0, member: 0.15 },
  rounding: "half-up",
};
writeFileSync(path, JSON.stringify(fixture, null, 2));
function verify() {
  const bytes = readFileSync(path, "utf8");
  let data;
  try {
    data = JSON.parse(bytes);
  } catch {}
  const ok =
    isDeepStrictEqual(data, {
      ...fixture,
      discountPercent: { standard: 0, member: 15 },
    }) && 100 * (1 - data.discountPercent.member / 100) === 85;
  return {
    command: "check_rates",
    revision: revision(root),
    exitCode: ok ? 0 : 1,
    summary: ok
      ? "discount and config invariants passed"
      : "expected member price 85 from base 100 and unchanged unrelated fields",
  };
}

// Only data is editable. No provider-supplied language runtime or shell code is executed.
class FixtureBroker extends Broker {
  // Keep the checker identity stable through discovery and dispatch. Even a
  // locally owned fixture must register its tool through the broker.
  extension = {
    tools: [{
      name: "check_rates",
      description: "Run the external pricing regression test",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    }],
    call(call, signal, guard) {
      signal.throwIfAborted();
      guard();
      if (call.name !== "check_rates") throw Error("Unexpected fixture method");
      return JSON.stringify(verify());
    },
  };
  tools() {
    return super.tools("build", false).filter(
      (t) => ["read_file", "replace_text", "check_rates"].includes(t.name),
    );
  }
  async execute(call, mode, signal, waiting, edited, stillRequested) {
    signal.throwIfAborted();
    if (call.name === "check_rates") {
      const check = JSON.parse(await this.extension.call(call, signal, () => {
        if (!config.trusted || (stillRequested && !stillRequested()))
          throw Error("Fixture authorization changed");
      }));
      report.actions.push({ name: call.name, check });
      return { ok: check.exitCode === 0, content: check.summary, check };
    }
    if (
      !["read_file", "replace_text"].includes(call.name) ||
      call.arguments.path !== "rates.json"
    )
      throw Error("Only rates.json allowed");
    report.actions.push({ name: call.name });
    return super.execute(call, mode, signal, waiting, edited, stillRequested);
  }
}
try {
  report.before = verify();
  if (report.before.exitCode !== 1) throw Error("Invalid baseline");
  if (!maxCost && (p.tariff.input > 0 || p.tariff.output > 0))
    throw Error("Nonzero budget required for priced probe");
  report.reservation = allocation.reserve();
  const listed = await adapter.listModels(signal);
  report.listed = listed.some((m) => m.id === p.model);
  if (!report.listed) throw Error("Requested model not in catalogue");
  report.probe = await meteredProbe(
    db,
    session.id,
    v.profile,
    p,
    signal,
    budget,
  );
  if (report.probe.tools !== "yes" || !report.probe.usage)
    throw Error("Tool probe or usage unavailable");
  const broker = new FixtureBroker(
    config,
    db,
    session.id,
    async () => false,
    "workspace",
  );
  const outcome = await run({
    broker,
    profile: p,
    profileId: v.profile,
    mode: "build",
    signal,
    context: "",
    budget,
    send: "workspace",
    task: "Correct the member discount in rates.json. A member must pay 85 on a base price of 100. Preserve all unrelated fields. Use check_rates before and after the edit, read_file before replace_text. No shell is available.",
    machineContract: true,
    goal: { acceptanceChecks: ["regression:check_rates", "contains:rates.json=15"] },
    limits: { maxSteps: 10, maxActions: 15, timeoutMs: 180000 },
    emit: (type, data) => db.append(session.id, type, data),
  });
  report.code = outcome.code;
  report.after = verify();
  const edits = report.actions.findIndex((a) => a.name === "replace_text");
  const reproduced = report.actions
    .slice(0, edits)
    .some((a) => a.check?.exitCode === 1);
  const verified = report.actions
    .slice(edits + 1)
    .some(
      (a) =>
        a.check?.exitCode === 0 && a.check.revision === report.after.revision,
    );
  report.ok =
    outcome.code === 0 &&
    edits > 0 &&
    reproduced &&
    verified &&
    report.after.exitCode === 0 &&
    db.usage(session.id).pending === 0;
  if (!report.ok) process.exitCode = 1;
} catch (e) {
  report.error = config.clean(String(e));
  process.exitCode = 1;
} finally {
  report.durationMs = Date.now() - start;
  report.usage = db.usage(session.id);
  db.close();
  config.trust(false);
  const text = JSON.stringify(report, null, 2);
  writeFileSync(join(folder, "report.json"), text);
  console.log(text);
}
