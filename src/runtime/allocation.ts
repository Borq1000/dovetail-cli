import type { Specialist } from "./registry.js";

// A coordinator can subdivide a grant, never issue a larger one. Money is
// specified in the selected worker tariff's currency, as in /roster.
export type Allocation = Pick<
  Specialist,
  "maxSteps" | "timeoutMs" | "maxTokens" | "maxCost"
>;

const properties = {
  maxSteps: { type: "integer", minimum: 1, maximum: 100000 },
  timeoutMs: { type: "integer", minimum: 1, maximum: 2147483647 },
  maxTokens: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  maxCost: {
    type: "number",
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER / 1e6,
  },
};
export const allocationSchema = {
  type: "object",
  description:
    "Omit unless the user requested tighter limits. Existing budget always applies. Steps and time per attempt. maxTokens covers cumulative input plus output, including tool schemas, history, retries and consultations, not just generated tokens. Small limits can prevent even the first request. maxCost must cover the worker request reservation.",
  properties,
  additionalProperties: false,
};
export function checkAllocation(value: Allocation) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Object.keys(value).length ||
    Object.keys(value).some((key) => !Object.hasOwn(properties, key))
  )
    throw Error("Invalid task allocation");
  for (const key of Object.keys(properties) as (keyof Allocation)[]) {
    const n = value[key];
    if (n === undefined) continue;
    if (
      !Number.isFinite(n) ||
      (key !== "maxCost" && !Number.isSafeInteger(n)) ||
      n < properties[key].minimum ||
      n > properties[key].maximum
    )
      throw Error("Invalid allocation for " + key);
  }
}

export function allocated(spec: Specialist, limits?: Allocation) {
  if (limits === undefined) return spec;
  checkAllocation(limits);
  const effective = { ...spec };
  for (const key of Object.keys(properties) as (keyof Allocation)[]) {
    const limit = limits[key];
    if (limit !== undefined)
      effective[key] = Math.min(spec[key] ?? limit, limit);
  }
  return effective;
}
