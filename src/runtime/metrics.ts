import { GoalQueue, type QueueItem } from "../queue.js";
import type { Store } from "../store/index.js";
import type { Strategy } from "./board.js";

type Attempt = {
  id: string;
  strategy: Strategy;
  task?: string;
  durationMs?: number;
  rework: boolean;
  ended: boolean;
};
type Fee = {
  strategyRun?: string;
  main: boolean;
  tokens: number | null;
  cost: number | null;
  currency?: string;
};
type Resolution = { state: string; reopened: boolean };
export function compareStrategies(
  runs: Attempt[],
  fees: Fee[],
  goals: Map<string, Resolution>,
) {
  const first = new Set<string>();
  const repeated = new Set<string>();
  const latest = new Map<string, string>();
  for (const a of runs)
    if (a.task) {
      if (first.has(a.task)) repeated.add(a.id);
      first.add(a.task);
      latest.set(a.task, a.id);
    }
  return (["single", "review", "team"] as const).flatMap((strategy) => {
    const attempts = runs.filter((r) => r.strategy === strategy);
    if (!attempts.length) return [];
    const ids = new Set(attempts.map((r) => r.id));
    const selected = fees.filter(
      (f) => f.strategyRun && ids.has(f.strategyRun),
    );
    const success = attempts.filter(
      (r) =>
        r.ended &&
        r.task &&
        latest.get(r.task) === r.id &&
        goals.get(r.task)?.state === "completed",
    );
    const measurable = attempts.filter((r) => r.task);
    const redone = (r: Attempt) => repeated.has(r.id) || r.rework;
    const known = selected.length && selected.every((f) => f.tokens !== null);
    const sum = (rows: Fee[]) => rows.reduce((n, f) => n + (f.tokens ?? 0), 0);
    const units = new Set(selected.map((f) => f.currency));
    const priced =
      selected.length &&
      units.size === 1 &&
      selected.every((f) => f.currency && f.cost !== null);
    const originals = measurable.filter((r) => !repeated.has(r.id));
    const resolved = measurable.filter(
      (r) =>
        latest.get(r.task!) === r.id &&
        (goals.get(r.task!)?.reopened ||
          goals.get(r.task!)?.state === "completed"),
    );
    return [
      {
        strategy,
        attempts: attempts.length,
        unresolvedAttempts: attempts.filter((r) => !r.ended).length,
        completedGoals: success.length,
        goalAttempts: measurable.length,
        verifiedPerAttempt: measurable.length
          ? success.length / measurable.length
          : null,
        firstAttemptSuccess: originals.length
          ? success.filter((r) => !redone(r)).length / originals.length
          : null,
        reworkRate: attempts.filter(redone).length / attempts.length,
        invalidatedReceiptRate: resolved.length
          ? resolved.filter((r) => goals.get(r.task!)?.reopened).length /
            resolved.length
          : null,
        completedWallMs: attempts.reduce(
          (sum, r) => sum + (r.durationMs ?? 0),
          0,
        ),
        requests: selected.length,
        tokens: known ? sum(selected) : null,
        coordinatorTokens:
          known && strategy !== "single"
            ? sum(selected.filter((f) => f.main))
            : null,
        currency: priced ? selected[0].currency : null,
        estimatedMicrosPerCompletedGoal:
          priced && success.length && attempts.every((r) => !!r.task)
            ? Math.ceil(
                selected.reduce((n, f) => n + f.cost!, 0) / success.length,
              )
            : null,
      },
    ];
  });
}
export function strategies(
  db: Store,
  id: string,
  canRead: () => boolean = () => false,
) {
  const attempts = new Map<string, Attempt>();
  const goals = new Map<string, Resolution>();
  const latest = new Map<string, QueueItem>();
  const scope = new Set<string>();
  for (const e of db.events(id)) {
    const d = e.data;
    if (e.type === "runtime.strategy" && d.run) {
      attempts.set(d.run, {
        strategy: d.chosen,
        id: d.run,
        task: d.task,
        ended: false,
        rework: false,
      });
      scope.add(d.run);
    }
    if (e.type === "runtime.strategyEnd" && attempts.has(d.run))
      Object.assign(attempts.get(d.run)!, {
        durationMs: d.durationMs,
        ended: true,
        rework: d.rework,
      });
    if (e.type === "task.queue") {
      const previous = goals.get(d.id);
      latest.set(d.id, d);
      goals.set(d.id, {
        state: d.state === "completed" && !d.receipt ? "unverified" : d.state,
        reopened:
          !!previous?.reopened ||
          (previous?.state === "completed" && d.state !== "completed"),
      });
    }
  }
  // The log retains the original receipt even after the working tree changes.
  const queue = new GoalQueue(db, id, canRead);
  for (const task of queue.staleReceipts(latest.values())) {
    const goal = goals.get(task)!;
    if (goal.state === "completed") goal.reopened = true;
    goal.state = "stale";
  }
  const fees = db
    .charges(id)
    .filter((f) => f.session === id && scope.has(f.meta?.strategyRun))
    .map((row) => {
      const f = row as typeof row & { cost?: number; currency?: string };
      return {
        strategyRun: f.meta.strategyRun,
        main: f.meta.agentId === "main",
        tokens: f.actual ? f.actual.input + f.actual.output : null,
        cost: f.finished ? (f.cost ?? null) : null,
        currency: f.currency,
      };
    });
  return compareStrategies([...attempts.values()], fees, goals);
}
