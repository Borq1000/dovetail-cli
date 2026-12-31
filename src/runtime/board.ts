import { allocationSchema, checkAllocation, type Allocation } from "./allocation.js";
import { assessStrategy } from "./strategy.js";
import { createHash, randomUUID } from "node:crypto";
import { MAX_DEPTH } from "./hierarchy.js";
import {
  compactReport,
  reportPacket,
  type SelfReport,
} from "./worker-report.js";
import type { Event, Store } from "../store/index.js";
import type { Tool } from "../core/index.js";
import type { Call } from "../providers/index.js";
export const MAX_BOARD_ATTEMPTS = 3;
export interface Assignment {
  key: string;
  agent: string;
  objective: string;
  after: string[];
  paths: string[];
  profile?: string;
  allocation?: Allocation;
}
export type Report = {
  ok: boolean;
  summary: string;
  paths: string[];
  checks: unknown[];
  actions?: { name: string; ok: number; failed: number }[];
  evidence?: {
    revision: string;
    passed: number;
    pending: number;
    missing: number;
  };
  selfReport?: SelfReport;
  risk?: string;
  truncated?: boolean;
};
export type Job = Assignment & {
  // Supplied by the coordinator, never by model arguments.
  goalId?: string;
  // Consultations are leases owned by a live attempt. They can never be
  // claimed, retried or scheduled as independent assignments.
  parent?: { key: string; attempt: string };
  consultations?: Job[];
  board: string;
  attempt: string;
  tries: number;
  state: "waiting" | "running" | "blocked" | "reported" | "interrupted";
  report?: Report;
  feedback?: string;
  started?: number;
  ended?: number;
};
export type Strategy = "single" | "review" | "team";
export function strategy(
  text: string,
  room: number,
  remainingMicros?: number | null,
): Strategy {
  // Legacy caller without a tariff. Preserve its low-budget guard.
  if (remainingMicros === null || (remainingMicros !== undefined && remainingMicros < 1000))
    return "single";
  return assessStrategy(text,{room}).recommended;
}
function safeOwner(path: string) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 4096 &&
    !/[\\:*?"<>|\x00-\x1f\x7f]/.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          !!part &&
          part.length <= 255 &&
          !/[ .]$|^\.git$|^(?:con|nul|prn|aux|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i.test(
            part,
          ) &&
          !(process.platform === "win32" && /~\d/.test(part)),
      )
  );
}
const identity = (path: string) =>
  process.platform === "win32" ? path.toLowerCase() : path;
export function ownsPath(owners: string[], path: string) {
  if (!safeOwner(path)) return false;
  const actual = identity(path);
  return owners.some(
    (owner) =>
      safeOwner(owner) &&
      (identity(owner) === actual || actual.startsWith(identity(owner) + "/")),
  );
}
function conflicts(a: string[], b: string[]) {
  // Serialize aliases conservatively, but never expand an actual write grant.
  a = a.map((x) => x.normalize("NFC").toLowerCase());
  b = b.map((x) => x.normalize("NFC").toLowerCase());
  return a.some((x) =>
    b.some((y) => x === y || x.startsWith(y + "/") || y.startsWith(x + "/")),
  );
}
function validate(entries: Assignment[]) {
  if (!entries.length || entries.length > 12)
    throw Error("Expected 1..12 assignments");
  const ids = new Map<string, Assignment>(),
    seen = new Set<string>();
  for (const e of entries) {
    if (e.allocation !== undefined) checkAllocation(e.allocation);
    if (!/^[a-zA-Z][\w-]{0,40}$/.test(e.key) || ids.has(e.key))
      throw Error("Duplicate or invalid task ID");
    if (
      !e.objective.trim() ||
      e.objective.length > 4000 ||
      !/^[a-z][a-z0-9_-]{0,62}$/.test(e.agent)
    )
      throw Error("Invalid objective or specialist");
    const key = e.objective
      .normalize("NFKC")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (seen.has(key)) throw Error("Duplicated objective");
    if (!Array.isArray(e.after) || new Set(e.after).size !== e.after.length)
      throw Error("Invalid or duplicate dependency");
    if (
      !Array.isArray(e.paths) ||
      e.paths.length > 32 ||
      e.paths.some((path) => !safeOwner(path)) ||
      new Set(e.paths.map(identity)).size !== e.paths.length
    )
      throw Error("Unsafe ownership path");
    ids.set(e.key, e);
    seen.add(key);
  }
  const done = new Set<string>();
  function visit(key: string, stack: Set<string>) {
    if (stack.has(key)) throw Error("Dependency cycle");
    if (done.has(key)) return;
    const job = ids.get(key);
    if (!job) throw Error("Unknown dependency " + key);
    stack.add(key);
    for (const parent of job.after) visit(parent, stack);
    stack.delete(key);
    done.add(key);
  }
  entries.forEach((e) => visit(e.key, new Set()));
}
/** Read the board in the current visibility scope. Older boards predate
 * goalId. Only the strategy active at creation can identify their owner. */
function boardSnapshot(events: readonly Event[]) {
  const snapshot = events.findLast((x) => x.type === "runtime.board");
  if (!snapshot) return;
  const jobs: Job[] = snapshot.data.jobs;
  const first = jobs[0];
  if (!first || first.goalId)
    return { jobs, version: snapshot.seq, goalId: first?.goalId };
  const created = events.find(
    (e) => e.type === "runtime.board" && e.data.jobs[0]?.board === first.board,
  )!;
  const run = events.findLast(
    (e) =>
      e.seq < created.seq &&
      (e.type === "runtime.strategy" || e.type === "runtime.strategyEnd"),
  );
  const goalId: string | undefined =
    run?.type === "runtime.strategy" ? run.data.task : undefined;
  return { jobs, version: snapshot.seq, goalId };
}
export class Board {
  private jobs: Job[] = [];
  private version = 0;
  constructor(
    private db: Store,
    private session: string,
    private onSaved?: (jobs: readonly Job[], seq: number) => void,
  ) {
    const snapshot = boardSnapshot(db.runtimeEvents(session));
    if (snapshot) {
      this.version = snapshot.version;
      this.jobs = snapshot.jobs;
      for (const job of this.jobs) {
        if (snapshot.goalId) job.goalId = snapshot.goalId;
        for (const child of job.consultations ?? [])
          if (child.state === "running") child.state = "interrupted";
        if (job.state === "running") job.state = "interrupted";
        if (job.state === "waiting" && job.tries >= MAX_BOARD_ATTEMPTS) {
          job.state = "blocked";
          job.feedback = "Attempt limit reached";
        }
      }
    }
  }
  list() {
    return structuredClone(this.jobs);
  }
  pendingFor(goalId?: string) {
    return (
      !!goalId &&
      this.jobs.some((j) => j.goalId === goalId && j.state !== "reported")
    );
  }
  private save(next: Job[], requireOpen = true, commandId?: string) {
    const event = this.db.saveBoard(
      this.session,
      this.version,
      next,
      requireOpen ? next[0]?.goalId : undefined,
      commandId,
    );
    this.version = event.seq;
    this.jobs = event.data.jobs;
    this.onSaved?.(this.jobs, this.version);
  }
  plan(entries: Assignment[], goalId?: string, commandId?: string) {
    if (this.jobs.some((x) => x.state !== "reported"))
      throw Error("Finish or explicitly discard the existing board");
    validate(entries);
    const board = randomUUID();
    this.save(
      entries.map((e) => ({
        key: e.key,
        agent: e.agent,
        profile: e.profile,
        ...(e.allocation && { allocation: { ...e.allocation } }),
        objective: e.objective,
        after: e.after,
        paths: [...e.paths],
        board,
        ...(goalId && { goalId }),
        tries: 0,
        state: "waiting",
        attempt: "",
      })),
      true,
      commandId,
    );
  }
  discard() {
    if (this.jobs.some((j) => j.state === "running"))
      throw Error("Active tasks");
    this.save([]);
  }
  claim(
    width: number,
    group: (x: Job) => string | undefined = () => "default",
    capacity?: { remainingMicros: number; requestMicros: (x: Job) => number | null },
  ) {
    if (!Number.isInteger(width) || width < 1 || width > 3)
      throw Error("Expected concurrency from 1 to 3");
    const jobs = this.list();
    if (jobs.some((j) => j.state === "running")) throw Error("Active batch");
    if (jobs.length) validate(jobs);
    const ready = jobs.filter(
      (j) =>
        j.state === "waiting" &&
        j.after.every((dep) =>
          jobs.some((x) => x.key === dep && x.state === "reported"),
        ),
    );
    const result: Job[] = [];
    let remaining = capacity?.remainingMicros ?? Infinity;
    let deferred = false;
    let selectedGroup: string | undefined;
    for (const job of ready) {
      if (result.length === width) break;
      const lane = group(structuredClone(job));
      if (lane === undefined) continue;
      if (result.length && selectedGroup !== lane) continue;
      if (result.some((other) => conflicts(job.paths, other.paths))) continue;
      // Only count compatible, ready workers. Actual charges and concurrent
      // changes to the account are still enforced atomically by Store.reserve.
      if (capacity) {
        const cost = capacity.requestMicros(structuredClone(job));
        if (cost !== null) {
          if (cost > remaining) {
            deferred = true;
            continue;
          }
          remaining -= cost;
        }
      }
      if (job.tries >= MAX_BOARD_ATTEMPTS)
        throw Error("Attempt limit for " + job.key);
      selectedGroup = lane;
      job.state = "running";
      job.attempt = randomUUID();
      job.tries++;
      job.started = Date.now();
      result.push(job);
    }
    if (!result.length && deferred)
      throw Error("Insufficient worker budget after reservations. No attempt consumed. Check /cost before retrying or use a lower-cost profile.");
    if (!result.length) return [];
    this.db.assertResolved();
    this.save(jobs);
    return this.jobs
      .filter((x) => x.state === "running")
      .map((x) => structuredClone(x));
  }
  consult(
    lease: Job,
    agent: string,
    objective: string,
    profile: string,
    depth: number,
  ) {
    if (!Number.isInteger(depth) || depth < 2 || depth > MAX_DEPTH)
      throw Error("Consultation depth exceeded");
    const jobs = this.list();
    const all = jobs.flatMap((job) => [job, ...(job.consultations ?? [])]);
    const active = all.filter((x) => x.state === "running");
    let node = active.find(
      (x) =>
        x.key === lease.key &&
        x.attempt === lease.attempt &&
        x.board === lease.board &&
        x.agent === lease.agent &&
        x.profile === lease.profile,
    );
    if (!node) throw Error("Stale consultation attempt");
    const lineage = new Set<string>();
    while (true) {
      if (lineage.size + 1 >= depth) throw Error("Consultation depth exceeded");
      if (node.agent === agent || lineage.has(node.agent))
        throw Error("Repeated consultation ancestor");
      if (node.profile && node.profile !== profile)
        throw Error("Consultation profile changed");
      lineage.add(node.agent);
      const parent: Job["parent"] = node.parent;
      if (!parent) break;
      node = active.find(
        (x) =>
          x.key === parent.key &&
          x.attempt === parent.attempt &&
          x.board === lease.board,
      );
      if (!node) throw Error("Missing consultation ancestor");
    }
    if (!jobs.includes(node) || active.length !== lineage.size)
      throw Error("Another active assignment");
    if (all.filter((x) => x.parent?.attempt === lease.attempt).length >= 2)
      throw Error("Consultation limit reached");
    const child: Job = {
      board: node.board,
      ...(node.goalId && { goalId: node.goalId }),
      key: "help-" + randomUUID(),
      attempt: randomUUID(),
      parent: { key: lease.key, attempt: lease.attempt },
      agent,
      objective,
      profile,
      after: [],
      paths: [],
      tries: 1,
      started: Date.now(),
      state: "running",
    };
    // Historical consultations consume slots across failed attempts. Neither
    // cancellation nor retry resets the board's overall work limit.
    validate([...all, child]);
    (node.consultations ??= []).push(child);
    this.db.assertResolved();
    this.save(jobs);
    return structuredClone(child);
  }
  finishConsultation(lease: Job, report: Report) {
    const jobs = this.list();
    const children = jobs.flatMap((j) => j.consultations ?? []);
    const child = children.find(
      (x) =>
        x.key === lease.key &&
        x.attempt === lease.attempt &&
        x.board === lease.board &&
        x.agent === lease.agent &&
        x.profile === lease.profile &&
        x.state === "running",
    );
    if (!child) throw Error("Stale consultation attempt");
    if (
      report.paths.length ||
      !report.summary.trim() ||
      typeof report.ok !== "boolean"
    )
      throw Error("Invalid read-only consultation report");
    const ok = this.consultationsPassed(children, child) && report.ok;
    // Read-only consultation results never disclose command lines.
    child.report = compactReport({
      ...report,
      ok,
      checks: [],
      truncated: report.truncated || report.checks.length > 0,
    });
    child.state = ok ? "reported" : "blocked";
    child.ended = Date.now();
    this.save(jobs, ok);
    const saved = this.jobs
      .flatMap((job) => job.consultations ?? [])
      .find((job) => job.attempt === lease.attempt)!;
    return structuredClone(saved.report!);
  }
  private consultationsPassed(children: Job[], parent: Job) {
    const own = children.filter((x) => x.parent?.attempt === parent.attempt);
    if (own.some((x) => x.state === "running"))
      throw Error("Active consultation");
    return own.every((x) => x.state === "reported");
  }
  report(lease: Job, report: Report) {
    const jobs = this.list();
    const job = jobs.find(
      (j) =>
        j.board === lease.board &&
        j.agent === lease.agent &&
        j.profile === lease.profile &&
        j.key === lease.key &&
        j.attempt === lease.attempt &&
        j.state === "running",
    );
    if (!job) throw Error("Stale attempt");
    if (!this.consultationsPassed(job.consultations ?? [], job))
      report = { ...report, ok: false, risk: "Incomplete consultation" };
    if (
      typeof report.ok !== "boolean" ||
      !report.summary.trim() ||
      !Array.isArray(report.paths) ||
      !Array.isArray(report.checks)
    )
      throw Error("Missing report");
    if (report.paths.some((path) => !ownsPath(job.paths, path)))
      throw Error("Report outside task ownership");
    job.report = compactReport(report);
    job.state = report.ok ? "reported" : "blocked";
    job.ended = Date.now();
    this.save(jobs, report.ok);
  }
  retry(key: string, agent: string, feedback: string, commandId?: string) {
    const jobs = this.list();
    if (jobs.some((j) => j.state === "running")) throw Error("Active tasks");
    const job = jobs.find((x) => x.key === key);
    if (!job) throw Error("Unknown assignment. Inspect team_board for task keys.");
    if (job.tries >= MAX_BOARD_ATTEMPTS)
      throw Error("Assignment attempt limit reached. Do not retry this assignment. Report the blocker and preserve available drafts.");
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(agent))
      throw Error("Invalid specialist name");
    if (!feedback.trim() || feedback.length > 2000)
      throw Error("Feedback must contain 1 to 2000 characters");
    if (job.agent !== agent) delete job.profile;
    job.agent = agent;
    job.feedback = feedback;
    const stale = new Set([key]);
    for (let i = 0; i < jobs.length; i++)
      for (const child of jobs)
        if (child.after.some((x) => stale.has(x))) stale.add(child.key);
    for (const item of jobs)
      if (stale.has(item.key)) {
        // Reworking a parent must not make an exhausted downstream lease
        // runnable. A blocked descendant leaves independent branches usable.
        item.state = item.tries >= MAX_BOARD_ATTEMPTS ? "blocked" : "waiting";
        if (item.state === "blocked")
          item.feedback = "Attempt limit after dependency changed";
        item.attempt = "";
        delete item.started;
        delete item.report;
        delete item.ended;
      }
    this.save(jobs, true, commandId);
  }
}
export type ControlTools = {
  applied?: () => string[];
  pendingAssignments?: () => boolean;
  tools: Tool[];
  call: (call: Call, signal: AbortSignal) => Promise<string>;
};
const word = { type: "string", minLength: 1, maxLength: 64 };
const list = { type: "array", maxItems: 32, items: word };
const instruction = { type: "string", minLength: 1, maxLength: 2000 };
export function commandTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required = Object.keys(properties),
): Tool {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  };
}
export function coordinator(
  board: Board,
  roles: string[],
  policy: Strategy,
  dispatch: (signal: AbortSignal) => Promise<void>,
  roster: readonly { name: string; mode: "plan" | "review" | "build"; profile?: string }[] = [],
  goalId?: string,
  validateAssignment?: (job: Assignment) => void,
  allowAllocations = false,
): ControlTools {
  const recovering = board.pendingFor(goalId);
  // Local call IDs can recur in unrelated turns. A queued goal keeps its
  // namespace when the coordinator is rebuilt after an interruption.
  const commandScope = goalId ?? randomUUID();
  const commandId = (id: string) =>
    createHash("sha256")
      .update(JSON.stringify([commandScope, id]))
      .digest("hex");
  const allowed = new Set(roles);
  const scope = (jobs: Assignment[]) => {
    if (
      policy === "single" ||
      (policy === "review" && jobs.length > 2) ||
      jobs.some((j) => !allowed.has(j.agent))
    )
      throw Error("Assignment outside approved roster or strategy");
  };
  // Only names already visible in the enum, mode and a fixed-route bit.
  // Never publish private prompts, descriptions, budgets or account IDs.
  const routes = roster
    .filter((r) => allowed.has(r.name))
    .map((r) => r.name + "=" + r.mode + (r.profile ? "*" : ""));
  const agent = {
    ...word,
    enum: roles,
    ...(routes.length && {
      description:
        "Only build can write. * means omit profile. " + routes.join(", "),
    }),
  };
  const plan = commandTool(
    "team_plan",
    "Assign distinct independent steps for this objective, then call team_run. Declare exact writable paths for each author. Use a reviewer for independent checks. No implicit root changes. Strategy: " +
      policy,
    {
      assignments: {
        type: "array",
        minItems: 1,
        maxItems: policy === "review" ? 2 : 12,
        items: {
          type: "object",
          properties: {
            key: word,
            agent,
            objective: instruction,
            paths: list,
            after: list,
            profile: word,
            ...(allowAllocations ? { allocation: allocationSchema } : {}),
          },
          required: ["key", "agent", "objective", "paths", "after"],
          additionalProperties: false,
        },
      },
    },
  );
  return {
    pendingAssignments: () => board.pendingFor(goalId),
    tools: [
      plan,
      commandTool(
        "team_run",
        "Execute ready assignments in waves. Returns untrusted findings, never proof of overall completion.",
        {},
      ),
      commandTool("team_board", "Inspect assignments and blockers.", {}),
      commandTool(
        "team_retry",
        "Reassign or return with feedback and invalidate downstream results.",
        { key: word, agent, feedback: instruction },
      ),
    ],
    async call(call, signal) {
      signal.throwIfAborted();
      const { assignments, key, agent, feedback } = call.arguments as Record<
        string,
        any
      >;
      const current = board.list();
      if (call.name !== "team_plan") {
        if (current.some((job) => job.goalId && job.goalId !== goalId))
          throw Error(
            "Board belongs to another goal. Resume its goal or inspect /board",
          );
        scope(current);
      }
      switch (call.name) {
        case "team_plan":
          if (recovering)
            throw Error(
              "Resume the existing assignments via team_board and team_run",
            );
          scope(assignments);
          for (const job of assignments) {
            if (!allowAllocations && job.allocation !== undefined)
              throw Error("Use shared limits. Omit allocation on every assignment.");
            validateAssignment?.(job);
          }
          board.plan(assignments, goalId, commandId(call.id));
          break;
        case "team_retry":
          if (
            recovering &&
            current.some((j) => j.key === key && j.state === "reported")
          )
            throw Error(
              "Already reported. Explicit /board retry required for rework",
            );
          if (!allowed.has(agent))
            throw Error("Specialist outside approved roster");
          const prior = current.find(job=>job.key===key);
          if (prior) validateAssignment?.({...prior, agent, profile: prior.agent === agent ? prior.profile : undefined});
          board.retry(key, agent, feedback, commandId(call.id));
          break;
        case "team_run":
          await dispatch(signal);
          break;
        case "team_board":
          break;
        default:
          throw Error("Unknown team operation");
      }
      signal.throwIfAborted();
      const jobs = board.list();
      scope(jobs);
      return reportPacket(jobs);
    },
  };
}
