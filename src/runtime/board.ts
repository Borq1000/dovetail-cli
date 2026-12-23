import { randomUUID } from "node:crypto";
import { MAX_DEPTH } from "./hierarchy.js";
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
  truncated?: boolean;
};
export type Job = Assignment & {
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
      for (const job of this.jobs) {
        for (const child of job.consultations ?? [])
          if (child.state === "running") child.state = "interrupted";
        if (job.state === "running") job.state = "interrupted";
        if (job.state === "waiting" && job.tries >= 3) {
          job.state = "blocked";
          job.feedback = "Attempt limit reached";
        }
      }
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
        paths: [...e.paths],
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
    if (jobs.length) validate(jobs);
    const ready = jobs.filter(
      (j) =>
        j.state === "waiting" &&
        j.after.every((dep) =>
          jobs.some((x) => x.key === dep && x.state === "reported"),
        ),
    );
    const result: Job[] = [];
    let selectedGroup: string | undefined;
    for (const job of ready) {
      if (result.length === width) break;
      const lane = group(structuredClone(job));
      if (result.length && selectedGroup !== lane) continue;
      if (result.some((other) => conflicts(job.paths, other.paths))) continue;
      if (job.tries >= 3) throw Error("Attempt limit for " + job.key);
      selectedGroup = lane;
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
    child.report = {
      ok,
      summary: report.summary.slice(0, 1600),
      checks: [],
      paths: [],
    };
    child.state = ok ? "reported" : "blocked";
    child.ended = Date.now();
    this.save(jobs);
    return structuredClone(child.report);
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
    // Only the compact, visible evidence fields belong in another worker's
    // context. A reported command is a reference, never a proof of success.
    const checks: unknown[] = [];
    for (const raw of report.checks.slice(-12)) {
      if (!raw || typeof raw !== "object") continue;
      const { command, exitCode, revision } = raw as Record<string, unknown>;
      if (
        typeof command !== "string" ||
        command.length > 1024 ||
        !Number.isSafeInteger(exitCode)
      )
        continue;
      checks.push({
        command,
        exitCode,
        ...(typeof revision === "string" && revision.length <= 128
          ? { revision }
          : {}),
      });
    }
    const paths = report.paths.slice(0, 100);
    while (paths.length && JSON.stringify(paths).length > 4096) paths.pop();
    const risk = report.risk?.slice(0, 512);
    job.report = {
      ok: report.ok,
      summary: report.summary.slice(0, 2000),
      paths,
      checks,
      ...(risk ? { risk } : {}),
      ...(report.truncated ||
      paths.length !== report.paths.length ||
      checks.length !== report.checks.length ||
      report.summary.length > 2000 ||
      risk !== report.risk
        ? { truncated: true }
        : {}),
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
      !/^[a-z][a-z0-9_-]{0,62}$/.test(agent) ||
      !feedback.trim() ||
      feedback.length > 2000 ||
      job.tries >= 3
    )
      throw Error("Unknown assignment, invalid feedback or attempt limit");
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
        item.state = item.tries >= 3 ? "blocked" : "waiting";
        if (item.state === "blocked")
          item.feedback = "Attempt limit after dependency changed";
        item.attempt = "";
        delete item.started;
        delete item.report;
        delete item.ended;
      }
    this.save(jobs);
  }
}
export type ControlTools = {
  applied?: () => string[];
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
  const allowed = new Set(roles);
  const scope = (jobs: Assignment[]) => {
    if (
      policy === "single" ||
      (policy === "review" && jobs.length > 2) ||
      jobs.some((j) => !allowed.has(j.agent))
    )
      throw Error("Assignment outside approved roster or strategy");
  };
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
      if (call.name !== "team_plan") scope(board.list());
      switch (call.name) {
        case "team_plan":
          scope(assignments);
          board.plan(assignments);
          break;
        case "team_retry":
          if (!allowed.has(agent))
            throw Error("Specialist outside approved roster");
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
      signal.throwIfAborted();
      const jobs = board.list();
      scope(jobs);
      // Shrink details before serialization, never cut a JSON string or lose
      // the last blocked task just because earlier reports were verbose.
      for (const limit of [undefined, 384, 0]) {
        const payload = JSON.stringify(
          jobs.map(({ key, state, agent, report, after, tries }) => ({
            key,
            state,
            agent,
            after,
            tries,
            report:
              !report || limit === undefined
                ? report
                : {
                    ok: report.ok,
                    truncated: true,
                    summary: report.summary.slice(0, limit),
                    risk: report.risk?.slice(0, Math.min(128, limit)),
                    pathsCount: report.paths.length,
                    checksCount: report.checks.length,
                  },
          })),
        );
        if (payload.length <= 24000) return payload;
      }
      throw Error("Task board exceeds model response limit");
    },
  };
}
