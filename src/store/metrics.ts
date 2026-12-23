import type { SQLOutputValue } from "node:sqlite";
import type { Usage, Attribution } from "./ledger.js";

type Receipt = Record<string, SQLOutputValue>;
type Meta = Attribution & {
  completed?: boolean;
  firstMs?: number;
  firstTextMs?: number;
  lastTextMs?: number;
  toolOutput?: boolean;
  durationMs?: number;
  retries?: number;
  httpAttempts?: number;
  manual?: boolean;
  rejected?: boolean;
  unclassifiedInput?: number;
};
const numeric = [
  "input",
  "output",
  "cacheWrite",
  "cached",
  "reasoning",
] as const;
const timing = ["firstMs", "firstTextMs", "durationMs"] as const;
function distribution(samples: number[]) {
  const sorted = samples.sort((a, b) => a - b);
  const percentile = (q: number) =>
    sorted[Math.ceil(q * sorted.length) - 1] ?? null;
  return {
    samples: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
  };
}
export type Breakdown =
  | "profile"
  | "model"
  | "session"
  | "agentId"
  | "attemptId"
  | "taskId"
  | "teamId"
  | "strategyRun"
  | "goalId"
  | "role"
  | "day"
  | "month";
export const breakdowns: Breakdown[] = [
  "profile",
  "model",
  "session",
  "agentId",
  "attemptId",
  "taskId",
  "teamId",
  "strategyRun",
  "goalId",
  "role",
  "day",
  "month",
];
class Activity {
  calls = 0;
  httpAttempts = 0;
  retries = 0;
  pending = 0;
  errors = 0;
  unknownOutcomes = 0;
  rejected = 0;
  add(meta: Meta, attempts: number, pending: boolean) {
    this.calls++;
    this.httpAttempts += attempts;
    this.retries += Math.max(0, attempts - 1);
    if (pending) this.pending++;
    if (meta.completed === false) this.errors++;
    if (meta.completed === undefined) this.unknownOutcomes++;
    if (meta.rejected) this.rejected++;
  }
}
class Summary {
  activity = new Activity();
  activityByCurrency: Record<string, Activity> = Object.create(null);
  inferredHttpAttempts = 0;
  unpriced = 0;
  tokenReports = 0;
  manualReports = 0;
  conservativeCharges = 0;
  unclassifiedInput = 0;
  pendingEstimate: Pick<Usage, "input" | "output"> | null = {
    input: 0,
    output: 0,
  };
  missingTokenReports = {
    input: 0,
    output: 0,
    cacheWrite: 0,
    cached: 0,
    reasoning: 0,
  };
  knownTokens: Record<keyof Usage, number | null> = {
    input: null,
    output: null,
    cacheWrite: null,
    cached: null,
    reasoning: null,
  };
  byCurrency: Record<string, { spentMicros: number; reservedMicros: number }> =
    Object.create(null);
  samples = { firstMs: 0, firstTextMs: 0, durationMs: 0 };
  elapsed = { firstMs: 0, firstTextMs: 0, durationMs: 0 };
  distribution: Record<(typeof timing)[number], number[]> = {
    firstMs: [],
    firstTextMs: [],
    durationMs: [],
  };
  spanTokens = 0;
  spanMs = 0;
  spanSamples = 0;
  timedTokens = 0;
  timedDuration = 0;
  add(row: Receipt, meta: Meta) {
    // Historical and third-party adapters only reported retries.
    let attempts: number;
    if (
      typeof meta.httpAttempts === "number" &&
      Number.isSafeInteger(meta.httpAttempts) &&
      meta.httpAttempts >= 0
    )
      attempts = meta.httpAttempts;
    else {
      // An open reservation by itself is not evidence of a dispatch.
      attempts =
        typeof meta.retries === "number" &&
        Number.isSafeInteger(meta.retries) &&
        meta.retries >= 0
          ? 1 + meta.retries
          : row.finished === null && meta.completed === undefined
            ? 0
            : 1;
      this.inferredHttpAttempts += attempts;
    }
    const currency = String(row.currency ?? "[unpriced]");
    const perCurrency = (this.activityByCurrency[currency] ??= new Activity());
    this.activity.add(meta, attempts, row.finished === null);
    perCurrency.add(meta, attempts, row.finished === null);
    if (meta.manual) this.manualReports++;
    if (meta.unclassifiedInput) {
      this.conservativeCharges++;
      this.unclassifiedInput += meta.unclassifiedInput;
    }
    if (row.finished === null) {
      const estimate = row.estimate ? JSON.parse(String(row.estimate)) : null;
      if (!estimate) this.pendingEstimate = null;
      else if (this.pendingEstimate) {
        this.pendingEstimate.input += estimate.input;
        this.pendingEstimate.output += estimate.output;
      }
    }
    if (!row.currency) this.unpriced++;
    else {
      const c = (this.byCurrency[String(row.currency)] ??= {
        spentMicros: 0,
        reservedMicros: 0,
      });
      if (row.finished === null) c.reservedMicros += Number(row.reserved);
      else c.spentMicros += Number(row.cost);
    }
    const actual: Usage | undefined = row.actual
      ? JSON.parse(String(row.actual))
      : undefined;
    if (actual) this.tokenReports++;
    for (const k of numeric) {
      const value = actual?.[k];
      if (value == null) this.missingTokenReports[k]++;
      else this.knownTokens[k] = (this.knownTokens[k] ?? 0) + value;
    }
    // A local refusal has a receipt but no provider latency sample.
    if (!attempts) return;
    for (const k of timing) {
      const value = meta[k];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        this.samples[k]++;
        this.distribution[k].push(value);
        this.elapsed[k] += value;
      }
    }
    if (meta.durationMs && meta.durationMs > 0 && actual && meta.completed) {
      if (
        !meta.toolOutput &&
        !actual.reasoning &&
        meta.firstTextMs !== undefined &&
        meta.lastTextMs !== undefined &&
        meta.firstTextMs >= 0 &&
        meta.lastTextMs > meta.firstTextMs &&
        meta.lastTextMs <= meta.durationMs
      ) {
        this.spanMs += meta.lastTextMs - meta.firstTextMs;
        this.spanTokens += actual.output;
        this.spanSamples++;
      }
      this.timedTokens += actual.output;
      this.timedDuration += meta.durationMs;
    }
  }
  report() {
    const totals = { ...this.knownTokens };
    for (const k of numeric) {
      if (!this.activity.calls) totals[k] = 0;
      else if (this.missingTokenReports[k]) totals[k] = null;
    }
    return {
      ...this.activity,
      inferredHttpAttempts: this.inferredHttpAttempts,
      unpriced: this.unpriced,
      tokenReports: this.tokenReports,
      manualReports: this.manualReports,
      ...totals,
      knownTokens: this.knownTokens,
      missingTokenReports: this.missingTokenReports,
      pendingEstimate: this.pendingEstimate,
      conservativeCharges: this.conservativeCharges,
      unclassifiedInput: this.unclassifiedInput,
      byCurrency: this.byCurrency,
      ...(Object.keys(this.activityByCurrency).length > 1
        ? { activityByCurrency: this.activityByCurrency }
        : {}),
      latencyMs: {
        firstEvent: distribution(this.distribution.firstMs),
        firstVisibleText: distribution(this.distribution.firstTextMs),
        elapsed: distribution(this.distribution.durationMs),
      },
      textSpanSamples: this.spanSamples,
      estimatedOutputPerTextSecond: this.spanMs
        ? (this.spanTokens * 1000) / this.spanMs
        : null,
      meanFirstEventMs: this.samples.firstMs
        ? this.elapsed.firstMs / this.samples.firstMs
        : null,
      meanDurationMs: this.samples.durationMs
        ? this.elapsed.durationMs / this.samples.durationMs
        : null,
      outputPerWallSecond: this.timedDuration
        ? (this.timedTokens * 1000) / this.timedDuration
        : null,
      tokenSource:
        "reported, manually reconciled or zero on refusal. Null means incomplete",
      costSource: "local tariff estimate (micros). Provider balance unknown",
    };
  }
}

export function usageTotals(rows: Iterable<Receipt>) {
  const summary = new Summary();
  for (const row of rows) summary.add(row, JSON.parse(String(row.meta)) ?? {});
  return summary.report();
}
export function usageBreakdown(rows: Iterable<Receipt>, group: Breakdown) {
  if (!breakdowns.includes(group))
    throw Error("Invalid dimension. Use " + breakdowns.join(", "));
  const summaries = new Map<string, Summary>();
  for (const row of rows) {
    const meta: Meta = JSON.parse(String(row.meta)) ?? {};
    const label =
      group === "day" || group === "month"
        ? new Date(Number(row.started))
            .toISOString()
            .slice(0, group === "day" ? 10 : 7)
        : group === "session" || group === "profile"
          ? group === "session" && row.profile === "[forgotten]"
            ? "[forgotten]"
            : String(row[group])
          : (meta[group] ?? "[unattributed]");
    const summary = summaries.get(label) ?? new Summary();
    summary.add(row, meta);
    summaries.set(label, summary);
  }
  return {
    scope: "workspace",
    timezone: "UTC",
    group,
    rows: [...summaries].map(([label, m]) => ({ label, ...m.report() })),
  };
}
