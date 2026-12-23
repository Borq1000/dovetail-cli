import type { Store } from "./index.js";
import type { HttpObserver } from "../providers/types.js";

type Kind = "catalogue" | "generation" | "vision" | "probe";
export type HttpReceipt = Parameters<HttpObserver>[0] & {
  kind: Kind;
  model: string;
  charge?: string;
};

// No headers, credentials, response bodies, endpoint URLs or prompt content.
// The attempt ID links a durable intention to an observed HTTP outcome.
// Charge IDs refer to one logical call, including an explicit 429 refusal.
export function observeHttp(
  db: Store,
  session: string,
  kind: Kind,
  model: string,
  charge?: string,
): HttpObserver {
  return (event) => {
    const {
      request,
      number,
      started,
      result,
      time,
      status,
      retryAfterMs,
      failedAt,
      bodyError,
    } = event;
    db.recordHttp(session, {
      kind,
      model,
      charge,
      request,
      number,
      started,
      result,
      time,
      status,
      retryAfterMs,
      failedAt,
      bodyError,
    });
  };
}

export function httpStats(db: Store, id: string) {
  const charges = new Map(
    db.transportCharges(id).map((c) => [String(c.id), c]),
  );
  const attempts = new Map<string, HttpReceipt>();
  for (const { data } of db.transportEvents(id)) {
    attempts.set(data.request + "/" + data.number, data);
  }
  const all = [...attempts.values()];
  const observed = all.filter(
    (a) => a.result !== "intent" && a.result !== "withheld",
  );
  const latest = all.slice(-100).map((a) => {
    const row = a.charge ? charges.get(a.charge) : undefined;
    const rejected = a.status === 429 || a.result === "withheld";
    const state =
      a.result === "intent"
        ? "unconfirmed"
        : a.result === "withheld"
          ? "withheld"
          : a.result !== "headers"
            ? a.result
            : (a.status ?? 0) >= 300
              ? "http-error"
              : a.kind === "catalogue"
                ? "headers"
                : a.bodyError || row?.completed === 0
                  ? "incomplete"
                  : row?.completed === 1
                    ? "completed"
                    : "unconfirmed";
    // Never assign the cost of a successful retry to its refused predecessor.
    return {
      ...a,
      state,
      goalId: row?.goalId ?? null,
      strategyRun: row?.strategyRun ?? null,
      taskId: row?.taskId ?? null,
      teamId: row?.teamId ?? null,
      agentId: row?.agentId ?? null,
      attemptId: row?.attemptId ?? null,
      role: row?.role ?? null,
      costMicros: rejected ? 0 : (row?.cost ?? null),
      reservedMicros: !rejected && row?.finished === null ? row.reserved : null,
      currency: row?.currency ?? null,
    };
  });
  return {
    session: id,
    logicalCalls: new Set(observed.map((a) => a.request)).size,
    httpAttempts: observed.length,
    retries: observed.filter((a) => a.number > 1).length,
    catalogue: observed.filter((a) => a.kind === "catalogue").length,
    probe: observed.filter((a) => a.kind === "probe").length,
    generation: observed.filter((a) => a.kind === "generation").length,
    vision: observed.filter((a) => a.kind === "vision").length,
    withheld: all.filter((a) => a.result === "withheld").length,
    unconfirmed: all.filter((a) => a.result === "intent").length,
    truncated: all.length > latest.length,
    latest,
  };
}
