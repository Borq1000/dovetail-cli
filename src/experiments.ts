import type { Check } from "./core/index.js";
import type { QueueItem } from "./queue.js";
import type { Store } from "./store/index.js";

type Observation = Pick<Check, "command" | "revision" | "exitCode"> & {
  event: number;
  previousEvent?: number;
  revisionChanged?: boolean;
  change: string;
};
type Attempt = {
  run: string;
  startedAt: string;
  objective: string;
  hypothesis: string | null;
  outcome: string | null;
  checks: Observation[];
};

/** Reconstruct historical observations only. The queue owns current acceptance.
 * A resumed goal's snapshots also include the previous checks, so count only
 * the original tool events and join charges by turn, never by position. */
export function compareExperiments(
  db: Store,
  session: string,
  goal: QueueItem,
) {
  const runs = new Map<string, Attempt>();
  const previous = new Map<string, Observation>();
  const events = db.events(session);
  const reset = events.findLastIndex((e) => e.type === "context.reset");
  let objective = goal.objective;
  for (const { type, data, turnId, seq, time } of events.slice(reset + 1)) {
    if (type === "task.queue" && data.id === goal.id) {
      if (objective !== data.objective) previous.clear();
      objective = data.objective;
    }
    if (
      type === "runtime.strategy" &&
      data.task === goal.id &&
      data.run === turnId
    ) {
      runs.set(turnId, {
        run: turnId,
        startedAt: time,
        objective,
        hypothesis: data.hypothesis ?? null,
        outcome: null,
        checks: [],
      });
    }
    const attempt = runs.get(turnId);
    if (!attempt) continue;
    if (type === "runtime.strategyEnd" && data.run === turnId)
      attempt.outcome = data.status;
    if (type !== "tool.result" || !data.check) continue;
    const { command, revision, exitCode } = data.check as Check;
    const prior = previous.get(command);
    const status = (code: number) => (code === 0 ? "pass" : "fail");
    const observation = {
      event: seq,
      command,
      revision,
      exitCode,
      previousEvent: prior?.event,
      revisionChanged: prior && prior.revision !== revision,
      change: prior
        ? status(prior.exitCode) + "-to-" + status(exitCode)
        : "baseline",
    };
    previous.set(command, observation);
    attempt.checks.push(observation);
  }
  const charges = new Map(
    db.goalUsage(session, goal.id).map((row) => [row.label, row]),
  );
  return {
    goalId: goal.id,
    objective: goal.objective,
    state: goal.state,
    attempts: [...runs.values()].map((run) => {
      const row = charges.get(run.run);
      if (!row) return { ...run, usage: null };
      const { calls, pending, unpriced, byCurrency } = row;
      return { ...run, usage: { calls, pending, unpriced, byCurrency } };
    }),
  };
}
