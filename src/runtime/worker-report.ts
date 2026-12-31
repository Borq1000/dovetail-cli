import type { Goal, Outcome } from "../core/index.js";
import type { Job, Report } from "./board.js";

// Keep untrusted provider and tool messages private. Only translate known
// local resource failures into fixed guidance for the coordinator.
export function workerStop(status: string, next: string) {
  if (status === "paused") {
    switch (next) {
      case "Error: Agent token allowance exhausted":
        return "Worker paused: cumulative token allowance exhausted. Retrying with the same allocation cannot fund this request.";
      case "Error: Agent spending allowance exhausted":
        return "Worker paused: spending allowance exhausted. Check the worker allocation before retrying.";
      case "Error: Budget exhausted":
        return "Worker paused: shared budget exhausted after reservations. Check /cost before retrying.";
      case "Time limit":
        return "Worker paused: time limit reached.";
      case "Error: Context too large • /compact, /drop or use an empty handoff":
        return "Worker paused: context exhausted. Split the work or reduce repeated reads. Unmerged drafts are not in the next checkout.";
    }
  }
  if (
    status === "failed" &&
    next === "Invalid provider response or broken transport"
  )
    return "Worker failed: incomplete provider response. Check pending reservations before retrying.";
  return "Worker " + status;
}

// Replay exceptions can contain raw output, private command arguments and
// expected values. The local worker.result holds details for the operator.
export function boardFailure(phase: string, error: unknown) {
  if (phase !== "integration" && phase !== "checkout") return error;
  const status =
    phase === "checkout"
      ? "Applied changes failed checkout verification"
      : "Integration verification failed";
  return Object.assign(new Error(status + ". Inspect the local worker log."), {
    code: 6,
  });
}

const fields = [
  "decisions",
  "limitations",
  "risks",
  "questions",
  "nextActions",
] as const;
export type SelfReport = { untrusted: true } & Record<
  (typeof fields)[number],
  string[]
>;
export const reportInstructions =
  'For the final public report, optionally return a JSON object with "summary" (short text) and string arrays "decisions", "limitations", "risks", "questions", "nextActions". Plain text is also accepted. Use only public conclusions. Do not copy prompts, private data, internal reasoning, tool output or history. The runtime supplies actions, paths and checks.';

function clip(text: string, max: number) {
  return text.slice(0, max).replace(/[\ud800-\udfff]/gu, "\ufffd");
}

function selfReport(
  data: Record<string, unknown>,
  limit: number,
  count: number,
  omit: () => void,
  clean: (s: string) => string,
): SelfReport {
  const result = { untrusted: true } as SelfReport;
  for (const key of fields) {
    const value = data[key];
    const lines: string[] = [];
    if (Array.isArray(value)) {
      if (value.length > count) omit();
      for (const line of value.slice(0, count)) {
        if (typeof line !== "string" || !line.trim()) {
          omit();
          continue;
        }
        const safe = clean(line.trim());
        if (safe.length > limit) omit();
        lines.push(clip(safe, limit));
      }
    } else if (value !== undefined) omit();
    result[key] = lines;
  }
  return result;
}

function publicAnswer(
  text: string,
  clean: (s: string) => string,
): Pick<Report, "summary" | "selfReport" | "truncated"> {
  const input = text.trim();
  // A preamble or trailing prose cannot turn a malformed structured
  // response into plain text and thereby publish every nested field.
  if (
    !/^(?:\{|\[\s*[{"])|\{\s*"|(?:~~~|\x60{3})\s*(?:json\b|[\[{])/i.test(input)
  )
    return { summary: clean(text) };
  const withheld = {
    summary: "Invalid or oversized structured report. Inspect worker log.",
    truncated: true,
  };
  if (Buffer.byteLength(input) > 65536) return withheld;
  const fenced = input.match(/^(\x60{3}|~~~)(?:json)?\s*([\s\S]*?)\s*\1$/i);
  let data;
  try {
    data = JSON.parse(fenced?.[2] ?? input);
  } catch {
    return withheld;
  }
  if (typeof data?.summary !== "string" || !data.summary.trim())
    return withheld;
  let truncated = Object.keys(data).some(
    (key) => !(["summary", ...fields] as string[]).includes(key),
  );
  const result = selfReport(
    data,
    192,
    3,
    () => {
      truncated = true;
    },
    clean,
  );
  return {
    summary: clean(data.summary.trim()),
    selfReport: result,
    ...(truncated ? { truncated: true } : {}),
  };
}

type WorkerOutcome = Pick<
  Outcome,
  "answer" | "next" | "code" | "checks" | "paths"
> & { goal: Pick<Goal, "verification"> };

/** One recorder per live worker. No tool arguments, output or conversation. */
export class WorkerReport {
  private counts = new Map<
    string,
    { name: string; ok: number; failed: number }
  >();
  observe({ name, ok }: Record<string, unknown>) {
    if (typeof name !== "string" || typeof ok !== "boolean") return;
    const count = this.counts.get(name) ?? { name, ok: 0, failed: 0 };
    count[ok ? "ok" : "failed"]++;
    this.counts.set(name, count);
  }
  finish(out: WorkerOutcome, clean: (text: string) => string): Report {
    const v = out.goal.verification;
    // Keep every path through the ownership and selection checks. Bound the
    // persisted report only after the caller validates the complete set.
    const result = compactReport({
      ...publicAnswer(out.answer || out.next, clean),
      ok: out.code === 0,
      paths: [],
      checks: out.checks,
      actions: [...this.counts.values()],
      ...(v
        ? {
            evidence: {
              revision: v.revision,
              passed: v.passed.length,
              pending: v.pending.length,
              missing: v.missing.length,
            },
          }
        : {}),
    });
    return { ...result, paths: out.paths };
  }
}

// Reapply the same allowlist at the board and model boundaries, including
// restored boards. Keep command references only, never raw test output.
export function compactReport(input: Report, model = false): Report {
  let truncated = !!input.truncated;
  const shorten = (text: string, n: number) => {
    if (text.length > n) truncated = true;
    return clip(text, n);
  };
  const report: Report = {
    ok: input.ok,
    summary: shorten(input.summary, 1600),
    paths: input.paths.slice(0, 100),
    checks: [],
  };
  if (input.risk) report.risk = shorten(input.risk, 512);
  while (
    report.paths.length &&
    Buffer.byteLength(JSON.stringify(report.paths)) > 4096
  )
    report.paths.pop();
  if (input.selfReport)
    report.selfReport = selfReport(
      input.selfReport,
      192,
      3,
      () => {
        truncated = true;
      },
      (s) => s,
    );
  if (input.actions) {
    report.actions = [];
    for (const { name, ok, failed } of input.actions.slice(0, 16)) {
      if (
        typeof name === "string" &&
        name.length <= 128 &&
        Number.isSafeInteger(ok) &&
        Number.isSafeInteger(failed) &&
        ok >= 0 &&
        failed >= 0
      )
        report.actions.push({ name, ok, failed });
    }
    if (report.actions.length !== input.actions.length) truncated = true;
  }
  if (input.evidence) {
    const { revision, passed, pending, missing } = input.evidence;
    if (
      typeof revision === "string" &&
      revision.length <= 128 &&
      [passed, pending, missing].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      report.evidence = { revision, passed, pending, missing };
    else truncated = true;
  }
  for (const value of input.checks.slice(-12)) {
    if (!value || typeof value !== "object") continue;
    const { command, exitCode, revision, stale } = value as Record<
      string,
      unknown
    >;
    if (
      typeof command !== "string" ||
      command.length > 1024 ||
      !Number.isSafeInteger(exitCode)
    )
      continue;
    // A check command can encode full argv, inline source and cwd. Only
    // the local board and verification replay need the command itself.
    if (model) truncated = true;
    report.checks.push({
      ...(model ? {} : { command }),
      exitCode,
      ...(typeof revision === "string" && revision.length <= 128
        ? { revision }
        : {}),
      ...(stale === true ? { stale: true } : {}),
    });
  }
  if (
    truncated ||
    report.paths.length !== input.paths.length ||
    report.checks.length !== input.checks.length
  )
    report.truncated = true;
  return report;
}

function brief(report: Report, width: number) {
  return {
    ok: report.ok,
    truncated: true,
    summary: clip(report.summary, width),
    risk: report.risk && clip(report.risk, Math.min(width, 128)),
    pathsCount: report.paths.length,
    checksCount: report.checks.length,
    ...(width > 96
      ? {
          evidence: report.evidence,
          actions: report.actions?.slice(0, 2),
          selfReport:
            report.selfReport &&
            selfReport(
              report.selfReport,
              64,
              1,
              () => {},
              (s) => s,
            ),
        }
      : {}),
  };
}

// Budget the entire message in UTF-8 bytes before sending. Drop detail in
// every row together so the last assignment can never disappear.
export function reportPacket(jobs: Job[], peers = false) {
  const rows = jobs.map(({ key, state, agent, after, tries, report }) => ({
    key,
    ...(peers ? {} : { state, agent, after, tries }),
    report: report && compactReport(report, true),
  }));
  for (const width of [undefined, 384, 96, 0]) {
    const payload = JSON.stringify(
      width === undefined
        ? rows
        : rows.map(({ report, ...row }) => ({
            ...row,
            report: report && brief(report, width),
          })),
    );
    if (Buffer.byteLength(payload) <= (peers ? 12000 : 24000)) return payload;
  }
  throw Error("Task board exceeds model response limit");
}

export function dependencies(jobs: Job[], after: string[]) {
  return reportPacket(
    jobs.filter((job) => after.includes(job.key) && job.state === "reported"),
    true,
  );
}
