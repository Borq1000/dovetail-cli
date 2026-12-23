import { randomUUID } from "node:crypto";
import type { Store } from "../store/index.js";
import type { Tool } from "../core/index.js";
import type { Call } from "../providers/index.js";
export interface Assignment {
  key: string;
  agent: string;
  objective: string;
  after: string[];
  paths: string[];
  profile?: string;
}
export type Report = {
  ok: boolean;
  summary: string;
  paths: string[];
  checks: unknown[];
  risk?: string;
};
export type Job = Assignment & {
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
  if (
    room < 4096 ||
    remainingMicros === null ||
    (remainingMicros !== undefined && remainingMicros < 1000)
  )
    return "single";
  const modules = [
    "backend|бэкенд|серверн",
    "frontend|фронтенд|клиентск",
    "database|баз[ау] данных",
    "docs|документац",
  ].filter((r) => new RegExp(r, "i").test(text)).length;
  const paths = new Set(text.match(/[\w/-]+\.[a-z]{1,5}\b/gi));
  if (
    modules > 1 ||
    ((paths.size > 2 || text.length > 360) &&
      /independent|parallel|параллел|независим/i.test(text))
  )
    return "team";
  if (
    paths.size > 2 ||
    /security|migration|refactor|review|безопас|ревью|миграц|рефактор/i.test(
      text,
    )
  )
    return "review";
  return "single";
}
function conflicts(a: string[], b: string[]) {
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
    if (!/^[a-zA-Z][\w-]{0,40}$/.test(e.key) || ids.has(e.key))
      throw Error("Duplicate or invalid task ID");
    if (!e.objective.trim() || e.objective.length > 4000 || !e.agent)
      throw Error("Invalid objective or specialist");
    const key = e.objective.replace(/\s+/g, " ").trim().toLowerCase();
    if (seen.has(key)) throw Error("Duplicated objective");
    if (
      e.paths.some(
        (x) =>
          !x ||
          x.includes("\\") ||
          x.includes(":") ||
          x.split("/").some((part) => !part || part === "." || part === ".."),
      )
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
export class Board {
  private jobs: Job[] = [];
  private version = 0;
  constructor(
    private db: Store,
    private session: string,
  ) {
    const snapshot = db
      .runtimeEvents(session)
      .findLast((x) => x.type === "runtime.board");
    if (snapshot) {
      this.version = snapshot.seq;
      this.jobs = snapshot.data.jobs;
      for (const job of this.jobs)
        if (job.state === "running") job.state = "interrupted";
    }
  }
  list() {
    return structuredClone(this.jobs);
  }
  private save(next: Job[]) {
    const event = this.db.saveBoard(this.session, this.version, next);
    this.version = event.seq;
    this.jobs = event.data.jobs;
  }
  plan(entries: Assignment[]) {
    if (this.jobs.some((x) => x.state !== "reported"))
      throw Error("Finish or explicitly discard the existing board");
    validate(entries);
    const board = randomUUID();
    this.save(
      entries.map((e) => ({
        key: e.key,
        agent: e.agent,
        profile: e.profile,
        objective: e.objective,
        after: e.after,
        paths: e.paths.map((p) => p.toLowerCase()),
        board,
        tries: 0,
        state: "waiting",
        attempt: "",
      })),
    );
  }
  discard() {
    if (this.jobs.some((j) => j.state === "running"))
      throw Error("Active tasks");
    this.save([]);
  }
  claim(width: number, group: (x: Job) => string = () => "default") {
    if (!Number.isInteger(width) || width < 1 || width > 3)
      throw Error("Expected concurrency from 1 to 3");
    const jobs = this.list();
    if (jobs.some((j) => j.state === "running")) throw Error("Active batch");
    const ready = jobs.filter(
      (j) =>
        j.state === "waiting" &&
        j.after.every((dep) =>
          jobs.some((x) => x.key === dep && x.state === "reported"),
        ),
    );
    const result: Job[] = [];
    for (const job of ready) {
      if (result.length === width) break;
      if (result.length && group(result[0]) !== group(job)) continue;
      if (result.some((other) => conflicts(job.paths, other.paths))) continue;
      if (job.tries >= 3) throw Error("Attempt limit for " + job.key);
      job.state = "running";
      job.attempt = randomUUID();
      job.tries++;
      job.started = Date.now();
      result.push(job);
    }
    if (!result.length) return [];
    this.db.assertResolved();
    this.save(jobs);
    return this.jobs
      .filter((x) => x.state === "running")
      .map((x) => structuredClone(x));
  }
  report(lease: Job, report: Report) {
    const jobs = this.list();
    const job = jobs.find(
      (j) =>
        j.key === lease.key &&
        j.attempt === lease.attempt &&
        j.state === "running",
    );
    if (!job) throw Error("Stale attempt");
    if (!report.summary.trim()) throw Error("Missing report");
    job.report = {
      ...report,
      summary: report.summary.slice(0, 2000),
      paths: report.paths.slice(0, 100),
      checks: report.checks.slice(-12),
    };
    job.state = report.ok ? "reported" : "blocked";
    job.ended = Date.now();
    this.save(jobs);
  }
  retry(key: string, agent: string, feedback: string) {
    const jobs = this.list();
    if (jobs.some((j) => j.state === "running")) throw Error("Active tasks");
    const job = jobs.find((x) => x.key === key);
    if (
      !job ||
      !agent ||
      !feedback.trim() ||
      feedback.length > 2000 ||
      job.tries >= 3
    )
      throw Error("Unknown assignment, invalid feedback or attempt limit");
    job.agent = agent;
    delete job.profile;
    job.feedback = feedback;
    const stale = new Set([key]);
    for (let i = 0; i < jobs.length; i++)
      for (const child of jobs)
        if (child.after.some((x) => stale.has(x))) stale.add(child.key);
    for (const item of jobs)
      if (stale.has(item.key)) {
        item.state = "waiting";
        delete item.report;
        delete item.ended;
      }
    this.save(jobs);
  }
}
export type ControlTools = {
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
): ControlTools {
  const agent = { ...word, enum: roles };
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
          },
          required: ["key", "agent", "objective", "paths", "after"],
          additionalProperties: false,
        },
      },
    },
  );
  return {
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
      switch (call.name) {
        case "team_plan":
          board.plan(assignments);
          break;
        case "team_retry":
          board.retry(key, agent, feedback);
          break;
        case "team_run":
          await dispatch(signal);
          break;
        case "team_board":
          break;
        default:
          throw Error("Unknown team operation");
      }
      return JSON.stringify(
        board
          .list()
          .map(({ key, state, agent, report, after, tries }) => ({
            key,
            state,
            agent,
            after,
            tries,
            report,
          })),
      ).slice(0, 24000);
    },
  };
}
