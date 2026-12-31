// Match known failures without storing free-form error text or arguments.
export function stopReason(final) {
  if (final.status === "completed") return null;
  const reason = String(final.next ?? "");
  for (const [pattern, category] of [
    [/Step limit/i, "steps"],
    [/Time limit/i, "timeout"],
    [/budget|reservation|quota/i, "budget"],
    [/Context too large|context window/i, "context"],
    [/permission|approval|denied/i, "permission"],
    [/Multiple calls violate|Call not offered/i, "tool-policy"],
    [/schema|Invalid call/i, "tool-schema"],
    [/HTTP 429/i, "rate-limit"],
    [/HTTP [45]\d\d/i, "http"],
    [/Malformed or ambiguous provider response/i, "provider-packet"],
    [/Duplicate provider JSON key/i, "duplicate-key"],
    [/stream|SSE|fetch failed/i, "transport"],
  ]) if (pattern.test(reason)) return category;
  return "unclassified";
}

// Count reservations rather than inferring billable requests or token usage.
// Never persist prompt text, tool arguments, file paths or logs in this summary.
export function progress(events, command) {
  let requests = 0,
    firstEdit = null,
    lastPass = null,
    inputBytes = 0;
  let pivots = 0,
    rejected = 0,
    pressure = 0;
  for (const { type, data } of events) {
    if (type === "request.reserved") {
      requests++;
      if (Number.isSafeInteger(data.size)) inputBytes += data.size;
    }
    if (type === "strategy.pivot") pivots++;
    if (type === "tool.rejected") rejected++;
    if (type === "context.pressure") pressure++;
    if (type !== "tool.result") continue;
    if (data.paths?.length) {
      if (data.ok) firstEdit ??= requests;
      lastPass = null;
    }
    if (data.check?.command === command)
      lastPass = data.ok && data.check.exitCode === 0 ? requests : null;
  }
  return {
    requests,
    firstEdit,
    lastPass,
    requestsAfterPass: lastPass === null ? null : requests - lastPass,
    estimatedInputBytes: inputBytes,
    pivots,
    rejected,
    pressure,
  };
}
