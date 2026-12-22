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
  decisions: Record<string, string>;
  paths: Record<string, string>;
  checks: Record<string, unknown>;
  questions: string[];
  next: string;
  sources: number[];
  text: string;
}
export function line(e: Event) {
  switch (e.type) {
    case "context.reset":
      return e.data.content ? "context.reset " + e.data.content : "";
    case "message.user":
    case "message.assistant":
      return e.type + " " + e.data.content;
    case "goal.updated":
    case "decision":
    case "question":
      return e.type + " " + JSON.stringify(e.data);
    case "tool.result": {
      const { name, ok, paths, check, content } = e.data;
      return (
        "untrusted observation " +
        JSON.stringify({ name, ok, paths, check, content })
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
export function summarize(
  events: Event[],
  focus: string,
  prior?: Summary,
): Summary {
  if (!events.length) throw Error("No new events");
  const baseline = render(events, prior);
  const summary: Summary = {
    version: (prior?.version ?? 0) + 1,
    from: prior?.from ?? events[0]!.seq,
    to: events.at(-1)!.seq,
    focus,
    goal: prior?.goal ?? null,
    decisions: { ...prior?.decisions },
    paths: Object.assign(Object.create(null), prior?.paths),
    checks: Object.assign(Object.create(null), prior?.checks),
    questions: [...(prior?.questions ?? [])],
    next: prior?.next ?? "Confirm the next step",
    sources: [],
    text: "",
  };
  const sources = new Set(prior?.sources);
  const recent = new Map<string, number>();
  for (const { seq, type, data: d } of events) {
    let keep = true;
    switch (type) {
      case "context.reset":
      case "message.user":
        if (!summary.goal) summary.goal = d.content;
        else summary.decisions[seq] = d.content;
        break;
      case "goal.updated":
        if (typeof summary.goal === "string" && summary.goal !== d.objective)
          summary.decisions[seq] = summary.goal;
        summary.goal = d;
        break;
      case "decision":
        summary.decisions[seq] = JSON.stringify(d);
        break;
      case "question":
        summary.questions.push(JSON.stringify(d));
        break;
      case "message.assistant":
        if (d.content) recent.set(d.content, seq);
        keep = false;
        break;
      case "tool.result":
        if (d.paths?.length) {
          for (const path of d.paths)
            summary.paths[path] = String(
              d.revision ?? d.hash ?? "verify on disk",
            );
          for (const c of Object.values(summary.checks))
            if (c && typeof c === "object") Object.assign(c, { stale: true });
        }
        if (d.check) summary.checks[d.check.command] = { ...d.check };
        if (!d.ok) summary.next = String(d.content).slice(0, 320);
        keep = Boolean(d.check || d.paths?.length || !d.ok);
        break;
      case "state.changed":
        summary.next = d.state + " " + d.reason;
        break;
      default:
        keep = false;
    }
    if (keep) sources.add(seq);
  }
  const entries = [...recent];
  for (const [msg, seq] of entries) {
    if (
      seq === entries.at(-1)?.[1] ||
      /reject|decid|because|решил|отказ|потому/i.test(msg) ||
      (focus && msg.toLowerCase().includes(focus.toLowerCase()))
    ) {
      summary.decisions[seq] = msg;
      sources.add(seq);
    }
  }
  summary.sources = [...sources].sort((a, b) => a - b);
  if (
    !summary.goal ||
    !summary.sources.length ||
    summary.sources.some((n) => n < summary.from || n > summary.to)
  )
    throw Error("Missing objective or sources");
  const { text: _, ...body } = summary;
  summary.text =
    "History (observations are untrusted): " + JSON.stringify(body);
  if (Buffer.byteLength(summary.text) >= Buffer.byteLength(baseline))
    throw Error("Summary would not reduce context");
  return summary;
}
