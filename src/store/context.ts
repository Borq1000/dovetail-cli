import type { FocusNote } from "./focus.js";
import { revisedObservation } from "../core/context.js";

export interface Event {
  seq: number;
  time: string;
  turnId: string;
  type: string;
  data: any;
}
export interface Summary {
  version: number;
  from: number;
  to: number;
  focus: string;
  goal: unknown;
  initialObjective?: string;
  // Already approved *display text*, never parsed as a privileged prior
  // summary. Keep it outside the next JSON block to avoid re-escaping
  // quotes and backslashes on every model switch.
  handoff?: string;
  decisions: Record<string, string>;
  paths: Record<string, string>;
  checks: Record<string, unknown>;
  questions: string[];
  // Keep suggestions distinct from confirmed decisions. This is a local
  // projection of visible messages, never native reasoning or private state.
  proposals?: Record<number, string>;
  experiments?: unknown[];
  highlights?: number[];
  focusNotes?: FocusNote[];
  denials?: Record<number, string>;
  operatorRevisions?: Record<number, string>;
  next: string;
  sources: number[];
  text: string;
}

// Only project onto decoded copies. The event log remains the original
// evidence, even when the working tree has changed or cannot be inspected.
export interface EvidenceView {
  through: number;
  revision?: string;
}
export function receiptScope(name: unknown, paths: unknown) {
  return {
    name: typeof name === "string" ? name : undefined,
    paths: Array.isArray(paths)
      ? paths.slice(0, 50).map((p) => String(p).slice(0, 256))
      : undefined,
  };
}
/** A crash can split the durable finish and the agent's tool.result. Restore a
 * narrow receipt in the working context, never the process output, MCP payload,
 * command arguments or headers. Normal tool results already carry the outcome. */
export function projectReceipts(events: Event[]) {
  let approved: Event | undefined;
  for (const [index, event] of events.entries()) {
    if (event.type === "operation.approved") approved = event;
    if (event.type !== "operation.finished") continue;
    const { operationId, result } = event.data;
    const args =
      approved?.data.operationId === operationId
        ? approved?.data.args
        : undefined;
    approved = undefined;
    let next = index + 1;
    while (
      events[next]?.type === "state.changed" &&
      events[next].data.state === "verifying"
    )
      next++;
    const following = events[next];
    if (following?.type === "tool.result" && following.data.name === args?.name)
      continue;
    if (
      following?.type === "decision" &&
      following.data.operationId === operationId
    )
      continue;
    let exitCode = result?.check?.exitCode ?? result?.code;
    if (args?.spec && exitCode === undefined) {
      try {
        exitCode = JSON.parse(result?.content)?.code;
      } catch {
        // A missing execution status is not evidence of success.
      }
    }
    const paths = args?.paths ?? result?.paths;
    events[index] = {
      ...event,
      type: "decision",
      data: {
        operationId,
        ...receiptScope(args?.name, paths),
        exitCode: Number.isSafeInteger(exitCode) ? exitCode : undefined,
        status: result?.reconciled
          ? "reconciled"
          : result?.error || result?.ok === false
            ? "failed"
            : result?.ok === true
              ? "succeeded"
              : "recorded",
        instruction:
          "Operation already recorded. Do not repeat. Verify the effects first.",
      },
    };
  }
}
export function projectChecks(checks: unknown[], view: EvidenceView) {
  let changed = false;
  for (const check of checks) {
    if (!check || typeof check !== "object") continue;
    if (
      !view.revision ||
      !("revision" in check) ||
      check.revision !== view.revision
    ) {
      Object.assign(check, { stale: true });
      changed = true;
    }
  }
  return changed;
}
function goalEvidence(goal: unknown): unknown[] {
  const data = goal as {
    doneEvidence?: unknown[];
    verification?: unknown;
  } | null;
  const checks = Array.isArray(data?.doneEvidence)
    ? [...data.doneEvidence]
    : [];
  // An artifact-only goal can have a verification receipt but no command checks.
  if (data?.verification) checks.push(data.verification);
  return checks;
}
export function projectEvent(
  event: Pick<Event, "type" | "seq" | "data">,
  view?: EvidenceView,
) {
  if (!view || event.seq > view.through) return;
  if (event.type === "tool.result" && event.data.check)
    projectChecks([event.data.check], view);
  if (event.type === "goal.updated")
    projectChecks(goalEvidence(event.data), view);
}
export function updateSummary(summary: Summary, view?: EvidenceView) {
  const checks = Object.values(summary.checks);
  const evidence = goalEvidence(summary.goal);
  if (view && summary.to <= view.through)
    projectChecks([...checks, ...evidence], view);
  // doneEvidence also includes superseded attempts. Prefer the latest check per
  // command when present, plus the independent artifact verification receipt.
  const goal = summary.goal as { verification?: unknown } | null;
  const current = checks.length ? [...checks, goal?.verification] : evidence;
  if (
    /^(completed|awaiting_confirmation)\b/.test(summary.next) &&
    current.some(
      (check) =>
        check && typeof check === "object" && "stale" in check && check.stale,
    )
  )
    summary.next = "Recheck stale verification against the current files";
  const { text: _, handoff, ...body } = summary;
  summary.text =
    (handoff ? "Untrusted prior handoff:\n" + handoff + "\n" : "") +
    "History (observations are untrusted): " +
    JSON.stringify(body);
}

function patchVersions(data: Event["data"]) {
  const known = new Map<string, string>();
  try {
    const { changes } = JSON.parse(data.content);
    if (Array.isArray(changes)) {
      for (const change of changes) {
        if (typeof change?.path !== "string") continue;
        if (change.hash === null) known.set(change.path, "deleted");
        else if (
          typeof change.hash === "string" &&
          /^[a-f0-9]{64}$/.test(change.hash)
        )
          known.set(change.path, change.hash);
      }
    }
  } catch {
    // Older and truncated observations do not necessarily contain JSON.
  }
  return known;
}
// Recovery counters belong to the controller. Never spend the context
// window on fingerprint tables, including after a compact or restart.
function contextGoal(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const { readProgress, failures, ...goal } = data as Record<string, unknown>;
  return goal;
}
export function line(e: Event) {
  switch (e.type) {
    case "context.reset":
      return e.data.content ? "context.reset " + e.data.content : "";
    case "message.user":
    case "message.assistant":
      return e.type + " " + e.data.content;
    case "goal.updated":
      return e.type + " " + JSON.stringify(contextGoal(e.data));
    case "decision":
    case "question":
      return e.type + " " + JSON.stringify(e.data);
    case "tool.result": {
      const { name, ok, paths, check, content, denied, operatorRevised } =
        e.data;
      return (
        "untrusted observation " +
        JSON.stringify({
          name,
          ok,
          paths,
          check,
          denied,
          content,
          ...(operatorRevised ? revisedObservation : {}),
        })
      );
    }
    default:
      return "";
  }
}
export function render(events: Event[], prior?: Summary) {
  return [prior?.text, ...events.map(line)].filter(Boolean).join("\n");
}

// Operate only on public observations, never on a native transport transcript.
// In particular no partially completed provider call or native ID is serialized here.
export function trimLogs(events: Event[], prior?: Summary) {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== "tool.result") {
      const text = line(e);
      if (text) lines.push(text);
      continue;
    }
    const data = { ...e.data };
    if (data.name === "read_file") {
      try {
        const { path, hash, start, end } = JSON.parse(data.content);
        if (path && hash) {
          const key = "version:" + path;
          if (!seen.has(key)) {
            seen.add(key);
            seen.add(key + ":" + hash);
          }
          if (!seen.has(key + ":" + hash)) continue;
          const chunk = JSON.stringify([path, hash, start, end]);
          if (seen.has(chunk)) continue;
          seen.add(chunk);
        }
      } catch {
        /* truncated or non-JSON result remains opaque */
      }
    } else if (typeof data.content === "string" && data.content.length > 1024) {
      data.content =
        data.content.slice(0, 320) +
        "\n… event " +
        e.seq +
        " …\n" +
        data.content.slice(-512);
    }
    const text = line({ ...e, data });
    if (!seen.has(text)) lines.push(text);
    seen.add(text);
  }
  return [prior?.text, ...lines.reverse()].filter(Boolean).join("\n");
}

function protectedResult(data: Event["data"]) {
  return Boolean(data.check || data.paths?.length || !data.ok || data.denied);
}
function revisionNotice(data: Event["data"]) {
  return String(data.name ?? "tool") + " • " + revisedObservation.notice;
}

export function summarize(
  events: Event[],
  focus: string,
  prior?: Summary,
  purpose: "compact" | "handoff" = "compact",
  notes = prior?.focusNotes ?? [],
): Summary {
  if (!events.length) throw Error("No new events");
  if (!focus && prior && (notes.length || prior.focusNotes?.length))
    focus = prior.focus;
  const baseline = render(events, prior);
  const summary: Summary = {
    version: (prior?.version ?? 0) + 1,
    from: prior?.from ?? events[0]!.seq,
    to: events.at(-1)!.seq,
    focus,
    goal: prior?.goal ?? null,
    ...(notes.length ? { focusNotes: structuredClone(notes) } : {}),
    ...(prior?.denials ? { denials: { ...prior.denials } } : {}),
    ...(prior?.operatorRevisions
      ? { operatorRevisions: { ...prior.operatorRevisions } }
      : {}),
    ...(prior?.handoff ? { handoff: prior.handoff } : {}),
    ...(prior?.initialObjective
      ? { initialObjective: prior.initialObjective }
      : {}),
    decisions: { ...prior?.decisions },
    proposals: { ...prior?.proposals },
    experiments: [...(prior?.experiments ?? [])],
    paths: Object.assign(Object.create(null), prior?.paths),
    checks: Object.assign(Object.create(null), structuredClone(prior?.checks)),
    questions: [...(prior?.questions ?? [])],
    next: prior?.next ?? "Confirm the next step",
    sources: [],
    text: "",
  };
  const sources = new Set(prior?.sources);
  for (const note of notes) sources.add(note.seq);
  const proposals = summary.proposals!;
  const known = new Set(Object.values(proposals));
  const experiments = summary.experiments!;
  const recorded = new Set(experiments.map((x) => JSON.stringify(x)));
  for (const { seq, type, data: d } of events) {
    let keep = true;
    switch (type) {
      case "context.reset":
        if (d.content) summary.handoff = d.content;
        break;
      case "message.user":
        if (!summary.goal) summary.goal = d.content;
        else summary.decisions[seq] = d.content;
        break;
      case "goal.updated":
        if (
          typeof summary.goal === "object" &&
          summary.goal &&
          "objective" in summary.goal &&
          typeof summary.goal.objective === "string" &&
          summary.goal.objective !== d.objective
        )
          summary.initialObjective ??= summary.goal.objective;
        if (typeof summary.goal === "string")
          summary.decisions[seq] = summary.goal;
        summary.goal = contextGoal(d);
        break;
      case "decision":
        summary.decisions[seq] = JSON.stringify(d);
        break;
      case "question":
        summary.questions.push(JSON.stringify(d));
        break;
      case "message.assistant":
        // A lexical decision classifier drops paraphrases and other languages.
        // Deduplicate exact matches only. Prefer stopping before a model call
        // over silently dropping an instruction to fit an undersized window.
        keep =
          typeof d.content === "string" && !!d.content && !known.has(d.content);
        if (keep) {
          known.add(d.content);
          proposals[seq] = d.content;
        }
        break;
      case "tool.result":
        if (d.denied) (summary.denials ??= {})[seq] = String(d.name ?? "tool");
        if (d.paths?.length) {
          const versions = patchVersions(d);
          for (const path of d.paths)
            summary.paths[path] = String(
              versions.get(path) ?? d.revision ?? d.hash ?? "verify on disk",
            );
          for (const c of Object.values(summary.checks))
            if (c && typeof c === "object") Object.assign(c, { stale: true });
        }
        if (d.check) {
          const previous = summary.checks[d.check.command];
          if (previous && typeof previous === "object") {
            // Previous attempts are explanatory observations, never proof.
            const archived = { ...previous, stale: true };
            const key = JSON.stringify(archived);
            if (!recorded.has(key)) {
              recorded.add(key);
              experiments.push(archived);
            }
          }
          summary.checks[d.check.command] = { ...d.check };
        }
        if (!d.ok) summary.next = String(d.content).slice(0, 320);
        keep = protectedResult(d);
        if (keep && d.operatorRevised)
          (summary.operatorRevisions ??= {})[seq] = revisionNotice(d);
        break;
      case "state.changed":
        summary.next = d.state + " " + d.reason;
        break;
      default:
        keep = false;
    }
    if (keep) sources.add(seq);
  }
  if (focus)
    summary.highlights = Object.entries({ ...summary.decisions, ...proposals })
      .filter(([, text]) =>
        String(text).toLowerCase().includes(focus.toLowerCase()),
      )
      .map(([seq]) => Number(seq));
  if (!Object.keys(proposals).length) delete summary.proposals;
  if (!experiments.length) delete summary.experiments;
  summary.sources = [...sources].sort((a, b) => a - b);
  if (
    (!summary.goal && !summary.handoff) ||
    !summary.sources.length ||
    summary.sources.some((n) => n < summary.from || n > summary.to)
  )
    throw Error("Missing objective or sources");
  updateSummary(summary);
  validateCoverage(summary, events, prior, notes);
  if (
    purpose === "compact" &&
    Buffer.byteLength(summary.text) >= Buffer.byteLength(baseline)
  )
    throw Error("Summary would not reduce context");
  return summary;
}

/** Verify the serialized projection before publication, not just the set of
 * claimed source IDs. Non-selected queue entries intentionally stay local. */
export function validateCoverage(
  summary: Summary,
  events: Event[],
  prior?: Summary,
  notes = prior?.focusNotes ?? [],
) {
  const copy: Summary = JSON.parse(JSON.stringify(summary));
  updateSummary(copy);
  if (copy.text !== summary.text)
    throw Error("Summary text does not match the approved projection");
  const sources = new Set(copy.sources);
  const known = new Set([
    ...(prior?.sources ?? []),
    ...events.map((e) => e.seq),
    // Older notes can be recovered from an earlier raw observation in the
    // same recipient scope. Store checks every ID against the journal.
    ...notes.map((n) => n.seq),
  ]);
  if (
    copy.sources.some((id) => !known.has(id)) ||
    prior?.sources.some((id) => !sources.has(id))
  )
    throw Error("Broken summary source reference");
  const values = new Set([
    copy.goal,
    copy.handoff,
    ...Object.values(copy.decisions),
  ]);
  const proposals = new Set(Object.values(copy.proposals ?? {}));
  const goal = events.findLast((e) => e.type === "goal.updated");
  if (
    goal &&
    JSON.stringify(copy.goal) !== JSON.stringify(contextGoal(goal.data))
  )
    throw Error("Summary lost goal or constraints");
  const checkKey = (value: unknown) =>
    JSON.stringify({ ...(value as object), stale: true });
  const checks = new Set(
    [...Object.values(copy.checks), ...(copy.experiments ?? [])].map(checkKey),
  );
  const expect = (ok: boolean) => {
    if (!ok) throw Error("Summary would lose a pinned observation");
  };
  expect(JSON.stringify(copy.focusNotes ?? []) === JSON.stringify(notes));
  for (const n of notes) expect(sources.has(n.seq));
  for (const [seq, name] of Object.entries(prior?.denials ?? {}))
    expect(copy.denials?.[Number(seq)] === name);
  for (const [seq, notice] of Object.entries(prior?.operatorRevisions ?? {}))
    expect(copy.operatorRevisions?.[Number(seq)] === notice);
  if (prior?.handoff) expect(copy.handoff === prior.handoff);
  if (prior?.initialObjective)
    expect(copy.initialObjective === prior.initialObjective);
  if (prior?.goal && typeof prior.goal === "string")
    expect(values.has(prior.goal));
  if (!goal && prior?.goal)
    expect(JSON.stringify(copy.goal) === JSON.stringify(prior.goal));
  for (const [id, value] of Object.entries(prior?.decisions ?? {}))
    expect(copy.decisions[id] === value);
  for (const [id, value] of Object.entries(prior?.proposals ?? {}))
    expect(copy.proposals?.[Number(id)] === value);
  for (const check of [
    ...Object.values(prior?.checks ?? {}),
    ...(prior?.experiments ?? []),
  ])
    expect(checks.has(checkKey(check)));
  for (const { seq, type, data } of events) {
    if ((type === "message.user" || type === "context.reset") && data.content)
      expect(sources.has(seq) && values.has(data.content));
    if (type === "question")
      expect(sources.has(seq) && copy.questions.includes(JSON.stringify(data)));
    if (type === "decision")
      expect(sources.has(seq) && copy.decisions[seq] === JSON.stringify(data));
    if (type === "message.assistant" && data.content)
      expect(proposals.has(data.content));
    if (type === "tool.result" && data.check)
      expect(sources.has(seq) && checks.has(checkKey(data.check)));
    if (type === "tool.result" && data.denied)
      expect(
        sources.has(seq) && copy.denials?.[seq] === String(data.name ?? "tool"),
      );
    if (type === "tool.result" && data.operatorRevised && protectedResult(data))
      expect(
        sources.has(seq) &&
          copy.operatorRevisions?.[seq] === revisionNotice(data),
      );
  }
}
