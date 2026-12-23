import { randomUUID } from "node:crypto";
import type { Store } from "./store/index.js";

export interface QueueItem {
  id: string;
  objective: string;
  constraints: string[];
  acceptanceChecks: string[];
  priority: number;
  state: "queued" | "active" | "paused" | "cancelled" | "completed";
}
function required(s: string) {
  const value = s.trim();
  if (!value) throw Error("Expected non-empty task or criterion");
  return value;
}
function editable(item: QueueItem) {
  if (item.state === "cancelled" || item.state === "completed")
    throw Error("Task already closed");
}
const usage =
  "/tasks add TASK | priority ID N | check ID TEXT | constraint ID TEXT | cancel ID | start ID | done ID";

/** Durable, single-writer queue. A profile transfer starts a new visibility scope.
 Stored snapshots are excluded from model context until explicitly selected. */
export class GoalQueue {
  constructor(
    private readonly db: Store,
    private readonly session: string,
  ) {}
  list(): QueueItem[] {
    const items = new Map<string, QueueItem>();
    for (const e of this.db.events(this.session)) {
      if (e.type === "context.reset") items.clear();
      if (e.type === "task.queue") items.set(e.data.id, e.data);
    }
    // Map insertion order makes ties FIFO, including after priority changes.
    return [...items.values()].sort((a, b) => b.priority - a.priority);
  }
  active() {
    return this.list().find((t) => t.state === "active");
  }
  next() {
    return this.list().find(
      (t) => t.state === "queued" || t.state === "paused",
    );
  }
  private persist(item: QueueItem): QueueItem {
    return this.db.append(this.session, "task.queue", item).data;
  }
  add(
    objective: string,
    constraints: string[] = [],
    acceptanceChecks: string[] = [],
  ) {
    return this.persist({
      id: randomUUID().slice(0, 12),
      objective: required(objective),
      constraints: constraints.map(required),
      acceptanceChecks: acceptanceChecks.map(required),
      priority: 0,
      state: "queued",
    });
  }
  // Called only by the coordinator after runAgent validates evidence.
  finish(id: string, completed: boolean) {
    const item = this.active();
    if (!item || item.id !== id) throw Error("Task is not active");
    return this.persist({
      ...item,
      state: completed === true ? "completed" : "paused",
    });
  }
  command(arg: string): string {
    const text = arg.trim();
    if (!text) return JSON.stringify(this.list(), null, 2);
    const [, op, tail = ""] = text.match(/^(\S+)(?:\s+([\s\S]+))?$/)!;
    if (op === "add") return JSON.stringify(this.add(tail), null, 2);
    const [, id, value = ""] = tail.match(/^(\S+)(?:\s+([\s\S]+))?$/) || [];
    if (!id) throw Error(usage);
    const items = this.list();
    const item = items.find((t) => t.id === id);
    if (!item) throw Error("Unknown task ID");
    if (value && !["priority", "constraint", "check"].includes(op))
      throw Error(usage);
    if (op === "done") {
      if (item.state !== "completed")
        throw Error("Completion requires verified evidence");
      return JSON.stringify(item, null, 2);
    }
    editable(item);
    switch (op) {
      case "priority":
        if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
          throw Error("Expected integer priority");
        item.priority = Number(value);
        break;
      case "check":
      case "constraint": {
        const list = op === "check" ? item.acceptanceChecks : item.constraints;
        const addition = required(value);
        if (list.includes(addition)) throw Error("Already present");
        list.push(addition);
        break;
      }
      case "cancel":
        item.state = "cancelled";
        break;
      case "start":
        if (items.some((t) => t.state === "active" && t.id !== id))
          throw Error("Another task is active");
        if (this.db.unknown(this.session).length)
          throw Error("Reconcile unknown operations first");
        item.state = "active";
        break;
      default:
        throw Error(usage);
    }
    return JSON.stringify(this.persist(item), null, 2);
  }
}
