import { randomUUID } from "node:crypto";
import type { Store } from "../store/index.js";
import type { Risk } from "./risk.js";

// Per invocation, never mutable shared Broker state. A revised action has
// its own operationId, even if a provider reuses the call id.
export type Relay = (
  type: string,
  receipt: Record<string, unknown>,
  id: string,
) => void;

export class PermissionAttempt {
  readonly id = randomUUID();
  risk?: Risk;
  revision?: string;
  exitCode?: number;
  private recorded = false;
  revoked = false;
  constructor(
    private store: Store,
    private session: string,
    private defaults: Record<string, unknown>,
    private relay?: Relay,
  ) {}
  decision(data: Record<string, unknown>, legacy = true) {
    const receipt = {
      ...this.defaults,
      ...(this.risk && { risk: this.risk }),
      source: "policy",
      scope: "operation",
      ...data,
      operationId: this.id,
    };
    this.store.append(
      this.session,
      legacy ? "permission.decision" : "permission.automatic",
      receipt,
      this.id,
    );
    this.recorded = true;
    // Keep legacy project-deny receipts in the issuing project through
    // onProjectDenial. Do not duplicate them in the operator's history.
    if (data.reason !== "project-deny")
      this.relay?.("permission.worker", receipt, this.id);
    return receipt;
  }
  finish(
    status: string,
    signal: AbortSignal,
    durationMs: number,
    reason?: string,
  ) {
    if (!this.recorded)
      this.decision(
        {
          decision: status === "denied" ? "deny" : "incomplete",
          reason: reason ?? "precondition",
          approved: false,
        },
        false,
      );
    const unresolved =
      status === "error" &&
      this.store.unknown(this.session).some((o) => o.operationId === this.id);
    const result = {
      operationId: this.id,
      version: 1,
      durationMs,
      revision: this.revision,
      aborted: signal.aborted,
      outcome: unresolved
        ? "unknown"
        : status === "error" && signal.aborted
          ? "cancelled"
          : status,
      revoked: this.revoked,
    };
    this.store.append(this.session, "permission.outcome", result, this.id);
    this.relay?.("permission.outcome", result, this.id);
    return result;
  }
}
