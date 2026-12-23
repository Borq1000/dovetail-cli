import type { DatabaseSync } from "node:sqlite";
import { Worker, workerData, parentPort } from "node:worker_threads";
import { historyIdentity, open } from "./schema.js";
import { WorkspaceBinding } from "../security/workspace.js";

type Display = { session: string; turn: string; time: number; json: string };
type Scope = {
  owner: string;
  workspace: string;
  root: string;
  home: string;
  history: string;
  identity: string;
};

function checkHistory(scope: Scope) {
  if (historyIdentity(scope.root, scope.home) !== scope.history)
    throw Error("History database changed");
}

// This channel has exactly one event type. Never put decisions, messages,
// billing, operation boundaries or verification evidence on this path.
function write(
  db: DatabaseSync,
  scope: Scope,
  rows: Display[],
  check: () => string,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    // A competing transaction may have held the lock for several seconds.
    checkHistory(scope);
    if (check() !== scope.workspace) throw Error("Workspace changed");
    const owner = db.prepare(
      "UPDATE sessions SET meaningful=1, updated=? WHERE id=? AND workspace=? AND owner=?",
    );
    const insert = db.prepare(
      "INSERT INTO events SELECT ?,coalesce(max(seq),0)+1,?,?,'runtime.activity',? FROM events WHERE session=?",
    );
    for (const { session, turn, time, json } of rows) {
      if (owner.run(time, session, scope.workspace, scope.owner).changes !== 1)
        throw Error("Session ownership changed");
      insert.run(session, turn, new Date(time).toISOString(), json, session);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

if (parentPort && workerData?.type === "dovetail-display-writer") {
  const { scope, ack }: { scope: Scope; ack: Int32Array } = workerData;
  const port = parentPort;
  let database: DatabaseSync | undefined;
  const fail = () => {
    Atomics.store(ack, 0, -1);
    Atomics.notify(ack, 0);
    database?.close();
    port.close();
  };
  try {
    checkHistory(scope);
    const binding = new WorkspaceBinding(scope.root, scope.home);
    if (
      binding.identity !== scope.identity ||
      binding.check() !== scope.workspace
    )
      throw Error("Workspace changed");
    database = open(scope.root, scope.home);
    const db = database;
    port.on("message", ({ rows, n }: { rows: Display[] | null; n: number }) => {
      try {
        if (rows) {
          write(db, scope, rows, () => binding.check());
        } else {
          db.close();
          database = undefined;
          port.close();
        }
        Atomics.store(ack, 0, n);
        Atomics.notify(ack, 0);
        if (rows) port.postMessage(n);
      } catch {
        fail();
      }
    });
  } catch {
    fail();
  }
}

// Accumulate only redacted rendering records. A short gap groups high-rate
// streams without spinning up a thread for ordinary isolated tool calls.
// Every authoritative write, history read and close is an ordering fence.
export class ActivityWriter {
  private rows: Display[] = [];
  private timer?: NodeJS.Timeout;
  private writer?: Worker;
  private ack = new Int32Array(new SharedArrayBuffer(4));
  private sent = 0;
  private pending = 0;
  private failed = false;
  constructor(
    private db: DatabaseSync,
    private scope: Scope,
    private check: () => string,
  ) {}
  push(row: Display) {
    this.assertHealthy();
    this.rows.push(row);
    if (this.rows.length >= 64) this.flush(false);
    else
      this.timer ??= setTimeout(() => {
        try {
          this.flush(false);
        } catch {
          this.failed = true;
        }
      }, 40);
  }
  private assertHealthy() {
    if (this.failed || Atomics.load(this.ack, 0) < 0)
      throw Error(
        "Activity journal unavailable. Reopen session before proceeding.",
      );
  }
  private flush(immediate: boolean) {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.assertHealthy();
    if (!this.rows.length) return;
    try {
      this.send(immediate);
    } catch (error) {
      // A synchronous error must seal the writer just like a worker error.
      // In particular, never replay rejected rows after a path is restored.
      this.failed = true;
      throw error;
    }
  }
  private send(immediate: boolean) {
    const rows = this.rows;
    if (this.check() !== this.scope.workspace) throw Error("Workspace changed");
    if (!this.writer && (immediate || rows.length === 1)) {
      write(this.db, this.scope, rows, this.check);
    } else {
      if (!this.writer) {
        const writer = (this.writer = new Worker(
          new URL("./activity.js", import.meta.url),
          {
            workerData: {
              type: "dovetail-display-writer",
              scope: this.scope,
              ack: this.ack,
            },
            execArgv: [],
            env: {},
          },
        ));
        writer.on("error", () => {
          this.failed = true;
        });
        writer.on("exit", () => {
          if (this.writer === writer) this.failed = true;
        });
        writer.on("message", (n: number) => {
          if (n === this.sent) {
            this.pending = 0;
            writer.unref();
          }
        });
      }
      this.writer.ref();
      this.writer.postMessage({ rows, n: ++this.sent });
      this.pending += rows.length;
    }
    this.rows = [];
    if (this.pending >= 256) this.wait();
  }
  private wait() {
    const deadline = performance.now() + 15000;
    for (;;) {
      const completed = Atomics.load(this.ack, 0);
      this.assertHealthy();
      if (completed === this.sent) break;
      if (
        Atomics.wait(
          this.ack,
          0,
          completed,
          Math.max(0, deadline - performance.now()),
        ) === "timed-out"
      ) {
        this.failed = true;
        throw Error(
          "Activity journal timeout. Reopen session before proceeding.",
        );
      }
    }
    this.pending = 0;
  }
  fence() {
    this.flush(true);
    if (this.pending) this.wait();
  }
  close() {
    try {
      this.fence();
      if (this.writer) {
        this.writer.postMessage({ rows: null, n: ++this.sent });
        this.wait();
      }
    } finally {
      clearTimeout(this.timer);
      if (this.writer) {
        if (this.failed || Atomics.load(this.ack, 0) < 0)
          void this.writer.terminate();
        this.writer.unref();
        this.writer = undefined;
      }
    }
  }
}
