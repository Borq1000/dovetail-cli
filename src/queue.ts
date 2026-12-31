import { randomUUID } from "node:crypto";
import { revision } from "./evidence.js";
import { criteria, currentReceipt, type Evaluation } from "./obligations.js";
import type { Check, Goal, Outcome } from "./core/index.js";
import type { Event, Store } from "./store/index.js";
import { FailedChecks } from "./store/failed-checks.js";
import { proposalContract, type ProposalMapping } from "./runtime/proposed-goal.js";

export interface QueueItem {
  autonomous?: { idleMs: number };
  id: string;
  objective: string;
  constraints: string[];
  acceptanceChecks: string[];
  priority: number;
  proposal?: { revision: string; mapping: ProposalMapping };
  receipt?: {
    attemptId: string;
    verifiedAt: string;
    approvedAt?: string;
    checks: Check[];
    evaluation: Evaluation;
  };
  state:
    | "stale"
    | "awaiting_confirmation"
    | "queued"
    | "active"
    | "paused"
    | "cancelled"
    | "completed";
}
function required(s: string) {
  const value = s.trim();
  if (!value) throw Error("Expected non-empty task or criterion");
  return value;
}
function editable(item: QueueItem) {
  if (item.state === "cancelled" || item.state === "completed")
    throw Error("Task already closed");
}
export function newTask(
  objective: string,
  constraints: string[] = [],
  acceptanceChecks: string[] = [],
): QueueItem {
  return {
    id: randomUUID().slice(0, 12),
    objective: required(objective),
    constraints: constraints.map(required),
    acceptanceChecks: acceptanceChecks.map(required),
    priority: 0,
    state: "queued",
  };
}
const usage =
  "/tasks add TASK | priority ID N | check ID TEXT | constraint ID TEXT | cancel ID | start ID | done ID";

// On a crash or a failed step commit, the last queue row can predate an
// already accepted instruction. Use the same recovery boundary as /pause.
function recoverConstraints(item: QueueItem, events: Event[], start: number) {
  const { turnId } = events[start];
  const current = events.slice(start + 1).filter((e) => e.turnId === turnId);
  const snapshot = current.findLast(
    (e) => e.type === "goal.updated" && e.data.queueId === item.id,
  );
  if (!snapshot) return;
  const saved = snapshot.data as Goal;
  if (item.constraints.every((v, i) => saved.constraints[i] === v))
    item.constraints = [...saved.constraints];
  // The first user message starts the goal. Later ones in this turn are
  // steering already consumed by the kernel, possibly before its next save.
  for (const msg of current.filter((e) => e.type === "message.user").slice(1))
    if (msg.seq > snapshot.seq) item.constraints.push(msg.data.content);
}

/** Durable, single-writer queue. A profile transfer starts a new visibility scope.
 Stored snapshots are excluded from model context until explicitly selected. */
export class GoalQueue {
  constructor(
    private readonly db: Store,
    private readonly session: string,
    private readonly readable: () => boolean = () => false,
  ) {}
  list(tracked?: ReadonlySet<number>): QueueItem[] {
    const items = new Map<string, QueueItem>();
    const hidden = new Set<string>();
    const events = this.db.events(this.session);
    for (const e of events) {
      if (e.type === "context.reset") items.clear();
      if (e.type !== "task.queue") continue;
      // A newer off-record edit must not appear in the project overview,
      // nor should that overview recommend the superseded tracked version.
      items.set(e.data.id, e.data);
      if (tracked && !tracked.has(e.seq)) hidden.add(e.data.id);
      else hidden.delete(e.data.id);
    }
    for (const id of hidden) items.delete(id);
    // The project overview is limited to tracked queue rows. Never import
    // private session messages or snapshots into that view.
    if (!tracked) {
      for (const item of items.values())
        if (item.state === "active")
          recoverConstraints(
            item,
            events,
            events.findLastIndex(
              (e) => e.type === "task.queue" && e.data.id === item.id,
            ),
          );
    }
    for (const id of this.staleReceipts(items.values(), events))
      items.get(id)!.state = "stale";
    // Map insertion order makes ties FIFO, including after priority changes.
    return [...items.values()].sort((a, b) => b.priority - a.priority);
  }
  /** Check the latest snapshot per task against one live workspace revision.
   * Never persist a temporary loss of access as a change to the task. */
  staleReceipts(
    items: Iterable<QueueItem>,
    events = this.db.events(this.session),
  ) {
    const closed = [...items].filter(
      (item) =>
        item.state === "completed" || item.state === "awaiting_confirmation",
    );
    if (!closed.length) return [];
    let current: string | undefined;
    try {
      current = this.current();
    } catch {
      /* No read access or unknown effects. */
    }
    const verified = new Map<string, number>();
    for (const e of events)
      if (e.type === "goal.updated" && e.data?.attemptId)
        verified.set(e.data.attemptId, e.seq);
    const failures = FailedChecks.from(events);
    return closed
      .filter(
        ({ receipt }) =>
          !currentReceipt(receipt, current) ||
          (!!receipt &&
            failures.after(
              verified.get(receipt.attemptId) ?? 0,
              receipt.checks,
              current,
            ).length > 0),
      )
      .map((item) => item.id);
  }
  private current() {
    if (!this.readable()) throw Error("Read access required for verification");
    this.db.assertGoalReady(this.session);
    return revision(this.db.root);
  }
  previous(id: string): Goal | undefined {
    return this.db.currentGoal(this.session, id);
  }
  active() {
    return this.list().find((t) => t.state === "active");
  }
  next() {
    return this.list().find(
      (t) => t.state === "queued" || t.state === "paused",
    );
  }
  private persist(item: QueueItem, turn?: string): QueueItem {
    criteria(item);
    if (item.state === "completed")
      return this.db.appendCompletion(
        this.session,
        { type: "task.queue", data: item, turn },
        this.readable,
      ).data;
    return this.db.append(this.session, "task.queue", item, turn).data;
  }
  add(
    objective: string,
    constraints: string[] = [],
    acceptanceChecks: string[] = [],
  ) {
    return this.persist(newTask(objective, constraints, acceptanceChecks));
  }
  addAutonomous(objective: string, idleMs: number) {
    return this.persist({ ...newTask(objective), autonomous: { idleMs } });
  }
  addProposal(
    objective: string,
    checks: string[],
    proposal: NonNullable<QueueItem["proposal"]>,
    constraints: string[] = [],
  ): QueueItem {
    const item = { ...newTask(objective, constraints, checks), proposal };
    const { goal } = proposalContract(
      item.objective,
      proposal.mapping,
      item.constraints,
    );
    if (
      JSON.stringify(goal.acceptanceChecks) !== JSON.stringify(item.acceptanceChecks)
    )
      throw Error("Proposal checks changed");
    return this.db.appendProposal(this.session, item, () => {
      if (proposal.revision !== this.current() || !this.readable())
        throw Error("Goal proposal expired • review changes and retry");
    }).data;
  }
  start(id: string, turn?: string) {
    const items = this.list();
    const item = items.find((t) => t.id === id);
    if (!item) throw Error("Unknown task ID");
    editable(item);
    if (items.some((t) => t.state === "active" && t.id !== id))
      throw Error("Another task is active");
    this.db.assertGoalReady(this.session);
    delete item.receipt;
    item.state = "active";
    return this.persist(item, turn);
  }
  /** One durable transition at the user command, even if a provider is still
   * draining. Never let a callback for an earlier start interrupt a retry. */
  interrupt(id: string, turn: string, action: "pause" | "stop") {
    const events = this.db.events(this.session);
    const start = events.findLastIndex(
      (e) =>
        e.type === "context.reset" ||
        (e.type === "task.queue" && e.data.id === id),
    );
    const entry = events[start];
    if (
      !entry ||
      entry.type !== "task.queue" ||
      entry.turnId !== turn ||
      entry.data.state !== "active"
    )
      throw Error("Goal attempt is no longer active");
    const item: QueueItem = entry.data;
    recoverConstraints(item, events, start);
    item.state = action === "pause" ? "paused" : "cancelled";
    return this.persist(item, turn);
  }
  /** The kernel's receipt and terminal event must belong to this start,
   * not an old attempt or a side conversation. Commit evidence with the state. */
  finish(
    id: string,
    outcome: Pick<Outcome, "status" | "goal"> | boolean,
    turn?: string,
  ) {
    const item = this.active();
    if (!item || item.id !== id) throw Error("Task is not active");
    if (
      turn &&
      this.db
        .events(this.session)
        .findLast((e) => e.type === "task.queue" && e.data.id === id)
        ?.turnId !== turn
    )
      throw Error("Goal attempt is no longer active");
    if (outcome === true) throw Error("Completion requires verified evidence");
    if (
      !outcome ||
      !["completed", "awaiting_confirmation"].includes(outcome.status)
    ) {
      const updated =
        outcome &&
        outcome.goal.queueId === id &&
        item.constraints.every((v, i) => outcome.goal.constraints[i] === v)
          ? outcome.goal.constraints
          : item.constraints;
      return this.persist({ ...item, constraints: updated, state: "paused" });
    }
    const events = this.db.events(this.session);
    const start = events.findLastIndex(
      (e) => e.type === "task.queue" && e.data.id === id,
    );
    const current = events.slice(start + 1);
    const last = current.findLast((e) => e.type === "goal.updated");
    const final = current.findLast((e) => e.type === "state.changed");
    const goal = last?.data as Goal | undefined;
    const assessment = goal?.verification;
    if (item.autonomous) {
      const review = current.findLast((e) => e.type === "autonomy.review");
      if (
        !review ||
        !last ||
        !final ||
        review.seq <= last.seq ||
        review.seq >= final.seq ||
        review.turnId !== last.turnId ||
        review.data.accepted !== true ||
        review.data.goalId !== id ||
        review.data.attempt !== goal?.attemptId ||
        review.data.revision !== assessment?.revision
      )
        throw Error(
          "Missing independent review for current autonomous attempt",
        );
    }
    if (
      !last ||
      !goal ||
      !final ||
      final.seq <= last.seq ||
      (turn && (last.turnId !== turn || final.turnId !== turn)) ||
      final.data.state !== outcome.status ||
      !goal.attemptId ||
      goal.attemptId !== outcome.goal.attemptId ||
      goal.queueId !== id ||
      goal.objective !== item.objective ||
      JSON.stringify(goal.acceptanceChecks) !==
        JSON.stringify(item.acceptanceChecks) ||
      item.constraints.some((v, i) => goal.constraints[i] !== v) ||
      !assessment ||
      !assessment.criteria.length ||
      assessment.missing.length ||
      assessment.passed.length + assessment.pending.length !==
        assessment.criteria.length ||
      JSON.stringify(criteria(goal)) !== JSON.stringify(assessment.criteria) ||
      !!assessment.pending.length !==
        (outcome.status === "awaiting_confirmation")
    )
      throw Error(
        "Completion requires verified evidence from the current attempt",
      );
    if (
      !currentReceipt(
        { evaluation: assessment, checks: goal.doneEvidence },
        this.current(),
      ) ||
      FailedChecks.from(current).after(
        last.seq,
        goal.doneEvidence,
        assessment.revision,
      ).length
    )
      return this.persist({ ...item, state: "stale" });
    return this.persist(
      {
        ...item,
        constraints: goal.constraints,
        state: assessment.pending.length
          ? "awaiting_confirmation"
          : "completed",
        receipt: {
          attemptId: goal.attemptId,
          verifiedAt: new Date().toISOString(),
          checks: goal.doneEvidence,
          evaluation: assessment,
        },
      },
      turn,
    );
  }
  approve(id: string, attemptId: string, expectedRevision: string) {
    const item = this.list().find((t) => t.id === id);
    const receipt = item?.receipt;
    if (
      !item ||
      item.state !== "awaiting_confirmation" ||
      !receipt ||
      receipt.attemptId !== attemptId ||
      !receipt.evaluation.pending.length ||
      receipt.evaluation.revision !== expectedRevision ||
      expectedRevision !== this.current()
    )
      throw Error("Manual decision is stale or no longer pending");
    return this.persist({
      ...item,
      state: "completed",
      receipt: { ...receipt, approvedAt: new Date().toISOString() },
    });
  }
  edit(
    id: string,
    objective: string,
    constraints: string[],
    acceptanceChecks: string[],
  ) {
    const item = this.list().find((t) => t.id === id);
    if (!item) throw Error("Unknown task ID");
    editable(item);
    if (item.state === "active") throw Error("Pause before editing");
    return this.persist({
      ...item,
      objective: required(objective),
      proposal: undefined,
      constraints: constraints.map(required),
      acceptanceChecks: acceptanceChecks.map(required),
      state: "queued",
      receipt: undefined,
    });
  }
  command(arg: string): string {
    const text = arg.trim();
    if (!text) return JSON.stringify(this.list(), null, 2);
    const [, op, tail = ""] = text.match(/^(\S+)(?:\s+([\s\S]+))?$/)!;
    if (op === "add") return JSON.stringify(this.add(tail), null, 2);
    const [, id, value = ""] = tail.match(/^(\S+)(?:\s+([\s\S]+))?$/) || [];
    if (!id) throw Error(usage);
    if (op === "start" && !value)
      return JSON.stringify(this.start(id), null, 2);
    const items = this.list();
    const item = items.find((t) => t.id === id);
    if (!item) throw Error("Unknown task ID");
    if (value && !["priority", "constraint", "check"].includes(op))
      throw Error(usage);
    if (op === "done") {
      if (item.state !== "completed")
        throw Error("Completion requires verified evidence");
      return JSON.stringify(item, null, 2);
    }
    editable(item);
    switch (op) {
      case "priority":
        if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
          throw Error("Expected integer priority");
        item.priority = Number(value);
        break;
      case "check":
      case "constraint": {
        const list = op === "check" ? item.acceptanceChecks : item.constraints;
        const addition = required(value);
        if (list.includes(addition)) throw Error("Already present");
        if (item.state === "active") throw Error("Pause before editing");
        list.push(addition);
        delete item.proposal;
        delete item.receipt;
        item.state = "queued";
        break;
      }
      case "pause":
        item.state = "paused";
        break;
      case "cancel":
        item.state = "cancelled";
        break;
      default:
        throw Error(usage);
    }
    return JSON.stringify(this.persist(item), null, 2);
  }
}
