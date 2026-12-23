import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { safePath, readChecked } from "../security/path.js";
import { hash } from "../config.js";
import { revision } from "../evidence.js";
import { criteria, evaluate } from "../obligations.js";
import type { Broker } from "../broker.js";
import type { GoalQueue, QueueItem } from "../queue.js";
import { assertGoal } from "./hooks.js";
type Stage = {
  id: string;
  after: string[];
  objective: string;
  checks: string[];
  attempts: number;
  taskId: string;
};
type Workflow = { workflowId: string; digest: string; stages: Stage[] };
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
      after.some((x) => typeof x !== "string") ||
      typeof objective !== "string" ||
      !objective.trim() ||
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
export async function workflowCommand(
  b: Broker,
  arg: string,
  q: GoalQueue,
  start: (item: QueueItem) => Promise<void>,
) {
  const { db, id, config: c } = b;
  const [, op = "status", key = "", args = ""] =
    arg.match(/^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/) ?? [];
  const events = db.events(id);
  const history = events.slice(
    events.findLastIndex((e) => e.type === "context.reset") + 1,
  );
  const flows = history
    .filter((e) => e.type === "workflow.plan")
    .map((e) => e.data as Workflow);
  if (op === "status" && !key) return flows;
  if (op === "start") {
    const match = /^(user|project):([\w-]{1,80})$/.exec(key);
    if (!match) throw Error("/workflow start user:NAME|project:NAME [args]");
    const read = () =>
      readChecked(
        match[1] === "user"
          ? join(c.home, "workflows", match[2] + ".json")
          : safePath(c.root, ".agents/workflows/" + match[2] + ".json"),
        32768,
      ).toString();
    const text = read();
    const stages = plan(text, args);
    for (const stage of stages)
      assertGoal(db, id, {
        objective: stage.objective,
        acceptanceChecks: stage.checks,
      });
    const item: Workflow = {
      workflowId: randomUUID().slice(0, 12),
      digest: hash(text),
      stages,
    };
    if (c.clean(JSON.stringify(item)) !== JSON.stringify(item))
      throw Error("Sensitive workflow");
    if (!(await b.approve(JSON.stringify({ key, ...item }, null, 2))))
      throw Error("Workflow declined");
    if (!c.trusted || read() !== text)
      throw Error("Workflow changed during approval");
    db.append(id, "workflow.plan", item);
    return { ...item, next: "/workflow next " + item.workflowId };
  }
  const flow = flows.find((f) => f.workflowId === key);
  if (!flow || args || !["next", "status"].includes(op))
    throw Error("/workflow status [ID] | next ID | start project:NAME");
  function checked() {
    const items = q.list();
    // A later stage can edit another file. Independently re-evaluate earlier
    // file predicates, but never convert old command or human receipts into
    // current evidence. These records are local to the workflow projection.
    if (
      !items.some(
        (x) =>
          x.state === "stale" &&
          flow!.stages.some((stage) => stage.taskId === x.id),
      )
    )
      return items;
    if (
      !c.trusted ||
      (b.permission === "custom" && c.settings.custom?.read !== "allow") ||
      db.unknown(id).length
    )
      return items;
    const before = revision(c.root);
    for (const item of items) {
      if (
        item.state !== "stale" ||
        !item.receipt ||
        !flow!.stages.some((stage) => stage.taskId === item.id)
      )
        continue;
      const check = evaluate(
        { ...item, doneEvidence: [] },
        before,
        () => c.root,
      );
      if (
        !check.criteria.length ||
        check.missing.length ||
        check.pending.length ||
        check.criteria.some((test) => !("path" in test))
      )
        continue;
      item.state = "completed";
      item.receipt = {
        attemptId: item.receipt.attemptId,
        verifiedAt: new Date().toISOString(),
        checks: [],
        evaluation: check,
      };
    }
    if (!c.trusted || revision(c.root) !== before)
      throw Error("Project changed during validation");
    return items;
  }
  const queue = checked();
  const progress = flow.stages.map((stage) => {
    const task = queue.find((t) => t.id === stage.taskId);
    const started = history.filter(
      (e) => e.type === "workflow.dispatch" && e.data.taskId === stage.taskId,
    ).length;
    return { stage, task, started };
  });
  if (op === "status") return progress;
  if (db.unknown(id).length || q.active())
    throw Error("Resolve active tasks or unknown effects first");
  // Serial execution and conservative invalidation. If a prior stage goes
  // stale after later edits, repeat its checks before reporting completion.
  const next = progress.find((x) => x.task?.state !== "completed");
  if (!next)
    return {
      workflow: key,
      status: "completed",
      receipts: progress.map((x) => x.task!.receipt),
    };
  const { stage, started } = next;
  if (
    next.task?.state === "awaiting_confirmation" ||
    next.task?.state === "cancelled" ||
    started >= stage.attempts
  )
    throw Error(
      "Blocked stage " + stage.id + " • inspect /tasks and /workflow status",
    );
  if (!(await b.approve("Run stage " + JSON.stringify(stage))))
    throw Error("Stage declined");
  if (!c.trusted) throw Error("Trust revoked");
  const fresh = checked();
  if (
    progress
      .slice(0, progress.indexOf(next))
      .some(
        (x) =>
          fresh.find((t) => t.id === x.stage.taskId)?.state !== "completed",
      )
  )
    throw Error("Dependency changed");
  assertGoal(db, id, {
    objective: stage.objective,
    acceptanceChecks: stage.checks,
  });
  const task: QueueItem =
    next.task ??
    db.append(id, "task.queue", {
      id: stage.taskId,
      objective: stage.objective,
      acceptanceChecks: stage.checks,
      constraints: [],
      state: "queued",
      priority: 0,
    }).data;
  if (
    task.objective !== stage.objective ||
    stage.checks.some((c) => !task.acceptanceChecks.includes(c))
  )
    throw Error("Contract changed");
  db.append(id, "workflow.dispatch", {
    workflowId: key,
    stage: stage.id,
    taskId: task.id,
  });
  await start(task);
  return {
    workflow: key,
    stage: stage.id,
    result: q.list().find((t) => t.id === task.id),
  };
}
