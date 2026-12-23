import { isDeepStrictEqual } from "node:util";
import type { Goal } from "../core/index.js";
import { revision } from "../evidence.js";
import { evaluate } from "../obligations.js";
import type { QueueItem } from "../queue.js";
import { FailedChecks } from "./failed-checks.js";
import type { Event, Store } from "./index.js";

export type Completion =
  | { type: "task.queue"; data: QueueItem; turn?: string }
  | {
      type: "state.changed";
      data: Record<string, unknown>;
      turn: string;
      machineContract?: boolean;
    };

// Validate the durable, redacted snapshot. Approval may refer to an older
// attempt than the last goal on screen, even after a process restart.
export function completionEvidence(
  db: Store,
  id: string,
  event: Event,
  canRead: () => boolean,
  machineContract = false,
) {
  function invalid(): never {
    throw Object.assign(
      Error("Missing, changed or repeated task completion evidence"),
      { code: 6 },
    );
  }
  const task: QueueItem | undefined =
    event.type === "task.queue" ? event.data : undefined;
  const receipt = task?.receipt;
  const approved = !!receipt?.approvedAt;
  // A direct exec session can have a large tool transcript. Only the two
  // closing entries and the much smaller hook log are needed in that case.
  const events = db.events(id, task ? 0 : event.seq - 2);
  const scope = events.slice(
    events.findLastIndex((e) => e.type === "context.reset") + 1,
    -1,
  );
  const snapshot = scope.findLast(
    (e) =>
      e.type === "goal.updated" &&
      (!task || e.data.attemptId === receipt?.attemptId),
  );
  if (!snapshot) return invalid();
  const goal = snapshot.data as Goal;
  const { attemptId, verification } = goal;
  if (
    event.data.state !== "completed" ||
    goal.mode !== "build" ||
    !attemptId ||
    !verification?.criteria.length ||
    verification.missing.length ||
    !!verification.pending.length !== approved ||
    (task ? events : db.hookEvents(id)).some(
      (e) =>
        e.type === "hook.event" &&
        e.data.event === "TaskCompleted" &&
        e.data.attemptId === attemptId,
    )
  )
    return invalid();

  if (task) {
    const prior = scope.findLast(
      (e) => e.type === "task.queue" && e.data.id === task.id,
    );
    const previous: QueueItem | undefined = prior?.data;
    const terminal = scope.find(
      (e) => e.type === "state.changed" && e.seq > snapshot.seq,
    );
    if (
      !receipt ||
      !prior ||
      !previous ||
      goal.queueId !== task.id ||
      terminal?.data.state !==
        (approved ? "awaiting_confirmation" : "completed") ||
      (approved ? prior.seq <= terminal.seq : prior.seq >= snapshot.seq) ||
      previous.state !== (approved ? "awaiting_confirmation" : "active") ||
      (approved &&
        !isDeepStrictEqual(
          { ...previous.receipt, approvedAt: receipt.approvedAt },
          receipt,
        )) ||
      goal.objective !== task.objective ||
      !isDeepStrictEqual(goal.acceptanceChecks, task.acceptanceChecks) ||
      !isDeepStrictEqual(goal.constraints, task.constraints) ||
      !isDeepStrictEqual(goal.doneEvidence, receipt.checks) ||
      !isDeepStrictEqual(verification, receipt.evaluation) ||
      FailedChecks.from(scope).after(
        snapshot.seq,
        receipt.checks,
        verification.revision,
      ).length
    )
      return invalid();
  } else if (
    goal.queueId ||
    snapshot.turnId !== event.turnId ||
    snapshot.seq + 1 !== event.seq
  ) {
    // exec emits its final goal immediately before the terminal state.
    return invalid();
  }

  db.assertGoalReady(id);
  if (
    !canRead() ||
    !isDeepStrictEqual(
      evaluate(
        goal,
        verification.revision,
        () => db.root,
        !task && machineContract,
      ),
      verification,
    ) ||
    verification.revision !== revision(db.root) ||
    !canRead()
  )
    return invalid();
  return {
    taskId: task?.id ?? event.turnId,
    attemptId,
    revision: verification.revision,
    kind: approved ? "approved" : "verified",
    evidence: {
      sessionId: id,
      goalSeq: snapshot.seq,
      completionSeq: event.seq,
    },
  };
}
