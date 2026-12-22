export interface Usage {
  input: number;
  output: number;
  cached?: number;
  reasoning?: number;
}
export interface Tariff {
  currency: string;
  input: number;
  output: number;
  cached?: number;
  source?: string;
  version?: string;
}
export interface Limit {
  currency: string;
  maxCost: number;
}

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
  const { input, output, cached = 0, reasoning = 0 } = usage;
  for (const n of [input, output, cached, reasoning]) validate(n);
  if (cached > input || reasoning > output)
    throw new BudgetError("Inconsistent usage");
  if (!tariff) return null;
  const p = tariff.cached ?? tariff.input;
  const [i, di] = decimal(upper ? Math.max(tariff.input, p) : tariff.input);
  const [c, dc] = decimal(upper ? Math.max(tariff.input, p) : p);
  const [o, do_] = decimal(tariff.output);
  const den = di * dc * do_;
  const cost =
    BigInt(input - cached) * i * dc * do_ +
    BigInt(cached) * c * di * do_ +
    BigInt(output) * o * di * dc;
  return validate(Number((cost + den - 1n) / den));
}
