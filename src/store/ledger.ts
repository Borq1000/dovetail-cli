import type { Usage, Tariff } from "../providers/types.js";
export type { Usage, Tariff };
// The coordinator may need both a verification request and a final answer.
export const COMPLETION_REQUESTS = 2;
export type AncestorQuota = {
  agentId: string;
  maxTokens?: number;
  maxCost?: number;
};
export interface Attribution {
  strategyRun?: string;
  attemptId?: string;
  taskId?: string;
  teamId?: string;
  agentId?: string;
  goalId?: string;
  role?: string;
  stepId?: string;
  model?: string;
  baseURL?: string;
  protocol?: string;
  probe?: boolean;
}
export type Limit = {
  currency: string;
  maxCost: number;
  strict?: boolean;
  day?: number;
  month?: number;
};

export class BudgetError extends Error {
  readonly code = 4;
}
function validate(n: number) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new BudgetError("Invalid token count or amount");
  return n;
}

// Parse decimal notation without binary float rounding. Round up once, at the end.
function decimal(n: number) {
  if (!Number.isFinite(n) || n < 0) throw new BudgetError("Invalid price");
  const [whole, fraction = ""] = n.toString().split("e")[0]!.split(".");
  const places = fraction.length - Number(n.toString().split("e")[1] ?? 0);
  return [
    BigInt(whole + fraction) * 10n ** BigInt(Math.max(-places, 0)),
    10n ** BigInt(Math.max(places, 0)),
  ] as const;
}
export function cap(limit: Limit) {
  const [n, d] = decimal(limit.maxCost);
  return validate(Number((n * 1000000n) / d));
}
export function price(
  usage: Usage,
  tariff?: Tariff,
  upper = false,
): number | null {
  const { input, output, cached = 0, reasoning = 0, cacheWrite = 0 } = usage;
  for (const n of [input, output, cached, reasoning, cacheWrite]) validate(n);
  if (cached + cacheWrite > input || reasoning > output)
    throw new BudgetError("Inconsistent usage");
  if (!tariff) return null;
  const write = tariff.cacheWrite ?? tariff.input;
  const p = tariff.cached ?? tariff.input;
  const maxInput = Math.max(tariff.input, p, write);
  const [w, dw] = decimal(upper ? maxInput : write);
  const [i, di] = decimal(upper ? maxInput : tariff.input);
  const [c, dc] = decimal(upper ? maxInput : p);
  const [o, do_] = decimal(tariff.output);
  const den = di * dc * do_ * dw;
  const cost =
    BigInt(input - cached - cacheWrite) * i * dc * do_ * dw +
    BigInt(cacheWrite) * w * di * dc * do_ +
    BigInt(cached) * c * di * do_ * dw +
    BigInt(output) * o * di * dc * dw;
  return validate(Number((cost + den - 1n) / den));
}

// Only price unclassified input at the highest rate still compatible with the
// reported totals. Never invent cached tokens in usage or replace an explicit
// zero. Apply this at every settlement: even a non-strict account may later
// activate a strict cap. The sum is rounded exactly once in price().
export function settlement(usage: Usage, tariff?: Tariff) {
  const ordinary = price(usage, tariff);
  if (!tariff) return { cost: ordinary };
  const unknown = usage.input - (usage.cached ?? 0) - (usage.cacheWrite ?? 0);
  const rate = Math.max(
    tariff.input,
    usage.cached === undefined ? (tariff.cached ?? tariff.input) : tariff.input,
    usage.cacheWrite === undefined
      ? (tariff.cacheWrite ?? tariff.input)
      : tariff.input,
  );
  if (!unknown || rate === tariff.input) return { cost: ordinary };
  return {
    cost: price(usage, {
      ...tariff,
      input: rate,
      cached: tariff.cached ?? tariff.input,
      cacheWrite: tariff.cacheWrite ?? tariff.input,
    }),
    unclassifiedInput: unknown,
    unclassifiedRate: rate,
  };
}

// Date.parse normalizes some impossible calendar dates instead of rejecting
// them (for example February 31). A provider ceiling needs a real UTC instant.
export function validCeilingExpiry(value: unknown, now = Date.now()) {
  if (typeof value !== "string") return false;
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  if (!parts) return false;
  const [year, month, day] = parts.slice(1).map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day &&
    Date.parse(value) > now
  );
}

// A local token estimate cannot guarantee an external spending cap. In
// strict mode require a dated, user-attested per-request provider ceiling
// for this deployment. Never derive such a ceiling from an estimated window.
export function strictReservation(
  t: Tariff | undefined,
  estimate: number | null,
  scope: Attribution,
) {
  const b = t?.ceiling;
  if (
    !t?.source?.trim() ||
    !t.version?.trim() ||
    !b ||
    !Number.isSafeInteger(b.maxRequestMicros) ||
    estimate === null ||
    b.maxRequestMicros < estimate ||
    !b.model ||
    b.model !== scope.model ||
    !b.protocol ||
    b.protocol !== scope.protocol ||
    !b.baseURL ||
    b.baseURL !== scope.baseURL ||
    !validCeilingExpiry(b.expiresAt)
  )
    throw new BudgetError(
      "Missing or invalid provider ceiling for strict budget",
    );
  return b.maxRequestMicros;
}
