import { createHash } from "node:crypto";
import type { ModelRequest } from "../providers/index.js";

// Opaque Responses continuations can dominate a long turn even after the
// text of every observation has been folded. Retire only complete historical
// read pairs, never part of a native packet. The caller validates the original
// packet sequence and sends this projection through the adapter again.
export function retireReads(
  request: ModelRequest,
  target: number,
  retired: Set<string>,
) {
  const { messages } = request;
  const omit = new Set<number>();
  let bytes = Buffer.byteLength(JSON.stringify(request));
  for (let i = 0; i + 1 < messages.length - 12; i++) {
    const m = messages[i],
      result = messages[i + 1];
    if (
      m.role !== "assistant" ||
      m.content ||
      m.calls?.length !== 1 ||
      !m.native?.length
    )
      continue;
    const call = m.calls[0];
    if (
      ![
        "read_file",
        "list_directory",
        "list_files",
        "glob",
        "grep",
        "search_text",
      ].includes(call.name) ||
      result.role !== "tool" ||
      result.callId !== call.id
    )
      continue;
    if (!retired.has(call.id)) {
      if (bytes <= target) continue;
      try {
        const data = JSON.parse(result.content);
        if (
          data?.untrusted !== true ||
          data.ok !== true ||
          data.operatorRevised
        )
          continue;
      } catch {
        continue;
      }
      retired.add(call.id);
    }
    omit.add(i);
    omit.add(i + 1);
    bytes -=
      Buffer.byteLength(JSON.stringify(m)) +
      Buffer.byteLength(JSON.stringify(result)) +
      2;
  }
  if (omit.size) request.messages = messages.filter((_, i) => !omit.has(i));
  return omit.size / 2;
}

export const revisedObservation = {
  operatorRevised: true,
  notice:
    "Operator changed arguments. The original action was not executed. This result applies only to the replacement.",
} as const;

// Keep indices stable for the egress approval cursor. Never alter native
// continuation packets or split a call from its result. Only the transmitted
// copy is reduced. The original observation stays available in session history.
export function compactTurn(
  request: ModelRequest,
  limit: number,
  beforeFold?: (bytes: number) => void,
) {
  const before = Buffer.byteLength(JSON.stringify(request));
  const target = Math.floor(limit * 0.8);
  let after = before,
    folded = 0;
  if (before <= target) return { before, after, folded, target };
  beforeFold?.(before);
  const messages = request.messages;
  const calls = new Map(
    messages.flatMap((m) => m.calls ?? []).map((c) => [c.id, c]),
  );
  const latest = new Map<string, string>();
  const duplicates = new Set<number>();
  const logs: number[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "tool" || !m.callId) continue;
    const c = calls.get(m.callId);
    if (!c) continue;
    let data;
    try {
      data = JSON.parse(m.content);
    } catch {
      continue;
    }
    if (!data?.untrusted || typeof data.content !== "string") continue;
    if (m.content.length > 1024) logs.unshift(i);
    if (!data.ok) continue;
    const key = JSON.stringify([c.name, c.arguments]);
    const prior = latest.get(key);
    if (prior === m.content || (prior && c.name === "read_file"))
      duplicates.add(i);
    latest.set(key, m.content);
  }
  for (const i of new Set([...duplicates, ...logs])) {
    if (after <= target) break;
    const m = messages[i];
    const c = calls.get(m.callId!)!;
    const raw = JSON.parse(m.content);
    const excerpt = duplicates.has(i)
      ? "[superseded by a later observation]"
      : raw.content.slice(0, 240) +
        "\n[omitted; read a smaller range if needed]\n" +
        raw.content.slice(-320);
    const replacement = {
      ...m,
      content: JSON.stringify({
        untrusted: true,
        ok: raw.ok,
        folded: true,
        source: m.callId,
        // The native call still describes the proposal. Its path cannot
        // identify the result of an operator-approved replacement.
        ...(raw.operatorRevised
          ? { operatorRevised: true, notice: raw.notice }
          : typeof c.arguments.path === "string"
            ? { path: c.arguments.path }
            : {}),
        digest: createHash("sha256").update(m.content).digest("hex"),
        content: excerpt,
      }),
    };
    const saved =
      Buffer.byteLength(JSON.stringify(m)) -
      Buffer.byteLength(JSON.stringify(replacement));
    if (saved > 0) {
      messages[i] = replacement;
      after -= saved;
      folded++;
    }
  }
  return { before, after, folded, target };
}
