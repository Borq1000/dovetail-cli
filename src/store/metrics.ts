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
class Summary {
  calls = 0;
  httpAttempts = 0;
  retries = 0;
  pending = 0;
  unpriced = 0;
  errors = 0;
  tokenReports = 0;
  totals: Record<keyof Usage, number | null> = {
    input: 0,
    output: 0,
    cacheWrite: 0,
    cached: 0,
    reasoning: 0,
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
    this.calls++;
    // Historical and third-party adapters only reported retries.
    const attempts =
      typeof meta.httpAttempts === "number" &&
      Number.isSafeInteger(meta.httpAttempts) &&
      meta.httpAttempts >= 0
        ? meta.httpAttempts
        : typeof meta.retries === "number" &&
            Number.isSafeInteger(meta.retries) &&
            meta.retries > 0
          ? 1 + meta.retries
          : 1;
    this.httpAttempts += attempts;
    this.retries += Math.max(0, attempts - 1);
    if (meta.completed === false) this.errors++;
    if (row.finished === null) this.pending++;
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
      if (value === undefined) this.totals[k] = null;
      else if (this.totals[k] !== null) this.totals[k] += value;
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
    return {
      calls: this.calls,
      httpAttempts: this.httpAttempts,
      retries: this.retries,
      errors: this.errors,
      pending: this.pending,
      unpriced: this.unpriced,
      tokenReports: this.tokenReports,
      ...this.totals,
      byCurrency: this.byCurrency,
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
      tokenSource: "reported or manually reconciled; null means incomplete",
      costSource:
        "calculated from local tariff (micros); provider balance unknown",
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
