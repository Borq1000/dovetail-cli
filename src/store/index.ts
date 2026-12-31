import { ActivityWriter } from "./activity.js";
import type { QueueItem } from "../queue.js";
import type { HttpReceipt } from "./attempts.js";
import {
  observation,
  selectNotes,
  sourcePreview,
  type Selection,
} from "./focus.js";
import { WorkspaceBinding } from "../security/workspace.js";
import { fireHook, completionPolicy } from "../extensions/hooks.js";
import { completionEvidence, type Completion } from "./completion.js";
import { Board } from "../runtime/board.js";
import { FailedChecks } from "./failed-checks.js";
import { Knowledge } from "./memory.js";
import { usageTotals, usageBreakdown, type Breakdown } from "./metrics.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Journal, MAX, sha } from "../tools/files.js";
import { dataHome, historyIdentity, open, projectSpendKey } from "./schema.js";
import { checkCommand } from "../core/check-command.js";
import type { Goal } from "../core/index.js";
import {
  projectChecks,
  projectEvent,
  projectReceipts,
  receiptScope,
  updateSummary,
  type EvidenceView,
  render,
  summarize,
  trimLogs,
  type Event,
  type Summary,
} from "./context.js";
import {
  BudgetError,
  COMPLETION_REQUESTS,
  strictReservation,
  validCeilingExpiry,
  settlement,
  type Attribution,
  type AncestorQuota,
  price,
  cap,
  type Usage,
  type Tariff,
  type Limit,
} from "./ledger.js";
export * from "./ledger.js";
export * from "./context.js";
export { dataHome };

export interface Session {
  id: string;
  name: string;
  profile: string;
  mode: string;
  parent: string | null;
  updated: number;
  readOnly: boolean;
  archived?: boolean;
}
// Derive the archive flag only for user-facing session snapshots. Ordinary
// event writes check ownership frequently and need no history scan.
const sessionSnapshot = `SELECT *, coalesce((
  SELECT json_extract(data,'$.archived') FROM events
  WHERE session=sessions.id AND type='session.archive'
  ORDER BY seq DESC LIMIT 1
),0) archived FROM sessions`;
function alive(pid: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// Only the reservation defines who spent the funds and which quota applies.
// In particular, json_patch on a failed call would otherwise delete an
// existing owner if the adapter returned a null ID.
const receiptFields = new Set([
  "completed", "rejected", "recipient", "retries", "httpAttempts",
  "durationMs", "firstMs", "firstTextMs", "lastTextMs", "toolOutput",
  "requestBytes", "imageBytes", "width", "height",
]);
function receiptMetadata(meta: object) {
  return Object.fromEntries(
    Object.entries(meta).filter(([key]) => receiptFields.has(key)),
  );
}

type WorkerLimit = AncestorQuota & { teamId?: string; currency?: string };

export class Store {
  readonly root: string;
  private readonly binding: WorkspaceBinding;
  private get workspace() {
    return this.binding.check();
  }
  private readonly owner = randomUUID();
  // Only reservations dispatched by this writer can still be active. A new
  // writer must first acquire the session after the previous writer exits.
  private readonly inFlight = new Map<
    string,
    {
      session: string;
      accountPolicy?: string;
      expiresAt?: string;
      checkedLimit?: Limit;
      workers: WorkerLimit[];
      period?: string;
    }
  >();
  private assertIdle(id: string) {
    for (const { session } of this.inFlight.values())
      if (session === id) throw Error("Session has a live request");
  }
  private readonly db;
  private readonly patchHome?: string;
  private readonly history?: string;
  private display?: ActivityWriter;
  readonly knowledge: Knowledge;
  constructor(
    root: string,
    home = dataHome(),
    private readonly redact: (s: string) => string = (s) => s,
  ) {
    this.root = realpathSync.native(root);
    this.binding = new WorkspaceBinding(this.root, home);
    this.db = open(this.root, home);
    this.knowledge = new Knowledge(
      this.db,
      () => this.workspace,
      (id, write) => ({ reset: Number(this.get(id, write).reset) }),
      (value) => this.encode(value),
      (fn) => this.transaction(fn),
    );
    if (home !== ":memory:") {
      try {
        this.patchHome = realpathSync.native(home);
        this.history = historyIdentity(this.root, this.patchHome);
      } catch (error) {
        this.db.close();
        throw error;
      }
    }
  }
  private encode(data: unknown) {
    return JSON.stringify(data ?? null, (key, value) => {
      if (
        /^(api[_-]?key|authorization|access[_-]?token|password|secret|private[_-]?key|encrypted_content)$/i.test(
          key,
        )
      )
        return "[redacted]";
      if (typeof value === "string")
        return this.redact(value).replace(
          /Bearer\s+[^\s"']+|\bsk-[a-zA-Z0-9_-]{12,}/gi,
          "[redacted]",
        );
      return value;
    });
  }
  appendActivity<T>(session: string, turn: string, data: T): T {
    if (!this.patchHome || !this.history)
      return this.append(session, "runtime.activity", data, turn).data;
    this.get(session, true);
    this.display ??= new ActivityWriter(
      this.db,
      {
        root: this.root,
        home: this.patchHome,
        owner: this.owner,
        workspace: this.workspace,
        history: this.history,
        identity: this.binding.identity,
      },
      () => this.workspace,
    );
    const json = this.encode(data);
    this.display.push({ session, turn, time: Date.now(), json });
    return JSON.parse(json) as T;
  }
  private transaction<T>(fn: () => T, mode: "write" | "read" = "write") {
    this.display?.fence();
    this.db.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private get(id: string, write = false, details = false) {
    const projection = details ? sessionSnapshot : "SELECT * FROM sessions";
    const row = this.db
      .prepare(projection + " WHERE workspace=? AND id=?")
      .get(this.workspace, id);
    if (!row) throw Error("Unknown session for this workspace");
    if (write && row.owner !== this.owner)
      throw Error("Read-only session. Fork to continue.");
    return row;
  }
  private snapshot(id: string) {
    return this.view(this.get(id, false, true));
  }
  private view(row: any): Session {
    const { id, name, parent, profile, mode, updated, owner, pid } = row;
    return {
      id,
      name,
      parent,
      profile,
      mode,
      updated,
      readOnly: owner !== this.owner && alive(pid),
      ...(row.archived ? { archived: true } : {}),
    };
  }
  list() {
    this.display?.fence();
    return this.db
      .prepare(
        sessionSnapshot + " WHERE workspace=? ORDER BY updated DESC,rowid DESC",
      )
      .all(this.workspace)
      .map((r) => this.view(r));
  }
  archive(id: string, archived: boolean) {
    return this.transaction(() => {
      this.record(id, "session.archive", { archived }, randomUUID());
      return this.snapshot(id);
    });
  }
  search(query: string) {
    const text = query.trim().toLowerCase();
    if (!text) return this.list();
    const found = new Set<string>();
    // Search decoded values. JSON syntax escapes quotes and Windows paths,
    // and field names such as "content" would match every conversation.
    const messages = this.db.prepare(`
      SELECT e.session, j.atom FROM sessions s JOIN events e ON e.session=s.id
      JOIN json_tree(e.data) j
      WHERE s.workspace=? AND e.type IN ('message.user','message.assistant','decision')
        AND j.type='text' AND (e.type='decision' OR j.fullkey='$.content')
    `);
    for (const row of messages.iterate(this.workspace)) {
      if (String(row.atom).toLowerCase().includes(text))
        found.add(String(row.session));
    }
    return this.list().filter(
      (s) =>
        found.has(s.id) ||
        [s.name, s.profile, s.id].some((x) => x.toLowerCase().includes(text)),
    );
  }
  messageHistory(id: string, query: string, before = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(before) || before < 1)
      throw Error("Use /history [--before SEQ] [text]");
    return this.transaction(() => {
      const reset = Number(this.get(id).reset);
      const needle = query.toLowerCase();
      const items = [];
      let earlier = false;
      // Scan only dialogue rows. Stop after the first extra match so the
      // terminal never loads an entire log just to display a page.
      const rows = this.db.prepare(`
        SELECT seq,time,type,json_extract(data,'$.content') AS content FROM events
        WHERE session=? AND seq<? AND type IN ('message.user','message.assistant')
        ORDER BY seq DESC`);
      for (const row of rows.iterate(id, before)) {
        const text = String(row.content ?? "");
        if (!text.toLowerCase().includes(needle)) continue;
        if (items.length === 100) {
          earlier = true;
          break;
        }
        const seq = Number(row.seq);
        items.push({
          seq,
          time: String(row.time),
          role: String(row.type),
          text,
          rewindable: seq > reset,
        });
      }
      return { items: items.reverse(), earlier };
    }, "read");
  }
  previewRewind(id: string, until: number) {
    this.display?.fence();
    const reset = Number(this.get(id, true).reset);
    this.assertIdle(id);
    this.assertGoalReady(id);
    if (Number.isSafeInteger(until) && until > reset) {
      const row = this.db
        .prepare(`
          SELECT type,json_extract(data,'$.content') AS content FROM events
          WHERE session=? AND seq=? AND type IN ('message.user','message.assistant')`)
        .get(id, until);
      if (row)
        return {
          session: id,
          through: until,
          role: row.type,
          preview: String(row.content ?? "").slice(0, 500),
        };
    }
    throw Error("Choose a visible message sequence from /history");
  }
  rewind(id: string, until: number) {
    return this.transaction(() => {
      this.previewRewind(id, until);
      const session = this.get(id, true);
      const messages = this.visibleMessages(id, until);
      const next = this.insert(String(session.profile), "plan", id);
      const turn = randomUUID();
      this.record(
        next.id,
        "session.rewind",
        { id, until, filesChanged: false },
        turn,
      );
      for (const event of messages)
        this.record(
          next.id,
          event.type,
          { content: String(event.data.content) },
          turn,
        );
      return next;
    });
  }
  private insert(profile: string, mode: string, parent: string | null = null) {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO sessions(id,workspace,name,profile,mode,parent,updated,pid,owner) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        this.workspace,
        "",
        profile,
        mode,
        parent,
        Date.now(),
        process.pid,
        this.owner,
      );
    this.db
      .prepare("INSERT INTO budget_members VALUES(?,?)")
      .run(id, parent ? this.account(parent) : id);
    return this.snapshot(id);
  }
  private account(id: string) {
    const row = this.db
      .prepare("SELECT account FROM budget_members WHERE session=?")
      .get(id);
    if (!row) throw Error("Missing budget account");
    return String(row.account);
  }
  budget(id: string): Limit | undefined {
    this.get(id);
    const row = this.db
      .prepare("SELECT policy FROM budget_limits WHERE account=?")
      .get(this.account(id));
    return row ? JSON.parse(String(row.policy)) : undefined;
  }
  private periodCost(id: string, field: "day" | "month", started: number) {
    const date = new Date(started);
    date.setUTCHours(0, 0, 0, 0);
    if (field === "month") date.setUTCDate(1);
    const row = this.db
      .prepare(
        "SELECT sum(CASE WHEN finished IS NULL THEN reserved ELSE cost END) total FROM ledger JOIN budget_members USING(session) WHERE account=? AND (started>=? OR finished IS NULL)",
      )
      .get(this.account(id), date.getTime())!;
    return Number(row.total);
  }
  private completionBalance(id: string, currency: string) {
    let micros = 0;
    for (const row of this.db
      .prepare(
        "SELECT h.currency,h.micros,s.pid FROM completion_holds h JOIN sessions s ON h.session=s.id AND h.writer=s.owner JOIN budget_members b ON b.session=s.id WHERE b.account=?",
      )
      .iterate(this.account(id))) {
      if (!alive(Number(row.pid))) continue;
      if (row.currency !== currency)
        throw new BudgetError("Mismatched completion hold currency");
      micros += Number(row.micros);
      if (!Number.isSafeInteger(micros))
        throw new BudgetError("Invalid completion hold");
    }
    return micros;
  }
  releaseCompletion(id: string, key: string) {
    this.display?.fence();
    this.db
      .prepare(
        "DELETE FROM completion_holds WHERE id=? AND session=? AND writer=?",
      )
      .run(key, id, this.owner);
  }
  budgetStatus(id: string, budget?: Limit) {
    const ceiling = this.budget(id);
    const conflict = !!(
      ceiling &&
      budget &&
      ceiling.currency !== budget.currency
    );
    const limit =
      ceiling && (!budget || conflict || ceiling.maxCost < budget.maxCost)
        ? ceiling
        : budget;
    if (!limit) return undefined;
    const usage = this.usage(id);
    const { spentMicros = 0, reservedMicros = 0 } =
      usage.byCurrency[limit.currency] || {};
    const mixed =
      conflict ||
      usage.unpriced ||
      Object.keys(usage.byCurrency).some((c) => c !== limit.currency);
    const now = Date.now();
    const completionMicros = this.completionBalance(id, limit.currency);
    let remaining = cap(limit) - spentMicros - reservedMicros;
    const windows: Partial<Record<"day" | "month", number>> = {};
    for (const field of ["day", "month"] as const) {
      const maximum = Math.min(
        budget?.[field] ?? Infinity,
        ceiling?.[field] ?? Infinity,
      );
      if (maximum === Infinity) continue;
      windows[field] = maximum;
      remaining = Math.min(
        remaining,
        cap({ ...limit, maxCost: maximum }) - this.periodCost(id, field, now),
      );
    }
    const frozen = this.unreviewedOverrun(id) !== undefined;
    return {
      ...limit,
      ...windows,
      ...(completionMicros ? { completionMicros } : {}),
      ...(ceiling?.strict || budget?.strict
        ? { basis: "declared-provider-ceiling", strict: true }
        : usage.calls
          ? { basis: "local-estimate" }
          : {}),
      ...(mixed || spentMicros + reservedMicros <= cap(limit)
        ? {}
        : { overrunMicros: spentMicros + reservedMicros - cap(limit) }),
      ...(frozen ? { frozen: true } : {}),
      ...(conflict ? { conflictingCurrency: budget!.currency } : {}),
      spentMicros,
      reservedMicros,
      remainingMicros: mixed
        ? null
        : frozen
          ? 0
          : Math.max(0, remaining - completionMicros),
    };
  }
  clearSession(id: string, profile: string) {
    return this.transaction(() => {
      this.get(id);
      const next = this.insert(profile, "plan");
      // Reset conversation, never refund the expense of the previous turn.
      this.db
        .prepare("UPDATE budget_members SET account=? WHERE session=?")
        .run(this.account(id), next.id);
      return next;
    });
  }
  create(profile: string, mode = "plan") {
    return this.transaction(() => this.insert(profile, mode));
  }
  resume(prefix = "--last") {
    return this.transaction(() => {
      const rows =
        prefix === "--last"
          ? this.db
              .prepare(
                sessionSnapshot +
                  // Early project notes and interrupted plans could be the
                  // only meaningful event, without setting the session flag.
                  " WHERE workspace=? AND archived=0 AND (meaningful=1 OR EXISTS (" +
                  " SELECT 1 FROM events e WHERE e.session=sessions.id AND e.type='plan.started'" +
                  " ) OR EXISTS (" +
                  " SELECT 1 FROM project_refs p WHERE p.workspace=sessions.workspace" +
                  " AND p.session=sessions.id AND (p.kind GLOB 'note:*'" +
                  " OR p.kind GLOB 'issue:*' OR p.kind GLOB 'resolved:*')" +
                  " )) ORDER BY updated DESC,rowid DESC LIMIT 1",
              )
              .all(this.workspace)
          : this.db
              .prepare(
                sessionSnapshot +
                  " WHERE workspace=? AND substr(id,1,length(?))=? LIMIT 2",
              )
              .all(this.workspace, prefix, prefix);
      if (!rows.length) throw Error("No matching session in this workspace");
      if (rows.length !== 1) throw Error("Ambiguous session ID");
      const s = this.view(rows[0]);
      if (!s.readOnly)
        this.db
          .prepare("UPDATE sessions SET pid=?,owner=? WHERE id=?")
          .run(process.pid, this.owner, s.id);
      return s;
    });
  }
  update(
    id: string,
    changes: Partial<Pick<Session, "name" | "profile" | "mode">>,
    consent?: { plan: Event; turn: string },
  ) {
    return this.transaction(() => {
      const s = this.view(this.get(id, true));
      if (changes.profile && changes.profile !== s.profile)
        throw Error("Use transfer for profile changes");
      if (changes.mode === "build" && (s.mode !== "build" || consent)) {
        // A crash cannot leave behind a reusable approval without the mode
        // switch. A newer attempt also supersedes any earlier successful one.
        const pending = this.pendingPlan(id);
        if (pending || consent) {
          if (
            !consent ||
            pending?.type !== "plan.proposed" ||
            !isDeepStrictEqual(pending, consent.plan)
          )
            throw Error("Review the current plan before entering build");
          this.record(
            id,
            "plan.approved",
            { version: pending.seq, revision: pending.data.revision },
            consent.turn,
          );
        }
      }
      this.db
        .prepare("UPDATE sessions SET name=?, mode=? WHERE id=?")
        .run(this.redact(changes.name ?? s.name), changes.mode ?? s.mode, id);
      return this.snapshot(id);
    });
  }
  pendingPlan(id: string): Event | undefined {
    this.get(id);
    const row = this.db
      .prepare(
        "SELECT seq,turnId,time,type,data FROM events WHERE session=? AND type IN ('plan.started','plan.proposed','plan.approved','plan.discarded') ORDER BY seq DESC LIMIT 1",
      )
      .get(id);
    if (row && (row.type === "plan.started" || row.type === "plan.proposed"))
      return { ...row, data: JSON.parse(String(row.data)) } as Event;
  }
  planVersions(id: string, version?: number): Event[] {
    this.get(id);
    // Review should not have to load every tool log after compaction.
    const select =
      "SELECT seq,turnId,time,type,data FROM events WHERE session=? AND type='plan.proposed'";
    const rows = version === undefined
      ? this.db.prepare(select + " ORDER BY seq").all(id)
      : this.db.prepare(select + " AND seq=?").all(id, version);
    return rows.map((row) => ({ ...row, data: JSON.parse(String(row.data)) }) as Event);
  }
  release(id: string) {
    this.display?.fence();
    this.assertIdle(id);
    this.db
      .prepare("UPDATE sessions SET pid=NULL,owner=NULL WHERE id=? AND owner=?")
      .run(id, this.owner);
  }
  close() {
    try {
      this.display?.close();
    } finally {
      try {
        this.db
          .prepare("UPDATE sessions SET pid=NULL,owner=NULL WHERE owner=?")
          .run(this.owner);
      } finally {
        this.db.close();
      }
    }
  }
  fork(id: string) {
    let created: string | undefined;
    try {
      return this.transaction(() => {
        const row = this.get(id);
        this.assertResolved();
        const s = this.insert(String(row.profile), String(row.mode), id);
        this.db
          .prepare(
            "INSERT INTO events SELECT ?,seq,turnId,time,type,data FROM events WHERE session=? AND type NOT GLOB 'runtime.*' AND type NOT GLOB 'job.*' AND type NOT IN ('session.archive','provider.http')",
          )
          .run(s.id, id);
        this.db
          .prepare(
            "INSERT INTO summaries SELECT ?,upto,body FROM summaries WHERE session=?",
          )
          .run(s.id, id);
        this.db
          .prepare(
            "INSERT INTO ops SELECT ?,operationId,args,started,result,finished FROM ops WHERE session=?",
          )
          .run(s.id, id);
        this.db
          .prepare("UPDATE sessions SET reset=?,meaningful=? WHERE id=?")
          .run(row.reset!, row.meaningful!, s.id);
        this.forkPatches(id, s.id, (dir) => {
          created = dir;
        });
        return s;
      });
    } catch (error) {
      if (created) rmSync(created, { recursive: true, force: true });
      throw error;
    }
  }
  /** Link only state blobs referenced by applied edits. No workspace files or
   * undo rights cross the fork. Journal writes replace blobs atomically, so
   * either branch may be deleted or edited without changing the other. */
  private forkPatches(
    parent: string,
    child: string,
    created: (dir: string) => void,
  ) {
    if (!this.patchHome) return;
    const patches = join(this.patchHome, "patches");
    const project = join(patches, sha(this.workspace));
    const source = join(project, sha(parent));
    const destination = join(project, sha(child));
    for (const dir of [patches, project, source]) {
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st) return;
      if (!st.isDirectory() || realpathSync.native(dir) !== dir)
        throw Error("Unsafe patch state");
    }
    for (const file of [
      join(project, "writer.sqlite"),
      join(source, "history.json"),
    ]) {
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (st && (!st.isFile() || st.nlink !== 1))
        throw Error("Unsafe patch journal");
    }
    new Journal(this.root, this.patchHome, parent).lock((history) => {
      if (history.pending) throw Error("Recover pending patch before forking");
      const inherited = [...(history.inherited ?? []), ...history.done];
      if (!inherited.length && !history.points.length) return;
      const hashes = new Set<string>();
      for (const tx of inherited)
        for (const change of tx.changes) {
          for (const v of [change.before, change.after]) {
            if (!v || v.directory) continue;
            if (typeof v.hash !== "string" || !/^[a-f0-9]{64}$/.test(v.hash))
              throw Error("Invalid snapshot ID");
            hashes.add(v.hash);
          }
        }
      mkdirSync(destination, { mode: 0o700 });
      created(destination);
      for (const hash of hashes) {
        const path = join(source, hash);
        const st = lstatSync(path);
        if (!st.isFile() || st.size > MAX || sha(readFileSync(path)) !== hash)
          throw Error("Invalid patch snapshot");
        linkSync(path, join(destination, hash));
      }
      writeFileSync(
        join(destination, "history.json"),
        JSON.stringify({
          inherited,
          done: [],
          redo: [],
          points: history.points,
        }),
        { flag: "wx", mode: 0o600, flush: true },
      );
    });
  }
  private record(id: string, type: string, data: unknown, turnId: string) {
    this.get(id, true);
    // A reviewer can be reopened after verification, even on unchanged
    // bytes. Fence both automatic and manual receipts, with or without hooks.
    if (type === "task.queue") {
      const task = data as { id: string; state: string };
      if (
        (task.state === "awaiting_confirmation" || task.state === "completed") &&
        new Board(this, id).pendingFor(task.id)
      )
        throw Object.assign(Error("Unfinished assignments • inspect /board"), {
          code: 6,
        });
    }
    const seq =
      Number(
        this.db
          .prepare("SELECT max(seq) AS n FROM events WHERE session=?")
          .get(id)!.n,
      ) + 1;
    const time = new Date().toISOString();
    const json = this.encode(data);
    this.db
      .prepare("INSERT INTO events VALUES(?,?,?,?,?,?)")
      .run(id, seq, turnId, time, type, json);
    if (type === "budget") {
      const limit = JSON.parse(json) as Limit;
      if (!limit || !limit.currency) throw new BudgetError("Missing currency");
      cap(limit);
      for (const field of ["day", "month"] as const)
        if (limit[field] !== undefined)
          cap({ ...limit, maxCost: limit[field] });
      this.db
        .prepare("INSERT OR REPLACE INTO budget_limits VALUES(?,?)")
        .run(this.account(id), json);
    }
    const meaningful =
      type === "project.note" ||
      type === "project.issue" ||
      /^(worker\.|runtime\.|message\.|goal\.|plan\.|tool\.|operation\.|task\.|user$|prompt$)/.test(
        type,
      ) ||
      (type === "context.reset" && !!JSON.parse(json)?.content);
    if (meaningful)
      this.db
        .prepare("UPDATE sessions SET meaningful=1, updated=? WHERE id=?")
        .run(Date.now(), id);
    const event = { seq, time, turnId, type, data: JSON.parse(json) };
    this.knowledge.observe(id, event);
    return event;
  }
  append(
    id: string,
    type: string,
    data: unknown,
    turnId: string = randomUUID(),
  ): Event {
    return this.transaction(() => {
      // Keep the unresolved-effect check in the same writer transaction as the receipt.
      if (
        type === "task.queue" &&
        ["active", "awaiting_confirmation", "completed"].includes(
          (data as { state: string }).state,
        )
      )
        this.assertResolved();
      return this.record(id, type, data, turnId);
    });
  }
  /** A queue approval covers exactly the reviewed data. A competing writer
   * can change the project while BEGIN IMMEDIATE waits. Recheck under lock. */
  appendProposal(id: string, item: QueueItem, verify: () => void) {
    return this.transaction(() => {
      const event = this.record(id, "task.queue", item, randomUUID());
      if (!isDeepStrictEqual(event.data, item))
        throw Error("Sensitive proposal cannot be saved");
      verify();
      return event;
    });
  }
  /** Never expose a tool result without the corresponding recovery state. */
  appendStep(
    id: string, turnId: string, result: Record<string, unknown>, goal: Goal,
    type: "goal.updated" | "plan.updated" | "review.updated" | "ask.updated" | "build.updated" = "goal.updated",
  ) {
    return this.transaction(() => {
      const observation = this.record(id, "tool.result", result, turnId);
      const snapshot = this.record(id, type, goal, turnId);
      return { observation, snapshot };
    });
  }
  /** One local commit, including any follow-up drafts. Never replay a
   * post-action rule on resume or after a policy change. */
  appendCompletion(id: string, completion: Completion, canRead: () => boolean) {
    const { type, data, turn } = completion;
    const policy = completionPolicy(this, id);
    // A competing writer can commit between the queue's last check and
    // BEGIN IMMEDIATE. Approval must stay bound to the reviewed evidence
    // even when the user has no TaskCompleted hook installed.
    return this.transaction(() => {
      const event = this.record(id, type, data, turn ?? randomUUID());
      const evidence = completionEvidence(
        this,
        id,
        event,
        canRead,
        completion.type === "state.changed" && completion.machineContract,
      );
      if (!policy) return event;
      this.record(
        id,
        "hook.event",
        {
          event: "TaskCompleted",
          ...evidence,
          blocked: false,
          messages: policy.messages,
        },
        evidence.attemptId,
      );
      for (const item of policy.followups)
        this.record(id, "task.queue", item, randomUUID());
      return event;
    });
  }
  private assertMailHandled(id: string) {
    const pending = new Set<string>();
    for (const { type, data } of this.runtimeEvents(id)) {
      if (type === "runtime.mail")
        for (const entry of data.items) pending.add(entry.id);
      if (
        type === "runtime.receipt" &&
        ["accepted", "cancelled"].includes(data.state)
      )
        for (const key of data.ids) pending.delete(key);
    }
    if (pending.size)
      throw Error(
        "Unconfirmed instructions in " + id + " • /mail, /mail cancel ID",
      );
  }
  // A session writer can rebuild its Team while an earlier channel still
  // holds a dispatch. Fence the attempt and mailbox in the same commit.
  saveTeam(
    id: string,
    expected: number,
    type: "runtime.member" | "runtime.mail" | "runtime.receipt",
    data: unknown,
    turnId: string = randomUUID(),
  ) {
    return this.transaction(() => {
      const reset = this.get(id, true).reset!;
      const latest = this.db
        .prepare(
          `SELECT seq FROM events WHERE session=? AND seq>?
           AND type IN ('runtime.member','runtime.mail','runtime.receipt')
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(id, reset);
      if (Number(latest?.seq ?? 0) !== expected)
        throw Error("Stale team. Reopen session before retrying");
      return this.record(id, type, data, turnId);
    });
  }
  saveBoard(
    id: string,
    expected: number,
    jobs: unknown[],
    goalId?: string,
    commandId?: string,
  ) {
    return this.transaction(() => {
      const reset = this.get(id, true).reset!;
      const current = this.db
        .prepare(
          "SELECT MAX(seq) AS version FROM events WHERE session=? AND seq>? AND type='runtime.board'",
        )
        .get(id, reset)?.version;
      if (Number(current ?? 0) !== expected)
        throw Error("Stale task board. Reload before retry");
      // The board may have advanced all the way to reported before a plan
      // or retry is replayed. Keep its identity on the original snapshot.
      if (
        commandId &&
        this.db
          .prepare(
            "SELECT 1 FROM events WHERE session=? AND seq>? AND type='runtime.board' AND turnId=? LIMIT 1",
          )
          .get(id, reset, commandId)
      )
        throw Error("Duplicate board command. Inspect team_board");
      // Stopping a goal changes the queue, not the board version. Check
      // both in this transaction. Failure cleanup and discard stay possible.
      if (goalId) {
        const owner = this.db
          .prepare(
            "SELECT json_extract(data,'$.state') AS state FROM events WHERE session=? AND seq>? AND type='task.queue' AND json_extract(data,'$.id')=? ORDER BY seq DESC LIMIT 1",
          )
          .get(id, reset, goalId);
        if (owner?.state === "cancelled")
          throw Error("Goal cancelled. Inspect /board or use /board discard");
      }
      return this.record(id, "runtime.board", { jobs }, commandId ?? randomUUID());
    });
  }
  // The key belongs to a delivery, not a provider call ID or queued text.
  // A failed notification is terminal too. Never retry its drafts on replay.
  appendHook(
    id: string,
    type: "hook.event" | "hook.failure" | "worker.hook_pending",
    data: { event: string; [key: string]: unknown },
    turnId: string,
    drafts: QueueItem[] = [],
  ) {
    return this.transaction(() => {
      this.get(id, true);
      const seen = this.db.prepare(
        `SELECT seq,turnId,time,type,data FROM events WHERE session=? AND turnId=?
         AND type IN ('hook.event','hook.failure','worker.hook_pending')
         AND json_extract(data,'$.event')=? LIMIT 1`,
      ).get(id, turnId, data.event);
      if (seen) return { ...seen, data: JSON.parse(String(seen.data)) } as Event;
      const event = this.record(id, type, data, turnId);
      for (const draft of drafts) {
        if (type !== "hook.event" || draft.state !== "queued")
          throw Error("Invalid hook draft");
        this.record(id, "task.queue", draft, randomUUID());
      }
      return event;
    });
  }
  hookEvents(id: string): Event[] {
    this.display?.fence();
    this.get(id);
    return this.db
      .prepare(
        "SELECT seq,turnId,time,type,data FROM events WHERE session=? AND (type GLOB 'hook.*' OR type='worker.hook_pending') ORDER BY seq",
      )
      .all(id)
      .map((r) => ({ ...r, data: JSON.parse(String(r.data)) }) as Event);
  }
  runtimeEvents(id: string): Event[] {
    this.display?.fence();
    const session = this.get(id);
    return this.db
      .prepare(
        "SELECT seq,turnId,time,type,data FROM events WHERE session=? AND seq>? AND type GLOB 'runtime.*' AND json_valid(data) ORDER BY seq",
      )
      .all(id, session.reset!)
      .map((r) => ({ ...r, data: JSON.parse(String(r.data)) }) as Event);
  }
  recordHttp(id: string, receipt: HttpReceipt) {
    this.transaction(() => {
      this.record(id, "provider.http", receipt, receipt.request);
      if (!receipt.charge) return;
      // Keep the projection in the same commit as the event, even if the
      // process exits before settlement. An intent alone proves no dispatch.
      const observed =
        receipt.result !== "intent" && receipt.result !== "withheld";
      const attempts = observed ? receipt.number : receipt.number - 1;
      this.db
        .prepare(
          "UPDATE ledger SET meta=json_set(coalesce(meta,'{}'),'$.httpAttempts',?) WHERE id=? AND session=? AND finished IS NULL",
        )
        .run(attempts, receipt.charge, id);
    });
  }
  transportCharges(id: string) {
    this.display?.fence();
    this.get(id);
    return this.db
      .prepare(`SELECT id,finished,cost,reserved,currency,
        json_extract(meta,'$.completed') AS completed,
        json_extract(meta,'$.goalId') AS goalId,
        json_extract(meta,'$.strategyRun') AS strategyRun,
        json_extract(meta,'$.taskId') AS taskId,
        json_extract(meta,'$.teamId') AS teamId,
        json_extract(meta,'$.agentId') AS agentId,
        json_extract(meta,'$.attemptId') AS attemptId,
        json_extract(meta,'$.role') AS role
        FROM ledger WHERE session=?`)
      .all(id);
  }
  transportEvents(id: string) {
    this.display?.fence();
    this.get(id);
    return this.db
      .prepare("SELECT data FROM events WHERE session=? AND type='provider.http' ORDER BY seq")
      .all(id).map((r)=>({data:JSON.parse(String(r.data))}));
  }
  // A sequence cursor stays stable when another participant appends a receipt.
  // Never deserialize a session transcript or return arbitrary event payloads.
  approvalHistory(id: string, before = Number.MAX_SAFE_INTEGER) {
    this.display?.fence();
    this.get(id);
    if (!Number.isSafeInteger(before) || before < 1)
      throw Error("Use /approvals history [before-sequence]");
    const rows = this.db.prepare(`
      SELECT seq,time,type,data FROM events WHERE session=? AND seq<? AND type IN (
        'permission.decision','permission.automatic','permission.worker',
        'permission.rule','runtime.approval','extension.review'
      ) ORDER BY seq DESC LIMIT 26`).all(id, before);
    const more = rows.length > 25;
    if (more) rows.pop();
    const results = new Map<string, {outcome: string; revoked: boolean}>();
    if (rows.length) {
      const cursor = Number(rows.at(-1)!.seq);
      for (const result of this.db.prepare(`
        SELECT turnId,data FROM events WHERE session=? AND seq>?
        AND type='permission.outcome'
        AND turnId IN (SELECT json_extract(data, '$.operationId') FROM events
          WHERE session=? AND seq>=? AND seq<? AND type IN
          ('permission.decision','permission.automatic','permission.worker'))`)
        .all(id, cursor, id, cursor, before)) {
        const {outcome, revoked} = JSON.parse(String(result.data));
        results.set(String(result.turnId), {outcome, revoked});
      }
    }
    const items = rows.reverse().map(({seq,time,type,data: raw}) => {
      const data = JSON.parse(String(raw));
      if (type === "extension.review") {
        const {kind, source, digest, decision, stage} = data;
        return {seq, time, kind, source, digest, decision, stage};
      }
      const {agent,batch,operation,operationId,name,effect,approved,decision,
        attempt,reason,rule,risk,request,mode,permission,scope,source,sandbox,count} = data;
      const result = results.get(operationId);
      return {seq,time,agent: agent ?? (operationId ? "main" : undefined),batch,operation,operationId,name,effect,approved,decision,
        attempt,reason,rule,risk,request,mode,permission,scope,source,sandbox,count,
        outcome: result?.outcome ?? (operationId ? "unknown" : undefined),
        revoked: result?.revoked};
    });
    return {items, earlier: more ? "/approvals history " + items[0]!.seq : undefined};
  }
  // Only the owning job supervisor needs local log archives. Keep them out
  // of normal event consumers, including summaries and transcript exports.
  jobEvents(id: string) {
    this.display?.fence();
    this.get(id);
    return this.db
      .prepare("SELECT type,data FROM events WHERE session=? AND type GLOB 'job.*' ORDER BY seq")
      .all(id)
      .map(row => ({type:String(row.type), data:JSON.parse(String(row.data))}));
  }
  events(id: string, afterSeq = 0): Event[] {
    this.display?.fence();
    this.get(id);
    return this.db
      .prepare(
        "SELECT seq,turnId,time,type,data FROM events WHERE session=? AND seq>? ORDER BY seq",
      )
      .all(id, afterSeq)
      .map((r) => {
        const data = JSON.parse(String(r.data));
        if (r.type === "job.finished" && data) delete data.archive;
        return { ...r, data } as Event;
      });
  }
  // Local history can span profiles. A fresh handoff or rewind may only use
  // individual messages from the current side of the transfer boundary.
  visibleMessages(id: string, until = Number.MAX_SAFE_INTEGER) {
    this.display?.fence();
    return this.db
      .prepare(`
        SELECT seq,turnId,time,type,data FROM events
        WHERE session=? AND seq>? AND seq<=? AND type IN ('message.user','message.assistant')
        ORDER BY seq`)
      .all(id, this.get(id).reset!, until)
      .map((r) => ({ ...r, data: JSON.parse(String(r.data)) }) as Event);
  }
  transfer(
    id: string,
    profile: string,
    content: string,
    approvedGoal?: unknown,
  ) {
    return this.transaction(() => {
      if (this.unknown(id).length)
        throw Error("Resolve incomplete effects first");
      this.assertGoalReady(id);
      this.assertMailHandled(id);
      const board = this.runtimeEvents(id).findLast(
        (e) => e.type === "runtime.board",
      );
      if (
        board?.data.jobs.some((j: { state: string }) => j.state !== "reported")
      )
        throw Error(
          "Finish the current task board or /board discard before transfer",
        );
      const { seq } = this.record(
        id,
        "context.reset",
        { content },
        randomUUID(),
      );
      this.db
        .prepare("UPDATE sessions SET profile=?,reset=? WHERE id=?")
        .run(profile, seq, id);
      if (approvedGoal)
        this.record(id, "goal.updated", approvedGoal, randomUUID());
      return this.snapshot(id);
    });
  }
  summary(id: string): Summary | undefined {
    const row = this.db
      .prepare(
        "SELECT body FROM summaries WHERE session=? AND upto>=? ORDER BY upto DESC LIMIT 1",
      )
      .get(id, this.get(id).reset!);
    if (!row) return;
    const summary: Summary = JSON.parse(String(row.body));
    const view = this.views.get(id);
    if (view) updateSummary(summary, view);
    return summary;
  }
  goalPriority(id: string, goalId: string): number | undefined {
    const row = this.db
      .prepare(
        `SELECT json_extract(data,'$.priority') AS priority FROM events
         WHERE session=? AND seq>? AND type='task.queue' AND json_extract(data,'$.id')=?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(id, this.get(id).reset!, goalId);
    const priority = row?.priority;
    return typeof priority === "number" && Number.isSafeInteger(priority)
      ? priority
      : undefined;
  }
  private readonly views = new Map<string, EvidenceView>();
  currentGoal(id: string, queueId?: string): Goal | undefined {
    const row = this.db
      .prepare(
        `SELECT seq,turnId,data FROM events WHERE session=? AND seq>? AND type='goal.updated'
          AND (? IS NULL OR json_extract(data,'$.queueId')=?) ORDER BY seq DESC LIMIT 1`,
      )
      .get(id, this.get(id).reset!, queueId ?? null, queueId ?? null);
    if (!row) return;
    const data = JSON.parse(String(row.data));
    if (Array.isArray(data.doneEvidence)) {
      this.recoverFailedCheck(id, Number(row.seq), String(row.turnId), data);
      if (data.doneEvidence.length) {
        const failures = new FailedChecks();
        const later = this.db.prepare(
          `SELECT seq, CASE type WHEN 'tool.result' THEN json_extract(data,'$.check')
           ELSE json_extract(data,'$.result.check') END AS evidence
           FROM events WHERE session=? AND seq>? AND
           ((type='tool.result' AND json_type(data,'$.check')='object')
           OR (type='operation.finished' AND json_type(data,'$.result.check')='object'))
           ORDER BY seq`,
        );
        for (const event of later.iterate(id, row.seq))
          failures.observe(Number(event.seq), JSON.parse(String(event.evidence)));
        const vetoes = failures.after(Number(row.seq), data.doneEvidence, data.verification?.revision);
        if (vetoes.length) {
          data.doneEvidence.push(...vetoes);
          delete data.verification;
        }
      }
    }
    projectEvent(
      { seq: Number(row.seq), type: "goal.updated", data },
      this.views.get(id),
    );
    return data;
  }
  // The process ledger commits independently of appendStep. If the step
  // rolled back, retain a known failure on these bytes as a veto only. Do
  // not recreate a tool result, positive proof, log or regression baseline.
  private recoverFailedCheck(
    id: string,
    seq: number,
    turn: string,
    goal: Goal,
  ) {
    const [started, approved, finished] = this.db
      .prepare(
        `SELECT turnId,type,data FROM events WHERE session=? AND seq>? AND type IN
         ('tool.started','operation.approved','operation.finished','tool.result')
         ORDER BY seq LIMIT 3`,
      )
      .all(id, seq);
    if (
      started?.type !== "tool.started" ||
      started.turnId !== turn ||
      approved?.type !== "operation.approved" ||
      finished?.type !== "operation.finished" ||
      approved.turnId !== finished.turnId
    )
      return;
    const call = JSON.parse(String(started.data));
    const { args, operationId } = JSON.parse(String(approved.data));
    const receipt = JSON.parse(String(finished.data));
    const check = receipt.result?.check;
    if (
      operationId !== receipt.operationId ||
      !args?.spec ||
      args.name !== call.name ||
      !call.callId ||
      args.callId !== call.callId ||
      !check?.revision ||
      check.revision !== args.before ||
      !Number.isSafeInteger(check.exitCode) ||
      check.exitCode === 0
    )
      return;
    goal.doneEvidence.push({
      command: checkCommand(args.spec, check.command),
      revision: check.revision,
      exitCode: check.exitCode,
      stale: true,
      blockingOnly: true,
      summary: "",
    });
  }
  /** The caller supplies a revision only when the current policy permits reading.
   * Never apply a cached revision to observations produced after the snapshot. */
  refreshEvidence(id: string, current?: () => string) {
    this.display?.fence();
    const since = this.get(id).reset!;
    const through = Number(
      this.db.prepare("SELECT max(seq) n FROM events WHERE session=?").get(id)!
        .n,
    );
    this.views.delete(id);
    const latest = new Map<string, unknown>();
    for (const row of this.db
      .prepare(
        "SELECT json_extract(data,'$.check') evidence FROM events WHERE session=? AND seq>? AND seq<=? AND type='tool.result' AND json_type(data,'$.check')='object' ORDER BY seq",
      )
      .iterate(id, since, through)) {
      const check = JSON.parse(String(row.evidence));
      latest.set(check.command, check);
    }
    const goal = this.currentGoal(id);
    for (const check of goal?.doneEvidence ?? [])
      if (!check.stale && !latest.has(check.command))
        latest.set(check.command, check);
    const view: EvidenceView = { through };
    if (!latest.size && !goal?.verification) {
      // Older goal receipts can still appear in the visible history. Without
      // a current proof to refresh, project those as historical too.
      this.views.set(id, view);
      return false;
    }
    try {
      this.assertGoalReady(id);
      view.revision = current?.();
    } catch {
      // Incomplete enumeration or unreadable files cannot prove freshness.
    }
    this.views.set(id, view);
    return projectChecks([...latest.values(), goal?.verification], view);
  }
  private working(id: string) {
    const prior = this.summary(id);
    const events = this.events(id, prior?.to ?? Number(this.get(id).reset) - 1);
    projectReceipts(events);
    const view = this.views.get(id);
    if (view) for (const event of events) projectEvent(event, view);
    return { prior, events };
  }
  /** Build a fresh, reviewable handoff without committing another compact.
   * New user instructions since the last compact must not disappear merely
   * because there is too little log output to shrink the history again. */
  handoff(id: string) {
    this.assertResolved();
    const { events, prior } = this.working(id);
    // A short conversation may never shrink under /compact. Project it
    // directly for approval, without publishing a summary or running hooks.
    // A reset on its own is already reviewed text. Don't wrap it again.
    if (
      !prior &&
      !events.some(
        (e) =>
          (e.type === "message.user" && e.data.content) ||
          (e.type === "goal.updated" && e.data.objective),
      )
    )
      return;
    const preview = prior && !events.length
      ? prior
      : summarize(events, prior?.focus ?? "", prior, "handoff");
    // The recipient gets immutable display text. A future revision check in
    // that session cannot refresh these observations across context.reset.
    // Invalidate only the decoded preview, before showing it for approval.
    updateSummary(preview, { through: preview.to });
    return preview;
  }
  private noteSource(data: unknown) {
    const source = observation({
      type: "tool.result",
      data: JSON.parse(String(data)),
    });
    if (source) {
      source.text = JSON.parse(this.encode(source.text));
      return source;
    }
  }
  private *observations(id: string) {
    this.display?.fence();
    const reset = this.get(id).reset!;
    const rows = this.db.prepare(
      "SELECT seq,data FROM events WHERE session=? AND seq>? AND type='tool.result' ORDER BY seq DESC",
    );
    for (const row of rows.iterate(id, reset)) {
      const source = this.noteSource(row.data);
      if (source) yield { seq: Number(row.seq), ...source };
    }
  }
  compactSources(id: string, query = "") {
    return sourcePreview(this.observations(id), query);
  }
  compact(id: string, focus = "", selection?: Selection) {
    fireHook(this, id, "PreCompact", { kind: "session" });
    const result = this.transaction(() => {
      const reset = this.get(id, true).reset!;
      if (this.unknown(id).length) throw Error("Unresolved operation");
      const { events, prior } = this.working(id);
      let notes = prior?.focusNotes;
      if (selection) {
        const row = this.db.prepare(
          "SELECT data FROM events WHERE session=? AND seq>? AND seq=? AND type='tool.result'",
        );
        notes = selectNotes(notes, selection, (seq) => {
          const event = row.get(id, reset, seq);
          return event && this.noteSource(event.data);
        });
        // Removing notes need not wait for another turn. Keep a distinct
        // version without overwriting the previous summary or its sources.
        if (!events.length && prior && selection.exclude)
          events.push(
            this.record(
              id,
              "context.focus",
              { exclude: selection.exclude },
              randomUUID(),
            ),
          );
      }
      const summary = summarize(
        events,
        JSON.parse(this.encode(focus)),
        prior,
        "compact",
        notes,
      );
      const sourceCount = this.db
        .prepare(
          "SELECT count(*) n FROM events WHERE session=? AND seq>=? AND seq IN (SELECT value FROM json_each(?))",
        )
        .get(id, this.get(id).reset!, JSON.stringify(summary.sources))!.n;
      if (sourceCount !== summary.sources.length)
        throw Error("Missing summary source in recipient scope");
      this.db
        .prepare("INSERT INTO summaries VALUES(?,?,?)")
        .run(id, summary.to, JSON.stringify(summary));
      return JSON.parse(JSON.stringify(summary)) as Summary;
    });
    fireHook(this, id, "PostCompact", {
      kind: "session",
      from: result.from,
      to: result.to,
      bytes: Buffer.byteLength(result.text),
    });
    return result;
  }
  rawHandoff(id: string) {
    this.assertResolved();
    const { events, prior } = this.working(id);
    // A transfer is immutable text. The new session cannot refresh the
    // old evidence, so retire it in the preview before consent.
    const historical = { through: Number.MAX_SAFE_INTEGER };
    for (const event of events) projectEvent(event, historical);
    if (prior) updateSummary(prior, historical);
    return render(events, prior);
  }
  context(id: string) {
    const { events, prior } = this.working(id);
    return render(events, prior);
  }
  fit(id: string, availableBytes: number) {
    if (!Number.isSafeInteger(availableBytes) || availableBytes < 0)
      throw Error("Invalid context window");
    const { events, prior } = this.working(id);
    let text = render(events, prior);
    const originalBytes = Buffer.byteLength(text);
    let compacted = false;
    if (originalBytes >= availableBytes * 0.8 && events.length) {
      const trimmed = trimLogs(events, prior);
      if (Buffer.byteLength(trimmed) < originalBytes) text = trimmed;
      if (Buffer.byteLength(text) >= availableBytes * 0.8) {
        try {
          const focus = prior?.focus ?? "";
          const candidate = summarize(events, focus, prior);
          if (Buffer.byteLength(candidate.text) < Buffer.byteLength(text)) {
            text =
              Buffer.byteLength(candidate.text) <= availableBytes
                ? this.compact(id, focus).text
                : candidate.text;
            compacted = true;
          }
        } catch (e) {
          if (!(
            e instanceof Error &&
            /^(Missing objective or sources|Summary would not reduce context)$/.test(
              e.message,
            )
          ))
            throw e;
        }
      }
    }
    const bytes = Buffer.byteLength(text);
    return {
      text,
      bytes,
      originalBytes,
      compacted,
      overflow: bytes > availableBytes,
    };
  }
  memory() {
    return this.db
      .prepare("SELECT text FROM memory WHERE workspace=? ORDER BY rowid")
      .all(this.workspace)
      .map((r) => String(r.text));
  }
  remember(text: string) {
    this.display?.fence();
    this.db
      .prepare("INSERT OR IGNORE INTO memory VALUES(?,?)")
      .run(this.workspace, this.redact(text));
  }
  forgetMemory(text: string) {
    this.display?.fence();
    this.db
      .prepare("DELETE FROM memory WHERE workspace=? AND text=?")
      .run(this.workspace, text);
  }
  export(id: string) {
    this.display?.fence();
    return this.encode({
      version: 1,
      session: this.snapshot(id),
      events: this.events(id),
      summary: this.summary(id),
      usage: this.usage(id),
    });
  }
  previewForget(id: string) {
    this.display?.fence();
    this.get(id, true);
    const counts = ["events", "summaries", "ops", "ledger"].map((table) => [
      table,
      Number(
        this.db
          .prepare("SELECT count(*) n FROM " + table + " WHERE session=?")
          .get(id)!.n,
      ),
    ]);
    const linked = Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM budget_members WHERE account=? AND session<>? LIMIT 1",
        )
        .get(this.account(id), id),
    );
    return {
      id,
      ...Object.fromEntries(counts),
      unresolved: this.unknown(id),
      notes: this.knowledge.count(id),
      sharedAccounting: linked
        ? "retain anonymized usage for linked sessions"
        : "retain only anonymous workspace cost and call totals by currency",
    };
  }
  private assertPatchRemovable(id: string) {
    // Older manual operation receipts can coexist with an unfinished patch.
    // Deleting that journal would also delete the only recovery snapshots.
    if (this.patchHome && Journal.hasPending(this.patchHome, this.workspace, id))
      throw Error("Interrupted patch • /resume " + id + " and inspect /recover");
  }
  forget(id: string) {
    this.transaction(() => {
      this.get(id, true);
      this.assertMailHandled(id);
      this.assertIdle(id);
      if (this.unknown(id).length)
        throw Error(
          "Reconcile unknown operations before forgetting this session",
        );
      this.assertPatchRemovable(id);
      if (
        this.db
          .prepare("SELECT 1 FROM ledger WHERE session=? AND finished IS NULL")
          .get(id)
      )
        throw Error("Reconcile pending charges before forgetting this session");
      const account = this.account(id);
      const peer = this.db
        .prepare(
          "SELECT session FROM budget_members WHERE account=? AND session<>? LIMIT 1",
        )
        .get(account, id);
      if (peer) {
        // Keep the shared charge, dispatch counters and gate state. Never
        // transfer free-form review evidence, worker IDs or provider details.
        this.db
          .prepare(
            `UPDATE ledger SET session=?, profile='[forgotten]',tariff=NULL,estimate=NULL,
              meta=json_patch('{}',json_object(
                'httpAttempts', CASE WHEN json_type(meta,'$.httpAttempts') IN ('integer','real')
                  THEN json_extract(meta,'$.httpAttempts') END,
                'retries', CASE WHEN json_type(meta,'$.retries') IN ('integer','real')
                  THEN json_extract(meta,'$.retries') END,
                'completed', json(CASE WHEN json_type(meta,'$.completed') IN ('true','false')
                  THEN json_type(meta,'$.completed') END),
                'overrunReviewed', json(CASE WHEN json_extract(meta,'$.overrunReviewed') IS NOT NULL
                  THEN 'true' END)
              )) WHERE session=?`,
          )
          .run(String(peer.session), id);
      } else {
        this.db.prepare(`INSERT INTO project_spend(workspace,currency,calls,spent)
          SELECT ?,coalesce(currency,''),count(*),coalesce(sum(cost),0)
          FROM ledger WHERE session=? GROUP BY coalesce(currency,'')
          ON CONFLICT(workspace,currency) DO UPDATE SET
          calls=calls+excluded.calls, spent=spent+excluded.spent`)
          .run(projectSpendKey(this.workspace), id);
        this.db
          .prepare("DELETE FROM budget_limits WHERE account=?")
          .run(account);
      }
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
    });
  }
  assertProjectRemovable(reviewed?: readonly Session[]) {
    const sessions = this.list();
    if (this.inFlight.size || sessions.some((s) => s.readOnly))
      throw Error("Workspace in use");
    if (reviewed && !isDeepStrictEqual(reviewed, sessions))
      throw Error("Session list changed. Review /forget --project again.");
    for (const row of sessions) {
      this.assertMailHandled(row.id);
      this.assertPatchRemovable(row.id);
    }
    this.assertResolved();
    if (
      this.db
        .prepare(
          "SELECT 1 FROM ledger l JOIN sessions s ON s.id=l.session WHERE s.workspace=? AND l.finished IS NULL",
        )
        .get(this.workspace)
    )
      throw Error("Reconcile pending charges before forgetting a project");
  }
  forgetProject(review?: {
    sessions: readonly Session[];
    clearPolicies: () => void;
  }) {
    this.transaction(() => {
      // Another terminal may have created and closed a session during the
      // prompt. Fence the reviewed list before revoking any project policy
      // and keep the writer lock through deletion.
      this.assertProjectRemovable(review?.sessions);
      review?.clearPolicies();
      this.db
        .prepare(
          "DELETE FROM budget_limits WHERE account IN (SELECT account FROM budget_members JOIN sessions ON session=id WHERE workspace=?)",
        )
        .run(this.workspace);
      this.db
        .prepare("DELETE FROM sessions WHERE workspace=?")
        .run(this.workspace);
      this.db
        .prepare("DELETE FROM memory WHERE workspace=?")
        .run(this.workspace);
      this.db.prepare("DELETE FROM project_spend WHERE workspace=?").run(projectSpendKey(this.workspace));
      this.knowledge.forgetProject();
    });
  }
  outstanding() {
    return this.db
      .prepare(
        "SELECT session, operationId, started FROM ops JOIN sessions ON sessions.id=ops.session WHERE workspace=? AND finished IS NULL ORDER BY started",
      )
      .all(this.workspace);
  }
  assertGoalReady(id: string) {
    this.assertResolved();
    if (!this.patchHome) return;
    const workspace = this.workspace;
    // A legacy manual reconciliation can close the operation without
    // resolving the patch. A fork still verifies the same workspace bytes.
    const sessions = this.db.prepare(
      `SELECT id FROM sessions WHERE workspace=? AND
       (id=? OR EXISTS (SELECT 1 FROM ops WHERE ops.session=sessions.id))`,
    );
    for (const row of sessions.iterate(workspace, id)) {
      const owner = String(row.id);
      if (Journal.hasPending(this.patchHome, workspace, owner))
        throw Error(
          "Interrupted patch • " +
            (owner === id ? "" : "/resume " + owner + " and ") +
            "inspect /recover before continuing",
        );
    }
  }
  assertResolved() {
    this.display?.fence();
    const unresolved = this.outstanding()[0];
    if (unresolved)
      throw Error(
        "An effect is unknown (" +
          unresolved.operationId +
          "). Reconcile via /resume " +
          unresolved.session +
          " and /continue before proceeding.",
      );
  }
  begin(id: string, operationId: string, args: unknown) {
    this.transaction(() => {
      this.assertResolved();
      this.record(id, "operation.approved", { operationId, args }, operationId);
      this.db
        .prepare(
          "INSERT INTO ops(session,operationId,args,started) VALUES(?,?,?,?)",
        )
        .run(id, operationId, this.encode(args), Date.now());
      this.record(id, "operation.started", { operationId }, operationId);
    });
  }
  finish(id: string, operationId: string, result: unknown) {
    this.transaction(() => this.recordFinish(id, operationId, result));
  }
  reconcileOperation(
    id: string,
    operationId: string,
    reconciliation: string,
    turnId: string,
  ) {
    // Closing an unknown effect releases the workspace. Its operator decision
    // must be durable in the very same commit, including on a second crash.
    this.transaction(() => {
      if (!reconciliation.trim()) throw Error("Provide reconciliation evidence");
      const op = this.unknown(id).find((o) => o.operationId === operationId);
      if (!op) throw Error("Unknown or already completed operation");
      this.recordFinish(id, operationId, {
        reconciled: "manual; do not retry",
        reconciliation,
      });
      this.record(
        id,
        "decision",
        {
          operationId,
          ...receiptScope(op.args?.name, op.args?.paths),
          reconciliation,
          instruction: "Already handled. Never repeat.",
        },
        turnId,
      );
    });
  }
  private recordFinish(id: string, operationId: string, result: unknown) {
    this.get(id, true);
    if (
      !this.db
        .prepare(
          "UPDATE ops SET finished=?,result=? WHERE session=? AND operationId=? AND finished IS NULL",
        )
        .run(Date.now(), this.encode(result), id, operationId).changes
    )
      throw Error("Unknown or already completed operation");
    this.record(id, "operation.finished", { operationId, result }, operationId);
  }
  unknown(id: string) {
    this.get(id);
    return this.db
      .prepare(
        "SELECT operationId,args,started FROM ops WHERE session=? AND finished IS NULL",
      )
      .all(id)
      .map((r) => ({
        operationId: String(r.operationId),
        args: JSON.parse(String(r.args)),
        started: Number(r.started),
        status: "unknown",
      }));
  }
  private unreviewedOverrun(id: string) {
    return this.db
      .prepare(
        "SELECT ledger.id FROM ledger JOIN budget_members USING(session) WHERE account=? AND cost>reserved AND json_extract(meta,'$.overrunReviewed') IS NULL LIMIT 1",
      )
      .get(this.account(id))?.id;
  }
  acknowledgeOverrun(id: string, key: string, evidence: string) {
    this.transaction(() => {
      this.get(id, true);
      this.assertIdle(id);
      if (!evidence.trim() || Buffer.byteLength(evidence) > 2048)
        throw Error("Provide reconciliation evidence");
      const row = this.db
        .prepare(
          "SELECT ledger.meta FROM ledger JOIN budget_members USING(session) WHERE account=? AND ledger.id=? AND cost>reserved AND json_extract(meta,'$.overrunReviewed') IS NULL",
        )
        .get(this.account(id), key);
      if (!row) throw Error("No reservation overrun to review");
      const meta = {
        ...JSON.parse(String(row.meta)),
        overrunReviewed: evidence.trim(),
      };
      this.db
        .prepare("UPDATE ledger SET meta=? WHERE id=?")
        .run(this.encode(meta), key);
      this.record(
        id,
        "charge.reviewed",
        { chargeId: key, evidence: evidence.trim() },
        randomUUID(),
      );
    });
  }
  private checkCapacity(
    id: string,
    limit: Limit,
    estimate: number,
    started: number,
  ) {
    const totals = this.db
      .prepare(
        "SELECT sum(CASE WHEN finished IS NULL THEN reserved ELSE cost END) total, count(*) n, count(currency) priced, count(distinct currency) units,min(currency) unit FROM ledger JOIN budget_members USING(session) WHERE account=?",
      )
      .get(this.account(id))!;
    if (
      totals.n !== totals.priced ||
      Number(totals.units) > 1 ||
      (totals.unit && totals.unit !== limit.currency)
    )
      throw new BudgetError("Unpriced or mixed currency history");
    const protectedMicros = this.completionBalance(id, limit.currency);
    if (estimate > cap(limit) - Number(totals.total) - protectedMicros)
      throw new BudgetError("Budget exhausted");
    // Request-start UTC windows are shared by all sessions of the account.
    // Include holds even if they were opened before the period.
    for (const field of ["day", "month"] as const) {
      const maximum = limit[field];
      if (maximum === undefined) continue;
      const used = this.periodCost(id, field, started);
      if (
        estimate >
        cap({ ...limit, maxCost: maximum }) - used - protectedMicros
      )
        throw new BudgetError("Budget exhausted for UTC " + field);
    }
  }
  private checkWorkerCapacity(
    id: string,
    quota: WorkerLimit,
    estimate: number | null,
    requestedTokens: number,
  ) {
    let micros = 0,
      tokens = 0;
    // Count each prior receipt or active hold once in this scope, across
    // retries, reassignments and consultations of the same board.
    const identity = JSON.parse(
      this.encode({ agentId: quota.agentId, teamId: quota.teamId }),
    );
    for (const row of this.db
      .prepare(
        "SELECT id,currency,reserved,cost,finished,estimate,actual FROM ledger JOIN budget_members USING(session) WHERE account=? AND json_extract(meta,'$.teamId') IS ? AND (json_extract(meta,'$.agentId')=? OR EXISTS (SELECT 1 FROM json_each(meta,'$.ancestorIds') WHERE value=?))",
      )
      .iterate(
        this.account(id),
        identity.teamId ?? null,
        identity.agentId,
        identity.agentId,
      )) {
      const open = row.finished === null;
      if (open && !this.inFlight.has(String(row.id)))
        throw new BudgetError("Reconcile pending worker usage");
      if (
        quota.maxCost !== undefined &&
        (!row.currency || row.currency !== quota.currency)
      )
        throw new BudgetError("Unknown or mixed worker currency");
      micros += Number(open ? row.reserved : row.cost);
      const counts = JSON.parse(
        String(open ? row.estimate : row.actual),
      ) as Usage;
      tokens += counts.input + counts.output;
    }
    if (
      quota.maxCost !== undefined &&
      (estimate === null ||
        !quota.currency ||
        estimate >
          cap({ maxCost: quota.maxCost, currency: quota.currency }) - micros)
    )
      throw new BudgetError("Agent spending allowance exhausted");
    if (
      quota.maxTokens !== undefined &&
      (!Number.isSafeInteger(quota.maxTokens) ||
        requestedTokens > quota.maxTokens - tokens)
    )
      throw new BudgetError("Agent token allowance exhausted");
  }
  reserve(
    id: string,
    profile: string,
    usage: Usage,
    tariff?: Tariff,
    limit?: Limit,
    attribution?: Attribution,
    options?: {
      quota?: { maxTokens?: number; maxCost?: number };
      ancestors?: AncestorQuota[];
      completion?: { key: string; start?: boolean };
    },
  ) {
    // A retry draws against the original reservation. Carry forward the
    // exact policy and expiry from the transaction that authorized it.
    let accountPolicy: string | undefined,
      expiresAt: string | undefined,
      checkedLimit: Limit | undefined,
      period: string | undefined;
    const localEstimate = price(usage, tariff, true);
    const workers: WorkerLimit[] = [];
    const key = this.transaction(() => {
      this.get(id, true);
      const ceiling = this.budget(id);
      const started = Date.now();
      const active = limit;
      const strict = !!(limit?.strict || ceiling?.strict);
      accountPolicy = JSON.stringify(ceiling);
      expiresAt = strict ? tariff?.ceiling?.expiresAt : undefined;
      if (limit?.day !== undefined || ceiling?.day !== undefined)
        period = new Date(started).toISOString().slice(0, 10);
      else if (limit?.month !== undefined || ceiling?.month !== undefined)
        period = new Date(started).toISOString().slice(0, 7);
      const completion = options?.completion;
      const charge = strict
        ? strictReservation(
            tariff,
            completion?.start ? 0 : localEstimate,
            attribution ?? {},
          )
        : localEstimate;
      // Protect two parent requests (verification and final answer). Only
      // the parent may draw down this balance, in the same SQLite transaction
      // that records a real request. A failed reservation rolls everything back.
      const estimate =
        completion?.start && charge !== null
          ? charge * COMPLETION_REQUESTS
          : charge;
      if (
        completion?.start &&
        ((!limit && !ceiling) || !Number.isSafeInteger(estimate))
      )
        throw new BudgetError("Cannot fund verification and answer");
      if (completion?.start)
        this.db
          .prepare("DELETE FROM completion_holds WHERE session=? AND writer<>?")
          .run(id, this.owner);
      if (completion) {
        const prior = this.db
          .prepare(
            "SELECT micros,currency,writer,session FROM completion_holds WHERE id=?",
          )
          .get(completion.key);
        if (prior) {
          if (
            prior.writer !== this.owner ||
            prior.session !== id ||
            prior.currency !== tariff?.currency ||
            charge === null
          )
            throw new BudgetError("Invalid completion owner or currency");
          if (completion.start) this.releaseCompletion(id, completion.key);
          else
            this.db
              .prepare(
                "UPDATE completion_holds SET micros=max(0,micros-?) WHERE id=?",
              )
              .run(charge, completion.key);
        }
      }
      const outstanding = this.unreviewedOverrun(id);
      if (outstanding)
        throw new BudgetError(
          "Budget exhausted • reconcile reservation overrun with /cost review " +
            String(outstanding),
        );

      if (ceiling) {
        if (limit && limit.currency !== ceiling.currency)
          throw new BudgetError("Mismatched budget currency");
        if (!limit || cap(ceiling) < cap(limit)) limit = ceiling;
      }
      if (
        strict &&
        this.db
          .prepare(
            "SELECT 1 FROM ledger JOIN budget_members USING(session) WHERE account=? AND finished IS NULL AND coalesce(json_extract(meta,'$.strict'),0)<>1 LIMIT 1",
          )
          .get(this.account(id))
      )
        throw new BudgetError(
          "Reconcile pending estimates before activating strict budget",
        );
      const ancestors = options?.ancestors ?? [];
      if (
        ancestors.length &&
        (!attribution?.agentId ||
          !attribution.teamId ||
          ancestors.some(
            (a) => !a.agentId || a.agentId === attribution.agentId,
          ) ||
          new Set(ancestors.map((a) => a.agentId)).size !== ancestors.length)
      )
        throw new BudgetError("Invalid worker lineage");
      for (const quota of [
        ...ancestors,
        { ...options?.quota, agentId: attribution?.agentId },
      ]) {
        if (quota.maxTokens === undefined && quota.maxCost === undefined)
          continue;
        if (!quota.agentId || !attribution?.agentId)
          throw new BudgetError("Missing worker ID");
        const worker = {
          agentId: quota.agentId,
          teamId: attribution.teamId,
          currency: tariff?.currency,
          maxCost: quota.maxCost,
          maxTokens: quota.maxTokens,
        };
        this.checkWorkerCapacity(
          id,
          worker,
          estimate,
          usage.input + usage.output,
        );
        workers.push(worker);
      }
      if (limit) {
        if (
          !tariff ||
          estimate === null ||
          !limit.currency ||
          limit.currency !== tariff.currency
        )
          throw new BudgetError("Unknown price or mismatched currency");
        checkedLimit = { ...limit };
        for (const field of ["day", "month"] as const) {
          const maximum = Math.min(
            active?.[field] ?? Infinity,
            ceiling?.[field] ?? Infinity,
          );
          if (maximum !== Infinity) checkedLimit[field] = maximum;
        }
        this.checkCapacity(id, checkedLimit, estimate, started);
      }
      if (!limit && this.completionBalance(id, tariff?.currency ?? "") > 0)
        throw new BudgetError(
          "Missing shared budget while completion funds are held",
        );
      if (completion?.start) {
        this.db
          .prepare("INSERT INTO completion_holds VALUES(?,?,?,?,?)")
          .run(completion.key, id, this.owner, tariff!.currency, estimate);
        return completion.key;
      }
      const key = randomUUID();
      this.db
        .prepare(
          "INSERT INTO ledger(id,session,profile,started,estimate,tariff,currency,reserved,meta) VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .run(
          key,
          id,
          profile,
          started,
          JSON.stringify(usage),
          this.encode(tariff),
          tariff?.currency ?? null,
          estimate,
          attribution
            ? this.encode({
                ...attribution,
                ancestorIds: ancestors.length
                  ? ancestors.map((a) => a.agentId)
                  : undefined,
                accountId: this.account(id),
                projectId: sha(this.workspace),
                sessionId: id,
                strict,
                localEstimateMicros: localEstimate,
              })
            : null,
        );
      return key;
    });
    if (!options?.completion?.start)
      this.inFlight.set(key, {
        session: id,
        accountPolicy,
        expiresAt,
        checkedLimit,
        workers,
        period,
      });
    return key;
  }
  /** Final synchronous gate at each HTTP dispatch. There is no guarantee
   * about a previously accepted request once bytes have left this process. */
  assertDispatch(id: string, key: string) {
    this.display?.fence();
    const live = this.inFlight.get(key);
    if (!live || live.session !== id)
      throw new BudgetError("Missing or settled reservation");
    this.get(id, true);
    if (
      live.accountPolicy !== JSON.stringify(this.budget(id)) ||
      this.unreviewedOverrun(id) !== undefined
    )
      throw new BudgetError("Shared budget changed before dispatch");
    // A sibling may have settled over its ceiling and received human
    // acknowledgement in another writer. The full charge still counts.
    // Our own hold is already included: do not reserve it a second time.
    if (live.checkedLimit)
      this.checkCapacity(id, live.checkedLimit, 0, Date.now());
    // A concurrent receipt can exceed the local token estimate without a
    // monetary overrun. Recheck the original grants even on transport retry.
    for (const worker of live.workers)
      this.checkWorkerCapacity(id, worker, 0, 0);
    if (
      live.period &&
      !new Date(Date.now()).toISOString().startsWith(live.period)
    )
      throw new BudgetError("Budget period changed before dispatch");
    if (live.expiresAt !== undefined && !validCeilingExpiry(live.expiresAt))
      throw new BudgetError("Strict provider ceiling expired before dispatch");
  }
  settle(key: string, usage: Usage, meta: object = {}) {
    const cost = this.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM ledger WHERE id=? AND finished IS NULL")
        .get(key);
      if (
        !row ||
        row.estimate === null ||
        this.inFlight.get(key)?.session !== row.session
      )
        throw Error("No open reservation");
      this.get(String(row.session), true);
      const { cost, ...pricing } = settlement(
        usage,
        JSON.parse(String(row.tariff)) ?? undefined,
      );
      this.db
        .prepare(
          "UPDATE ledger SET finished=?,actual=?,cost=?,meta=? WHERE id=?",
        )
        .run(
          Date.now(),
          JSON.stringify(usage),
          cost,
          this.encode({
            ...JSON.parse(String(row.meta)),
            ...receiptMetadata(meta),
            ...pricing,
            overrunReviewed: undefined,
          }),
          key,
        );
      return cost;
    });
    this.inFlight.delete(key);
    return cost;
  }
  /** Called after transport has ended without usable accounting data.
   * Keep the full reservation until a human verifies the provider statement. */
  markChargeUnknown(sessionId: string, chargeId: string, timing?: object) {
    this.display?.fence();
    this.get(sessionId, true);
    if (this.inFlight.get(chargeId)?.session !== sessionId)
      throw Error("No matching live request");
    if (timing)
      this.db
        .prepare(
          "UPDATE ledger SET meta=json_patch(coalesce(meta,'{}'),?) WHERE id=? AND session=? AND finished IS NULL",
        )
        .run(this.encode(receiptMetadata(timing)), chargeId, sessionId);
    this.inFlight.delete(chargeId);
  }
  reconcileCharge(
    sessionId: string,
    chargeId: string,
    actualUsage: Usage,
    evidence: string,
  ) {
    return this.transaction(() => {
      this.get(sessionId, true);
      this.assertIdle(sessionId);
      const row = this.db
        .prepare(
          "SELECT tariff,meta FROM ledger WHERE session=? AND id=? AND finished IS NULL AND estimate IS NOT NULL",
        )
        .get(sessionId, chargeId);
      if (!row) throw Error("No pending reservation for this session");
      if (
        typeof evidence !== "string" ||
        !evidence.trim() ||
        Buffer.byteLength(evidence.trim()) > 2048
      )
        throw Error("Provide reconciliation evidence (1 to 2048 UTF-8 bytes)");
      if (
        !actualUsage ||
        typeof actualUsage !== "object" ||
        Array.isArray(actualUsage) ||
        Object.keys(actualUsage).some(
          (k) =>
            !["input", "output", "cached", "reasoning", "cacheWrite"].includes(
              k,
            ),
        )
      )
        throw Error("Invalid actual usage");
      const { input, output, cached, reasoning, cacheWrite } = actualUsage;
      const actual = { input, output, cached, reasoning, cacheWrite };
      const { cost, ...pricing } = settlement(
        actual,
        JSON.parse(String(row.tariff)) ?? undefined,
      );
      const meta = {
        ...JSON.parse(String(row.meta)),
        ...pricing,
        manual: true,
        evidence: evidence.trim(),
      };
      const updated = this.db
        .prepare(
          "UPDATE ledger SET finished=?,actual=?,cost=?,meta=? WHERE session=? AND id=? AND finished IS NULL",
        )
        .run(
          Date.now(),
          JSON.stringify(actual),
          cost,
          this.encode(meta),
          sessionId,
          chargeId,
        );
      if (updated.changes !== 1) throw Error("Reservation already closed");
      this.record(
        sessionId,
        "charge.reconciled",
        { chargeId, actual, cost, ...meta },
        randomUUID(),
      );
      return cost;
    });
  }
  // Team cards are scoped to this session, not the entire linked budget.
  // Keep credentials, tariff sources and reconciliation notes out of the view.
  teamCharges(id: string, pendingOnly = false) {
    this.get(id);
    return this.db
      .prepare(`SELECT profile, actual, cost, currency, reserved,
        json_extract(meta,'$.agentId') AS agent,
        json_extract(meta,'$.attemptId') AS attempt,
        json_extract(meta,'$.rejected') AS rejected
        FROM ledger WHERE session=? ${pendingOnly ? "AND finished IS NULL" : ""}
        ORDER BY rowid`)
      .all(id)
      .map((row) => ({
        agent: String(row.agent),
        attempt: String(row.attempt),
        profile: String(row.profile),
        currency: row.currency === null ? undefined : String(row.currency),
        reserved: row.reserved === null ? null : Number(row.reserved),
        cost: row.cost === null ? undefined : Number(row.cost),
        rejected: !!row.rejected,
        actual: JSON.parse(String(row.actual)) as Usage | null,
      }));
  }
  charges(id: string) {
    this.get(id);
    return this.db
      .prepare(
        "SELECT ledger.* FROM ledger JOIN budget_members USING(session) WHERE account=? ORDER BY ledger.rowid",
      )
      .all(this.account(id))
      .map((row) => ({
        ...row,
        id: String(row.id),
        session: String(row.session),
        finished: row.finished === null ? null : Number(row.finished),
        estimate: JSON.parse(String(row.estimate)),
        tariff: JSON.parse(String(row.tariff)),
        actual: JSON.parse(String(row.actual)),
        meta: JSON.parse(String(row.meta)),
        overrunMicros:
          row.reserved === null || row.cost === null
            ? null
            : Math.max(0, Number(row.cost) - Number(row.reserved)),
      }));
  }

  usage(id: string) {
    this.get(id);
    return usageTotals(
      this.db
        .prepare(
          "SELECT currency,reserved,cost,estimate,actual,finished,meta FROM ledger JOIN budget_members USING(session) WHERE account=?",
        )
        .iterate(this.account(id)),
    );
  }
  goalUsage(id: string, goalId: string) {
    this.get(id);
    return usageBreakdown(
      this.db
        .prepare(
          "SELECT currency,reserved,cost,estimate,actual,finished,meta FROM ledger WHERE session=? AND json_extract(meta,'$.goalId')=?",
        )
        .iterate(id, goalId),
      "strategyRun",
    ).rows;
  }
  projectSpend(id: string) {
    this.get(id);
    const rows = this.db.prepare(`WITH all_costs(currency,calls,spent,held,pending,anonymous) AS (
        SELECT coalesce(currency,''),1,coalesce(cost,0),
          CASE WHEN finished IS NULL THEN coalesce(reserved,0) ELSE 0 END,
          finished IS NULL, ledger.profile='[forgotten]'
        FROM ledger JOIN sessions ON sessions.id=ledger.session WHERE workspace=?
        UNION ALL
        SELECT currency,calls,spent,0,0,calls FROM project_spend WHERE workspace=?
      )
      SELECT currency,sum(calls) AS calls,sum(spent) AS spentMicros,
        sum(held) AS reservedMicros,sum(pending) AS pending,sum(anonymous) AS anonymizedCalls
      FROM all_costs GROUP BY currency ORDER BY currency`)
      .all(this.workspace, projectSpendKey(this.workspace))
      .map(row=>({
        currency:row.currency || null, calls:Number(row.calls),
        spentMicros:row.currency?Number(row.spentMicros):null,
        reservedMicros:row.currency?Number(row.reservedMicros):null,
        pending:Number(row.pending),anonymizedCalls:Number(row.anonymizedCalls),
      }));
    return {scope:"workspace",basis:"local tariff, includes archived and anonymized history",rows};
  }
  projectStats(id: string) {
    // Read both scopes from one snapshot without blocking a concurrent
    // settlement in WAL mode. Erased families retain only monetary totals.
    return this.transaction(
      () => ({
        ...this.projectSpend(id),
        group: "project",
        receiptTotals: usageTotals(this.projectReceipts()),
      }),
      "read",
    );
  }
  private projectReceipts() {
    return this.db
      .prepare(
        "SELECT ledger.profile,session,started,currency,reserved,cost,estimate,actual,finished,meta FROM ledger JOIN sessions ON sessions.id=ledger.session WHERE workspace=? ORDER BY started",
      )
      .iterate(this.workspace);
  }
  stats(id: string, group: Breakdown = "profile") {
    this.get(id);
    return usageBreakdown(this.projectReceipts(), group);
  }
}
