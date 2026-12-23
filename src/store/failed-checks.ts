import type { Check } from "../core/index.js";
import { blockingChecks } from "../obligations.js";
import type { Event } from "./context.js";

export function failedCheck(check?: Check): check is Check {
  return (
    !!check?.revision &&
    !!check.command &&
    Number.isSafeInteger(check.exitCode) &&
    check.exitCode !== 0
  );
}

// A later failure can contradict the same suite on the same bytes, e.g.
// /test during manual review. A pass outside the attempt cannot repair it.
// Keep only a veto: no output, regression baseline or new positive proof.
export class FailedChecks {
  private readonly failures = new Map<string, { seq: number; check: Check }>();

  observe(seq: number, check?: Check) {
    if (!failedCheck(check)) return;
    this.failures.set(JSON.stringify([check.command, check.revision]), {
      seq,
      check,
    });
  }

  static from(events: Event[]) {
    const failures = new FailedChecks();
    for (const { type, seq, data } of events) {
      if (type === "tool.result") failures.observe(seq, data?.check);
      // The process ledger survives a rolled back tool.result.
      if (type === "operation.finished")
        failures.observe(seq, data?.result?.check);
    }
    return failures;
  }

  after(seq: number, checks: Check[], revision?: string) {
    const hits = new Map<string, Check>();
    for (const check of checks) {
      if (revision && check.revision !== revision) continue;
      const key = JSON.stringify([check.command, check.revision]);
      const failure = this.failures.get(key);
      if (failure && failure.seq > seq && check.exitCode === 0)
        hits.set(key, failure.check);
      else hits.delete(key);
    }
    return blockingChecks([...hits.values()]);
  }
}
