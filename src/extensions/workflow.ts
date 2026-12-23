import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { safePath, readChecked } from "../security/path.js";
import { hash } from "../config.js";
import { revision } from "../evidence.js";
import { criteria, evaluate } from "../obligations.js";
import type { Broker } from "../broker.js";
import type { GoalQueue, QueueItem } from "../queue.js";
import { isDeepStrictEqual } from "node:util";
import type { Event, Store } from "../store/index.js";
import { assertGoal, workflowHookDigest } from "./hooks.js";
type Stage = {
  id: string;
  after: string[];
  objective: string;
  checks: string[];
  attempts: number;
  taskId: string;
};
type Workflow = {
  workflowId: string;
  digest: string;
  stages: Stage[];
  event?: string;
  hookDigest?: string;
};
export function plan(text: string, args: string): Stage[] {
  const schema = JSON.parse(text);
  if (
    schema?.version !== 1 ||
    Object.keys(schema).some((k) => !["version", "steps"].includes(k)) ||
    !Array.isArray(schema.steps) ||
    schema.steps.length < 1 ||
    schema.steps.length > 16 ||
    args.length > 1024
  )
    throw Error("Workflow requires 1–16 steps");
  const pending = new Map<string, Stage>();
  for (const step of schema.steps) {
    const { id, after = [], objective, checks, attempts = 1 } = step;
    if (
      Object.keys(step).some(
        (x) => !["id", "after", "objective", "checks", "attempts"].includes(x),
      ) ||
      typeof id !== "string" ||
      !/^[-\w]{1,48}$/.test(id) ||
      pending.has(id) ||
      !Array.isArray(after) ||
      new Set(after).size !== after.length ||
      after.some((x) => typeof x !== "string") ||
      typeof objective !== "string" ||
      !objective.replaceAll("{{args}}", () => args).trim() ||
      !Array.isArray(checks) ||
      !checks.length ||
      checks.some((x) => typeof x !== "string") ||
      !Number.isInteger(attempts) ||
      attempts < 1 ||
      attempts > 3
    )
      throw Error("Invalid workflow stage");
    pending.set(id, {
      id,
      after,
      objective: objective.replaceAll("{{args}}", () => args),
      checks,
      attempts,
      taskId: randomUUID().slice(0, 12),
    });
  }
  const ordered: Stage[] = [];
  while (pending.size) {
    const next = [...pending.values()].find((s) =>
      s.after.every((x) => ordered.some((prev) => prev.id === x)),
    );
    if (!next) throw Error("Unknown or cyclic dependency");
    criteria({
      objective: next.objective,
      acceptanceChecks: next.checks,
      constraints: [],
    });
    ordered.push(next);
    pending.delete(next.id);
  }
  return ordered;
}
const usage =
  "/workflow start project:NAME [args] | on project:NAME EVENT [args] | status [ID] | next ID | run ID | off ID";

function visible(b: Broker) {
  const events = b.db.events(b.id);
  return events.slice(
    Math.max(
      0,
      events.findLastIndex((e) => e.type === "context.reset"),
    ),
  );
}
function plans(events: Event[]) {
  return events
    .filter((e) => e.type === "workflow.plan")
    .map((e) => ({ flow: e.data as Workflow, seq: e.seq }));
}
function readable(b: Broker) {
  if (
    !b.config.trusted ||
    (b.permission === "custom" && b.config.settings.custom?.read !== "allow")
  )
    throw Error("Workflow requires trust and read permission");
}

export function workflowOwner(b: Broker, taskId: string) {
  return plans(visible(b)).find(({ flow }) =>
    flow.stages.some((stage) => stage.taskId === taskId),
  )?.flow.workflowId;
}

// An approved listener lives only in this interactive broker. Never implicitly
// start a model call when opening, forking or switching a session. The matching
// journal event can still be consumed explicitly after a crash.
const listeners = new WeakMap<
  Broker,
  {
    workflowId: string;
    seq: number;
    generation: string;
    event: string;
    hookDigest: string;
  }
>();
function delivery(events: Event[], seq: number, event: string) {
  return events.find(
    (e) =>
      e.seq > seq &&
      e.type === "hook.event" &&
      e.data.event === event &&
      (event !== "PostToolUse" || e.data.status === "ok") &&
      !e.data.blocked &&
      !e.data.recovered &&
      !e.data.aborted,
  );
}
export function takeWorkflowTrigger(b: Broker) {
  const listener = listeners.get(b);
  if (!listener) return;
  const events = b.db.events(b.id, listener.seq);
  if (
    listener.generation !== b.config.trustVersion ||
    listener.hookDigest !== workflowHookDigest(b.db, b.id, listener.event) ||
    events.some((e) => e.type === "context.reset")
  ) {
    listeners.delete(b);
    return;
  }
  if (!delivery(events, listener.seq, listener.event)) {
    listener.seq = events.at(-1)?.seq ?? listener.seq;
    return;
  }
  listeners.delete(b);
  return listener.workflowId;
}

function progress(b: Broker, flow: Workflow, q: GoalQueue, history: Event[]) {
  const { config: c } = b;
  const items = q.list();
  const active = items.find((t) => t.state === "active");
  const completed = new Map<string, number>();
  const unknown = b.db.unknown(b.id).length > 0;
  const waitingFor =
    flow.event &&
    !history.some(
      (e) =>
        e.type === "workflow.trigger" && e.data.workflowId === flow.workflowId,
    )
      ? flow.event
      : undefined;
  let before: string | undefined;
  const stages = flow.stages.map((stage) => {
    const task = items.find((t) => t.id === stage.taskId);
    if (
      task &&
      (task.objective !== stage.objective ||
        !isDeepStrictEqual(task.acceptanceChecks, stage.checks))
    )
      throw Error("Contract changed • " + stage.id);
    // Count actual queue starts. A crash between planning, dispatch and
    // activation costs no attempts. An interrupted active turn costs one.
    const rows = history.filter(
      (e) =>
        (e.type === "task.queue" && e.data.id === stage.taskId) ||
        (e.type === "workflow.dispatch" && e.data.taskId === stage.taskId),
    );
    // Priority changes persist another active row, without a new dispatch.
    const starts = rows.filter(
      (e, i) =>
        e.data.state === "active" && rows[i - 1]?.data.state !== "active",
    );
    const started = starts.length;
    const blockedBy = stage.after.filter((id) => !completed.has(id));
    // Replacing an upstream result cannot validate an older join. Check
    // ordering before constructing any fresh file-only verification.
    const outdated = stage.after.some(
      (id) => (completed.get(id) ?? 0) >= (starts.at(-1)?.seq ?? Infinity),
    );
    const closed = task?.state === "completed";
    if (task && closed && (blockedBy.length || outdated)) task.state = "stale";
    // Another stage may have written a different file. Recheck only pure
    // file predicates, on the very same bytes. Never revive a failed suite,
    // a manual decision or a receipt made stale on the current revision.
    if (
      !blockedBy.length &&
      !outdated &&
      task?.state === "stale" &&
      task.receipt &&
      !unknown
    ) {
      b.db.assertGoalReady(b.id);
      before ??= revision(c.root);
      const prior = task.receipt.evaluation;
      if (
        prior.policy === 2 &&
        prior.revision !== before &&
        prior.artifacts?.length
      ) {
        const check = evaluate(
          { ...task, doneEvidence: [] },
          before,
          () => c.root,
        );
        if (
          !check.missing.length &&
          !check.pending.length &&
          check.criteria.every((test) => "path" in test) &&
          isDeepStrictEqual(check.criteria, prior.criteria) &&
          isDeepStrictEqual(check.artifacts, prior.artifacts)
        ) {
          task.state = "completed";
          task.receipt = {
            attemptId: task.receipt.attemptId,
            verifiedAt: new Date().toISOString(),
            checks: [],
            evaluation: check,
          };
        }
      }
    }
    if (task?.state === "completed") {
      const completion = rows.findLast(
        (e) =>
          e.data.state === "completed" &&
          e.data.receipt?.attemptId === task.receipt?.attemptId,
      );
      if (!completion || !task.receipt || !started || started > stage.attempts)
        throw Error("Invalid workflow receipt • " + stage.id);
      // Combine only observations of a single, still-current revision.
      before ??= task.receipt.evaluation.revision;
      if (before !== task.receipt.evaluation.revision)
        throw Error("Project changed during validation");
      completed.set(stage.id, completion.seq);
    }
    const ready =
      !closed &&
      !waitingFor &&
      !unknown &&
      !blockedBy.length &&
      started < stage.attempts &&
      (!active || active.id === stage.taskId) &&
      (!task ||
        !["completed", "awaiting_confirmation", "cancelled"].includes(
          task.state,
        ));
    return {
      stage,
      task,
      started,
      blockedBy,
      ready,
      ...(waitingFor ? { waitingFor } : {}),
      ...(outdated && closed ? { restartRequired: true } : {}),
    };
  });
  if (before !== undefined && revision(c.root) !== before)
    throw Error("Project changed during validation");
  readable(b);
  return { stages, active };
}

// The store fences writers in other processes. Also exclude a reentrant
// dispatch in the live writer while a stage is awaiting approval or running.
const running = new WeakMap<Store, Set<string>>();
export async function workflowCommand(
  b: Broker,
  arg: string,
  q: GoalQueue,
  start: (item: QueueItem) => Promise<void>,
) {
  if (!arg.trim() || /^status(?:\s|$)/.test(arg.trim()))
    return command(b, arg, q, start);
  const { db, id } = b;
  let busy = running.get(db);
  if (!busy) running.set(db, (busy = new Set()));
  if (busy.has(id)) throw Error("Workflow already running");
  busy.add(id);
  try {
    return await command(b, arg, q, start);
  } finally {
    busy.delete(id);
  }
}
async function command(
  b: Broker,
  arg: string,
  q: GoalQueue,
  start: (item: QueueItem) => Promise<void>,
) {
  const { db, id, config: c } = b;
  const [, op = "status", key = "", tail = ""] =
    arg.trim().match(/^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/) ?? [];
  readable(b);
  const history = visible(b);
  const flows = plans(history);
  const generation = c.trustVersion;
  function verifyAccess() {
    readable(b);
    if (c.trustVersion !== generation || b.id !== id)
      throw Error("Workflow scope changed");
  }
  if (op === "status" && !key)
    return flows.map(({ flow }) => ({
      ...flow,
      ...(flow.event
        ? {
            listening: listeners.get(b)?.workflowId === flow.workflowId,
            cancelled: history.some(
              (e) =>
                e.type === "workflow.off" &&
                e.data.workflowId === flow.workflowId,
            ),
            delivery: history.find(
              (e) =>
                e.type === "workflow.trigger" &&
                e.data.workflowId === flow.workflowId,
            )?.data,
          }
        : {}),
    }));
  if (op === "start" || op === "on")
    return approvePlan(b, op, key, tail, history.at(-1)?.seq ?? 0);
  const found = flows.find(({ flow }) => flow.workflowId === key);
  if (!found || tail || !["status", "next", "run", "off"].includes(op))
    throw Error(usage);
  const { flow, seq } = found;
  if (
    history.some((e) => e.type === "workflow.off" && e.data.workflowId === key)
  )
    throw Error("Workflow listener cancelled");
  if (op === "status") return progress(b, flow, q, history).stages;
  if (op === "off") {
    if (
      !flow.event ||
      history.some(
        (e) => e.type === "workflow.trigger" && e.data.workflowId === key,
      )
    )
      throw Error("Workflow is not listening");
    db.append(id, "workflow.off", { workflowId: key });
    if (listeners.get(b)?.workflowId === key) listeners.delete(b);
    return { workflow: key, listening: false };
  }
  if (
    flow.event &&
    !history.some(
      (e) => e.type === "workflow.trigger" && e.data.workflowId === key,
    )
  ) {
    if (workflowHookDigest(db, id, flow.event) !== flow.hookDigest)
      throw Error("Workflow hook policy changed");
    const hook = delivery(history, seq, flow.event);
    if (!hook) throw Error("Waiting for " + flow.event);
    if (listeners.get(b)?.workflowId === key) listeners.delete(b);
    db.append(id, "workflow.trigger", {
      workflowId: key,
      event: flow.event,
      hookSeq: hook.seq,
      digest: flow.digest,
    });
  }
  return runStages(b, q, start, flow, seq, op === "next", verifyAccess);
}

async function approvePlan(
  b: Broker,
  op: "start" | "on",
  key: string,
  tail: string,
  after: number,
) {
  const { db, id, config: c } = b;
  const generation = c.trustVersion;
  const match = /^(user|project):([\w-]{1,80})$/.exec(key);
  if (!match) throw Error(usage);
  let args = tail;
  let event: string | undefined;
  let hookDigest: string | undefined;
  if (op === "on") {
    if (listeners.has(b))
      throw Error("Another workflow is listening • /workflow off ID");
    const [, name, rest = ""] = tail.match(/^(\S+)(?:\s+([\s\S]+))?$/) ?? [];
    if (
      ![
        "PostCompact",
        "TaskCompleted",
        "PostToolUse",
        "SubagentStop",
        "Stop",
      ].includes(name)
    )
      throw Error(
        "Expected PostCompact, TaskCompleted, PostToolUse, SubagentStop or Stop",
      );
    hookDigest = workflowHookDigest(db, id, name);
    if (!hookDigest) throw Error("Enable a matching rule via /hooks first");
    event = name;
    args = rest;
  }
  const read = () =>
    readChecked(
      match[1] === "user"
        ? join(c.home, "workflows", match[2] + ".json")
        : safePath(c.root, ".agents/workflows/" + match[2] + ".json"),
      32768,
    ).toString();
  const text = read();
  const stages = plan(text, args);
  function checkGoals() {
    for (const stage of stages)
      assertGoal(db, id, {
        objective: stage.objective,
        acceptanceChecks: stage.checks,
      });
  }
  checkGoals();
  const item: Workflow = {
    workflowId: randomUUID().slice(0, 12),
    digest: hash(text),
    stages,
    ...(event ? { event, hookDigest } : {}),
  };
  const preview = JSON.stringify(
    {
      key,
      ...item,
      ...(event
        ? {
            activation:
              "Once at the next matching hook, with approval for each stage",
          }
        : {}),
    },
    null,
    2,
  );
  if (
    Buffer.byteLength(preview) > 65536 ||
    c.clean(preview) !== preview ||
    stages.some((s) =>
      [s.objective, ...s.checks].some((value) => c.clean(value) !== value),
    )
  )
    throw Error("Sensitive or oversized workflow");
  if (!(await b.approve(preview))) throw Error("Workflow declined");
  readable(b);
  if (
    c.trustVersion !== generation ||
    b.id !== id ||
    db.events(id, after).some((e) => e.type === "context.reset")
  )
    throw Error("Workflow scope changed");
  if (
    read() !== text ||
    (event && workflowHookDigest(db, id, event) !== hookDigest)
  )
    throw Error("Workflow changed during approval");
  checkGoals();
  const { seq } = db.append(id, "workflow.plan", item);
  if (event && hookDigest)
    listeners.set(b, {
      workflowId: item.workflowId,
      seq,
      generation,
      event,
      hookDigest,
    });
  return {
    ...item,
    next: (event ? "/workflow run " : "/workflow next ") + item.workflowId,
  };
}

async function runStages(
  b: Broker,
  q: GoalQueue,
  start: (item: QueueItem) => Promise<void>,
  flow: Workflow,
  seq: number,
  single: boolean,
  verifyAccess: () => void,
) {
  const { db, id } = b;
  const key = flow.workflowId;
  // One pass attempts each ready branch at most once. Retrying failed or
  // interrupted work is always an explicit next/run command.
  const tried = new Set<string>();
  function inspect() {
    verifyAccess();
    db.assertGoalReady(id);
    const events = visible(b);
    if (
      !events.some(
        (e) =>
          e.seq === seq &&
          e.type === "workflow.plan" &&
          e.data.workflowId === key,
      )
    )
      throw Error("Workflow scope changed");
    const state = progress(b, flow, q, events);
    if (
      state.active &&
      !flow.stages.some((stage) => stage.taskId === state.active!.id)
    )
      throw Error("Resolve active tasks first");
    return state.stages;
  }
  for (;;) {
    const stages = inspect();
    const pending = stages.filter((x) => x.task?.state !== "completed");
    if (!pending.length)
      return {
        workflow: key,
        status: "completed",
        receipts: stages.map((x) => x.task!.receipt),
      };
    const next = pending.find((x) => x.ready && !tried.has(x.stage.id));
    if (!next) {
      if (single)
        throw Error(
          "Blocked stage " +
            pending[0].stage.id +
            " • inspect /tasks and /workflow status",
        );
      return {
        workflow: key,
        status: "blocked",
        pending: pending.map((x) => ({
          stage: x.stage.id,
          state: x.task?.state,
          started: x.started,
          blockedBy: x.blockedBy,
          restartRequired: x.restartRequired,
        })),
      };
    }
    const { stage } = next;
    const preview = {
      workflow: key,
      ...stage,
      attempt: next.started + 1,
      constraints: next.task?.constraints ?? [],
      resume: next.task?.state,
    };
    if (!(await b.approve("Run stage " + JSON.stringify(preview))))
      throw Error("Stage declined");
    const fresh = inspect().find((x) => x.stage.id === stage.id);
    if (
      !fresh?.ready ||
      fresh.started !== next.started ||
      !isDeepStrictEqual(next.task, fresh.task)
    )
      throw Error("Dependency changed");
    assertGoal(db, id, {
      objective: stage.objective,
      acceptanceChecks: stage.checks,
      constraints: fresh.task?.constraints,
    });
    const task: QueueItem =
      fresh.task ??
      db.append(id, "task.queue", {
        id: stage.taskId,
        objective: stage.objective,
        acceptanceChecks: stage.checks,
        constraints: [],
        state: "queued",
        priority: 0,
      }).data;
    db.append(id, "workflow.dispatch", {
      workflowId: key,
      stage: stage.id,
      taskId: task.id,
      attempt: next.started + 1,
    });
    tried.add(stage.id);
    await start(task);
    if (single)
      return {
        workflow: key,
        stage: stage.id,
        result: q.list().find((t) => t.id === task.id),
      };
  }
}
