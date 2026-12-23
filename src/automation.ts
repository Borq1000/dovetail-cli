import { randomUUID } from "node:crypto";
import { BudgetError } from "./store/ledger.js";
import { isAbsolute, relative, sep } from "node:path";
import type { ExecEvent, ExecOptions, ExecResult } from "./sdk.js";

export interface TeamJob extends Omit<ExecOptions, "onEvent"> {
  id: string;
  after?: readonly string[];
  /** Trusted host code, synchronous, pure and repeatable. Never supplied by a model. */
  verify: (observation: { answer: string; result: ExecResult }) => boolean;
}
export interface TeamPlan {
  parallelism: number;
  timeoutMs: number;
  maxMicros: number;
  jobs: readonly TeamJob[];
  signal?: AbortSignal;
  onEvent?: (id: string, event: ExecEvent) => void | Promise<void>;
}
export type JobReport = {
  id: string;
  state:
    | "verified"
    | "stale"
    | "unverified"
    | "cancelled"
    | "blocked"
    | "unknown"
    | "skipped";
  result?: ExecResult;
  /** Safe for the scheduler log. No observer exceptions or task contents. */
  reason?:
    | "consent"
    | "cancelled"
    | "dependency"
    | "evidence"
    | "execution"
    | "unknown";
};
export type TeamReport = { id: string; ok: boolean; jobs: JobReport[] };
interface Adapter {
  prepare: (request: ExecOptions) => { root: string; trusted: () => boolean };
  exec: (request: ExecOptions) => Promise<ExecResult>;
  available: number;
}
function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}
function range(n: number, min: number, max: number) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}
function nested(a: string, b: string) {
  const rel = relative(a, b);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

/** Deliberately local orchestration. Only success or failure propagates along edges. */
export async function automate(
  plan: TeamPlan,
  adapter: Adapter,
): Promise<TeamReport> {
  const { parallelism, timeoutMs, maxMicros, signal, onEvent } = plan;
  if (Number.isSafeInteger(maxMicros) && maxMicros > adapter.available)
    throw new BudgetError("Team budget exceeds client budget");
  ensure(
    range(parallelism, 1, 3) &&
      range(timeoutMs, 1, 3600000) &&
      range(maxMicros, 0, adapter.available),
    "Invalid team limits or budget",
  );
  ensure(
    Array.isArray(plan.jobs) && range(plan.jobs.length, 1, 12),
    "Expected 1..12 jobs",
  );
  ensure(!onEvent || typeof onEvent === "function", "Invalid observer");
  const id = randomUUID();
  const timer = AbortSignal.timeout(timeoutMs);
  const team = signal ? AbortSignal.any([signal, timer]) : timer;
  const ids = new Set<string>();
  let remaining = maxMicros;
  // Freeze each plan before the first child can emit events. Do not retain options
  // or arrays supplied by a caller that can change a future job during a callback.
  const jobs = plan.jobs.map((spec: TeamJob) => {
    const { id, verify, signal: stop, after = [], ...input } = spec;
    ensure(
      typeof id === "string" &&
        /^[a-zA-Z][\w-]{0,40}$/.test(id) &&
        !ids.has(id),
      "Invalid or repeated job ID",
    );
    ids.add(id);
    ensure(typeof verify === "function", "Independent verifier required");
    ensure(
      Array.isArray(after) &&
        after.length <= 11 &&
        new Set(after).size === after.length,
      "Invalid dependencies",
    );
    const request: ExecOptions = structuredClone(input);
    const permission = request.permissions ?? "read-only";
    if (request.mode === "build") {
      ensure(
        permission === "workspace" || permission === "accept-edits",
        "Explicit build permissions required",
      );
      ensure(
        (request.profile ?? "demo") === "demo" || request.checks?.length,
        "Build checks required",
      );
    } else
      ensure(
        permission === "read-only",
        "Non-build jobs require read-only permissions",
      );
    const approved = adapter.prepare(request);
    ensure(approved.trusted(), "Untrusted team project");
    const cap = request.consent?.maxMicros ?? 0;
    if (!range(cap, 0, remaining))
      throw new BudgetError("Team budget exhausted");
    remaining -= cap;
    return {
      id,
      after: [...after] as string[],
      request,
      verify,
      ...approved,
      signal: stop ? AbortSignal.any([team, stop]) : team,
      answer: "",
      report: undefined as JobReport | undefined,
    };
  });
  type Job = (typeof jobs)[number];
  const find = (name: string) => {
    const job = jobs.find((j) => j.id === name);
    if (!job) throw Error("Unknown dependency");
    return job;
  };
  const ordered = new Set<Job>();
  function visit(job: Job, stack = new Set<Job>()) {
    if (ordered.has(job)) return;
    ensure(!stack.has(job), "Dependency cycle");
    stack.add(job);
    for (const name of job.after) visit(find(name), stack);
    stack.delete(job);
    ordered.add(job);
  }
  for (const job of jobs) {
    visit(job);
    for (const other of jobs) {
      if (job === other) continue;
      ensure(
        job.root === other.root || !nested(job.root, other.root),
        "Overlapping projects",
      );
      ensure(
        job.root !== other.root || job.request.task !== other.request.task,
        "Duplicate work in project",
      );
    }
  }
  const successful = (name: string) => find(name).report?.state === "verified";
  function authorized(j: Job) {
    try {
      return j.trusted();
    } catch {
      // Deleted, replaced or expired profiles invalidate the original grant.
      return false;
    }
  }
  function failure(j: Job, result: ExecResult): JobReport["reason"] {
    if (j.signal.aborted) return "cancelled";
    if (!j.after.every(successful)) return "dependency";
    if (!authorized(j)) return "consent";
    try {
      const verify = j.verify;
      const verdict: unknown = verify({
        answer: j.answer,
        result: structuredClone(result),
      });
      if (verdict instanceof Promise) void verdict.catch(() => {});
      if (j.signal.aborted) return "cancelled";
      if (!authorized(j)) return "consent";
      if (verdict !== true) return "evidence";
    } catch {
      return "evidence";
    }
  }
  async function run(j: Job): Promise<JobReport> {
    const { id, signal } = j;
    if (signal.aborted) return { id, state: "cancelled", reason: "cancelled" };
    if (!j.after.every(successful))
      return { id, state: "skipped", reason: "dependency" };
    try {
      if (!authorized(j)) return { id, state: "blocked", reason: "consent" };
      const result = await adapter.exec({
        ...j.request,
        signal,
        onEvent(event) {
          if (event.type === "message.assistant")
            j.answer = String(event.data.content);
          return onEvent?.(id, event);
        },
      });
      if (signal.aborted || result.status === "cancelled")
        return { id, state: "cancelled", reason: "cancelled", result };
      if (result.code !== 0)
        return {
          id,
          state: "blocked",
          reason: result.code === 3 ? "consent" : "execution",
          result,
        };
      const reason = failure(j, result);
      if (!reason) return { id, state: "verified", result };
      return {
        id,
        state: reason === "cancelled" ? "cancelled" : "unverified",
        reason,
        result,
      };
    } catch {
      // Do not leak credentials, task content or exceptions from observers.
      // A missing receipt is an indeterminate effect. This scheduler never retries.
      const state = signal.aborted ? "cancelled" : "unknown";
      return { id, state, reason: state };
    }
  }
  for (;;) {
    // Recheck local witnesses after every wave, including before final delivery.
    for (const j of ordered) {
      const r = j.report;
      if (r?.state !== "verified") continue;
      const reason = failure(j, r.result!);
      if (reason) {
        r.reason = reason;
        r.state = reason === "cancelled" ? "cancelled" : "stale";
      }
    }
    const batch: Job[] = [];
    for (const j of ordered) {
      if (j.report || j.after.some((name) => !find(name).report)) continue;
      if (batch.some((other) => other.root === j.root)) continue;
      batch.push(j);
      if (batch.length === parallelism) break;
    }
    if (!batch.length) break;
    const reports = await Promise.all(batch.map(run));
    reports.forEach((r, i) => {
      batch[i].report = r;
    });
  }
  ensure(
    jobs.every((j) => j.report),
    "Incomplete team dispatch",
  );
  return {
    id,
    ok: !team.aborted && jobs.every((j) => successful(j.id)),
    jobs: jobs.map((j) => j.report!),
  };
}
