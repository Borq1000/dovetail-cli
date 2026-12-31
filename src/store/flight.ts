import { BudgetError } from "./ledger.js";
import { checkDeadline } from "../core/deadline.js";

// Track only in-flight calls in this process, never historical or uncertain
// charges. This is a wake-up signal, not authority to reduce a reservation.
const groups = new WeakMap<object, Map<string, Set<Set<() => void>>>>();
export function workerFlight(owner: object, session: string) {
  let sessions = groups.get(owner);
  if (!sessions) {
    sessions = new Map();
    groups.set(owner, sessions);
  }
  let active = sessions.get(session);
  if (!active) {
    active = new Set();
    sessions.set(session, active);
  }
  const listeners = new Set<() => void>();

  return {
    start() {
      active.add(listeners);
    },
    end() {
      if (active.delete(listeners)) for (const wake of listeners) wake();
    },
    async wait(error: unknown, signal: AbortSignal) {
      if (
        !(error instanceof BudgetError) ||
        error.message !== "Budget exhausted" ||
        !active.size ||
        active.has(listeners)
      )
        throw error;
      checkDeadline(signal);
      const peers = [...active];
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener("abort", wake);
          for (const peer of peers) peer.delete(wake);
          resolve();
        };
        for (const peer of peers) peer.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
      checkDeadline(signal);
    },
  };
}
