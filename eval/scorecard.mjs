import { readFileSync } from "node:fs";

function count(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw Error("Invalid counter");
  return n;
}

export function scorecard(records) {
  if (!records.length) throw Error("No records");
  const seen = new Set();
  const runs = records
    .map((r) => {
      const attempt = count(r.reservation.id);
      if (r.kind !== "OpenAI live" || !attempt || seen.has(attempt))
        throw Error("Expected unique paid attempts from one ledger");
      seen.add(attempt);
      const external = r.external?.valid === true;
      const solved =
        r.candidate === true &&
        external &&
        r.code === 0 &&
        r.status === "completed" &&
        !r.controllerError;
      const p = r.progress;
      return {
        attempt,
        task: r.id,
        model: r.model,
        effort: r.effort ?? null,
        status: r.status,
        stopReason: r.stopReason ?? null,
        solved,
        external,
        requests: count(p.requests),
        durationMs: count(r.durationMs),
        independentTests: r.external?.count ?? null,
        firstEdit: p.firstEdit,
        lastPass: p.lastPass,
        rejected: count(p.rejected),
        pressure: count(p.pressure),
        input: count(r.usage.knownTokens.input),
        output: count(r.usage.knownTokens.output),
        cached: count(r.usage.knownTokens.cached),
        cacheWrite: count(r.usage.knownTokens.cacheWrite),
        pending: count(r.usage.pending),
        estimatedMicros: count(r.budget.spentMicros),
        pendingMicros: count(r.budget.reservedMicros),
        originalReservationMicros: count(r.reservation.micros),
      };
    })
    .sort((a, b) => a.attempt - b.attempt);
  const sum = (key) => count(runs.reduce((n, r) => n + r[key], 0));
  return {
    attempts: runs.length,
    tasks: new Set(runs.map((r) => r.task)).size,
    solved: runs.filter((r) => r.solved).length,
    external: runs.filter((r) => r.external).length,
    requests: sum("requests"),
    rejected: sum("rejected"),
    input: sum("input"),
    output: sum("output"),
    pending: sum("pending"),
    estimatedMicros: sum("estimatedMicros"),
    pendingMicros: sum("pendingMicros"),
    originalReservationMicros: sum("originalReservationMicros"),
    runs,
  };
}

if (import.meta.main) {
  const records = process.argv.slice(2).map((file) => {
    const b = readFileSync(file);
    return JSON.parse(
      b.toString(b[0] === 255 ? "utf16le" : "utf8").replace(/^\uFEFF/, ""),
    );
  });
  console.log(JSON.stringify(scorecard(records), null, 2));
}
