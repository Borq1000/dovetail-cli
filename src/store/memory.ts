import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { Event } from "./context.js";
import type { QueueItem } from "../queue.js";
import { currentReceipt } from "../obligations.js";
import { failedCheck } from "./failed-checks.js";

// Local facts are distinct from transport-visible pins. Sharing a project or a
// provider ID does not imply consent to share anything with the current model.
export const memorySchema = `
CREATE TABLE IF NOT EXISTS facts (
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
 scope TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS facts_root ON facts(workspace,session);
-- V1 project notes carry no recipient grant. Preserve their text locally,
-- require explicit pinning before a provider can see them.
WITH legacy AS MATERIALIZED (
 SELECT lower(hex(randomblob(16))) id,workspace,text FROM memory
)
INSERT INTO facts(id,workspace,session,scope,version,body)
 SELECT id,workspace,NULL,'project',1,json_object('id',id,'scope','project','version',1,'text',text,
 'source','user','verification','user-confirmed','updated',strftime('%Y-%m-%dT%H:%M:%fZ','now')) FROM legacy;
DELETE FROM memory;
CREATE TABLE IF NOT EXISTS fact_pins(
 session TEXT REFERENCES sessions(id) ON DELETE CASCADE, reset INTEGER NOT NULL,
 fact TEXT REFERENCES facts(id) ON DELETE CASCADE, version INTEGER NOT NULL,
 recipient TEXT NOT NULL, PRIMARY KEY(session,fact)
);
CREATE TABLE IF NOT EXISTS project_tracking(workspace TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS project_refs(
 workspace TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL,
 UNIQUE(workspace,session,kind),
 FOREIGN KEY(session,seq) REFERENCES events(session,seq) ON DELETE CASCADE
);
`;

export type Fact = {
  id: string;
  scope: string;
  version: number;
  text: string;
  source: "user";
  updated: string;
  expiresAt?: number;
  verification: "user-confirmed" | "withdrawn";
  reason?: string;
  alternative?: string;
  alternativeStatus?: "rejected";
  replaces?: number;
};
type Details = Pick<
  Fact,
  "reason" | "alternative" | "alternativeStatus" | "expiresAt"
>;
export type Audience = {
  recipient?: string;
  agent?: string;
  team?: string;
  task?: string;
};
type SessionAccess = (id: string, write?: boolean) => { reset: number };
type ProjectSource = { session: string; seq: number; time: string };
const scopePattern =
  /^(global|project|session|decision|knowledge|(agent|team|task):[\w.-]{1,100})$/;
function active(f: Fact) {
  return (
    f.verification === "user-confirmed" &&
    (f.expiresAt === undefined || f.expiresAt > Date.now())
  );
}
function validate(f: Fact) {
  if (!scopePattern.test(f.scope))
    throw Error(
      "Expected global, project, session, decision, knowledge, agent:ID, team:ID or task:ID",
    );
  if (!f.text.trim() || Buffer.byteLength(JSON.stringify(f)) > 8192)
    throw Error("Expected a non-empty fact up to 8192 UTF-8 bytes");
  if (f.scope === "decision" && (!f.reason?.trim() || !f.alternative?.trim()))
    throw Error("Decision requires choice | reason | alternative");
  if (
    f.expiresAt !== undefined &&
    (!Number.isSafeInteger(f.expiresAt) || f.expiresAt <= Date.now())
  )
    throw Error("Expiration must be a future timestamp");
}
const noteFields = [
  "description",
  "architecture",
  "stage",
  "issue",
  "next",
  "constraint",
  "goal",
] as const;
export type NoteField = (typeof noteFields)[number];
export function validateNote(field: string, text: string) {
  if (
    !noteFields.some((k) => k === field) ||
    !text.trim() ||
    Buffer.byteLength(text) > 4096
  )
    throw Error(
      "/project set " + noteFields.join("|") + " TEXT (1–4096 bytes)",
    );
}

export function memoryRecipient(
  id: string,
  p?: {
    model: string;
    baseURL: string;
    protocol: string;
    apiKeyEnv?: string;
    provider?: string;
  },
  trustVersion?: string,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        id,
        p?.model,
        p?.baseURL,
        p?.protocol,
        ...(p ? [p.provider, p.apiKeyEnv, trustVersion] : []),
        ...(p?.apiKeyEnv ? [process.env[p.apiKeyEnv] ?? null] : []),
      ]),
    )
    .digest("hex");
}
export interface MemorySnapshot {
  readonly lines: readonly string[];
  readonly refs: readonly { id: string; version: number; bytes: number }[];
  verify(
    recipient: string,
    messages: readonly { role: string; content: string }[],
  ): void;
}
export class Knowledge {
  constructor(
    private readonly db: DatabaseSync,
    private readonly workspace: () => string,
    private readonly access: SessionAccess,
    private readonly encode: (value: unknown) => string,
    private readonly atomic: <T>(fn: () => T) => T,
  ) {}
  private get root() {
    return this.workspace();
  }
  list(id: string): Fact[] {
    this.access(id);
    return this.db
      .prepare(
        "SELECT body FROM facts WHERE workspace IN ('',?) AND (session IS NULL OR session=?) ORDER BY rowid",
      )
      .all(this.root, id)
      .map((row) => JSON.parse(String(row.body)));
  }
  find(id: string, prefix: string): Fact {
    const matches = this.list(id).filter(
      (f) => prefix && f.id.startsWith(prefix),
    );
    if (matches.length !== 1) throw Error("Unknown or ambiguous fact");
    return matches[0];
  }
  private current(id: string, expected: Fact) {
    this.access(id, true);
    const f = this.find(id, expected.id);
    if (
      f.id !== expected.id ||
      f.version !== expected.version ||
      JSON.stringify(f) !== JSON.stringify(expected)
    )
      throw Error("Fact changed since preview");
    return f;
  }
  add(
    id: string,
    scope: string,
    text: string,
    { reason, alternative, alternativeStatus, expiresAt }: Details = {},
  ): Fact {
    return this.atomic(() => {
      this.access(id, true);
      const f: Fact = JSON.parse(
        this.encode({
          id: randomUUID(),
          scope,
          text,
          reason,
          alternative,
          alternativeStatus,
          expiresAt,
          version: 1,
          source: "user",
          updated: new Date().toISOString(),
          verification: "user-confirmed",
        }),
      );
      validate(f);
      this.db
        .prepare(
          "INSERT INTO facts(id,workspace,session,scope,version,body) VALUES(?,?,?,?,?,?)",
        )
        .run(
          f.id,
          scope === "global" ? "" : this.root,
          scope === "session" || scope.startsWith("task:") ? id : null,
          scope,
          1,
          JSON.stringify(f),
        );
      return f;
    });
  }
  edit(id: string, expected: Fact, text: string, details: Details = {}): Fact {
    return this.update(id, expected, {
      text,
      ...details,
      verification: "user-confirmed",
    });
  }
  withdraw(id: string, expected: Fact) {
    return this.update(id, expected, { verification: "withdrawn" });
  }
  private update(id: string, expected: Fact, change: Partial<Fact>): Fact {
    return this.atomic(() => {
      const old = this.current(id, expected);
      const {
        text = old.text,
        reason = old.reason,
        alternative = old.alternative,
        expiresAt = old.expiresAt,
        verification = old.verification,
      } = change;
      const f: Fact = JSON.parse(
        this.encode({
          ...old,
          text,
          reason,
          alternative,
          // A replacement alternative needs its own explicit disposition.
          alternativeStatus:
            change.alternative === undefined
              ? old.alternativeStatus
              : change.alternativeStatus,
          expiresAt,
          verification,
          updated: new Date().toISOString(),
          version: old.version + 1,
          replaces: old.version,
        }),
      );
      if (f.verification !== "withdrawn") validate(f);
      this.db
        .prepare("UPDATE facts SET version=?,body=? WHERE id=?")
        .run(f.version, JSON.stringify(f), f.id);
      this.db.prepare("DELETE FROM fact_pins WHERE fact=?").run(f.id);
      return f;
    });
  }
  remove(id: string, expected: Fact) {
    this.atomic(() =>
      this.db
        .prepare("DELETE FROM facts WHERE id=?")
        .run(this.current(id, expected).id),
    );
  }
  pin(id: string, expected: Fact, recipient: string) {
    this.atomic(() => {
      const f = this.current(id, expected);
      if (!active(f) || !recipient.trim())
        throw Error("Inactive fact or no recipient");
      this.db
        .prepare("INSERT OR REPLACE INTO fact_pins VALUES(?,?,?,?,?)")
        .run(id, this.access(id, true).reset, f.id, f.version, recipient);
    });
  }
  unpin(id: string, expected: Fact) {
    this.atomic(() =>
      this.db
        .prepare("DELETE FROM fact_pins WHERE session=? AND fact=?")
        .run(id, this.current(id, expected).id),
    );
  }
  pins(id: string, recipient: string): Fact[] {
    const { reset } = this.access(id);
    return this.db
      .prepare(
        `SELECT f.body FROM fact_pins p JOIN facts f ON f.id=p.fact AND f.version=p.version
     WHERE p.session=? AND p.reset=? AND p.recipient=? AND f.workspace IN ('',?) AND (f.session IS NULL OR f.session=p.session)
     ORDER BY f.rowid`,
      )
      .all(id, reset, recipient, this.root)
      .map((row) => JSON.parse(String(row.body)) as Fact)
      .filter(active);
  }
  private visible(id: string, a: Audience): Fact[] {
    if (!a.recipient) return [];
    return this.pins(id, a.recipient).filter((f) => {
      const [kind, key] = f.scope.split(":");
      if (key) return key === a[kind as "task" | "agent" | "team"];
      return !a.agent && !a.team;
    });
  }
  context(id: string, a: Audience = {}): string[] {
    return this.visible(id, a).map(
      (f) => "Pinned user memory " + JSON.stringify(f),
    );
  }
  // Pin IDs and versions alone do not prove that the *cleaned request* still
  // contains exactly what was approved. Keep a local, non-persisted view for
  // the lifetime of this run and verify again immediately before dispatch.
  snapshot(id: string, a: Audience): MemorySnapshot {
    const audience = { ...a };
    const facts = this.visible(id, audience);
    const lines = Object.freeze(
      facts.map((f) => "Pinned user memory " + JSON.stringify(f)),
    );
    const block = lines.join("\n");
    const refs = Object.freeze(
      facts.map((f, i) =>
        Object.freeze({
          id: f.id,
          version: f.version,
          bytes: Buffer.byteLength(lines[i]),
        }),
      ),
    );
    const reset = this.access(id).reset;
    return Object.freeze({
      lines,
      refs,
      verify: (
        recipient: string,
        messages: readonly { role: string; content: string }[],
      ) => {
        if (
          !recipient ||
          recipient !== audience.recipient ||
          reset !== this.access(id).reset
        )
          throw Error("Pinned memory recipient or session changed");
        if (block !== this.context(id, audience).join("\n"))
          throw Error(
            "Pinned memory changed, expired or was revoked. Review /memory",
          );
        if (
          block &&
          !messages.some((m) => m.role === "user" && m.content.includes(block))
        )
          throw Error(
            "Request lost pinned memory. Review /memory IDs " +
              refs.map((r) => r.id).join(", "),
          );
      },
    });
  }
  count(session?: string) {
    return Number(
      (session
        ? this.db
            .prepare(
              "SELECT count(*) n FROM facts WHERE workspace=? AND session=?",
            )
            .get(this.root, session)
        : this.db
            .prepare("SELECT count(*) n FROM facts WHERE workspace=?")
            .get(this.root))!.n,
    );
  }
  revoke() {
    this.db
      .prepare(
        "DELETE FROM fact_pins WHERE session IN (SELECT id FROM sessions WHERE workspace=?)",
      )
      .run(this.root);
  }
  private get pauseKey() {
    return createHash("sha256").update(this.root).digest("hex");
  }
  forgetProject() {
    this.db
      .prepare("DELETE FROM project_paused WHERE key=?")
      .run(this.pauseKey);
    this.db.prepare("DELETE FROM facts WHERE workspace=?").run(this.root);
    this.db
      .prepare("DELETE FROM project_tracking WHERE workspace=?")
      .run(this.root);
  }

  get enabled() {
    return !!this.db
      .prepare("SELECT 1 FROM project_tracking WHERE workspace=?")
      .get(this.root);
  }
  toggle(id: string, enabled: boolean) {
    this.atomic(() => {
      const { reset } = this.access(id, true);
      if (!enabled) {
        this.db
          .prepare("INSERT OR IGNORE INTO project_paused VALUES(?)")
          .run(this.pauseKey);
        this.db
          .prepare("DELETE FROM project_tracking WHERE workspace=?")
          .run(this.root);
        return;
      }
      if (this.enabled) return;
      this.db.prepare("INSERT INTO project_tracking VALUES(?)").run(this.root);
      // Re-enabling must not import events from a disabled interval. Older
      // databases may only have references indicating earlier collection.
      if (
        this.db
          .prepare("DELETE FROM project_paused WHERE key=?")
          .run(this.pauseKey).changes ||
        this.db
          .prepare("SELECT 1 FROM project_refs WHERE workspace=? LIMIT 1")
          .get(this.root)
      )
        return;
      // Seed only explicitly enabled current history. Subsequent updates run
      // inside the same transaction that stores the original public event.
      const rows = this.db
        .prepare(
          `SELECT seq,type,data FROM events WHERE session=? AND seq>?
       AND type IN ('goal.updated','task.queue','state.changed','tool.result','operation.finished','project.note','decision') ORDER BY seq`,
        )
        .iterate(id, reset);
      for (const r of rows)
        this.observe(id, {
          seq: Number(r.seq),
          type: String(r.type),
          data: JSON.parse(String(r.data)),
        });
    });
  }
  observe(
    id: string,
    { type, data, seq }: Pick<Event, "type" | "data" | "seq">,
  ) {
    let key: string;
    switch (type) {
      case "goal.updated":
      case "state.changed":
        key = type;
        break;
      case "task.queue":
        key = "task:" + data.id;
        break;
      case "decision":
        key = "decision:" + seq;
        break;
      case "project.issue": {
        if (!this.enabled) throw Error("Use /autostatus on first");
        const exists = (kind: string) =>
          this.db
            .prepare(
              "SELECT 1 FROM project_refs WHERE workspace=? AND kind=? LIMIT 1",
            )
            .get(this.root, kind + ":" + data.id);
        if (data.state === "closed") {
          if (!exists("issue") || exists("resolved"))
            throw Error("Expected an open issue ID");
          key = "resolved:" + data.id;
        } else {
          if (exists("issue") || exists("resolved"))
            throw Error("Duplicate issue ID");
          key = "issue:" + data.id;
        }
        break;
      }
      case "project.note":
        key = "note:" + data.field;
        break;
      case "operation.finished":
      case "tool.result": {
        const check = type === "tool.result" ? data.check : data?.result?.check;
        if (!check?.command) return;
        if (failedCheck(check)) {
          // Retain a pointer only for tracked tasks whose proof was
          // contradicted. Another unrelated pass replaces the display
          // check, but cannot restore an older task's approval.
          this.db.prepare(
            `INSERT OR REPLACE INTO project_refs(workspace,session,kind,seq)
             SELECT p.workspace,p.session,'veto:'||p.kind,?
             FROM project_refs p JOIN events e USING(session,seq)
             JOIN project_tracking t ON t.workspace=p.workspace
             WHERE p.workspace=? AND p.session=? AND p.kind GLOB 'task:*'
             AND json_extract(e.data,'$.state') IN ('awaiting_confirmation','completed')
             AND json_extract(e.data,'$.receipt.evaluation.revision')=?
             AND EXISTS (SELECT 1 FROM json_each(e.data,'$.receipt.checks') c
               WHERE json_extract(c.value,'$.command')=? AND json_extract(c.value,'$.revision')=?)`,
          ).run(seq, this.root, id, check.revision, check.command, check.revision);
        }
        if (type !== "tool.result") return;
        key = "check:" + check.command;
        break;
      }
      default:
        return;
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO project_refs(workspace,session,kind,seq)
     SELECT workspace,?,?,? FROM project_tracking WHERE workspace=?`,
      )
      .run(id, key, seq, this.root);
  }
  status(current?: () => string) {
    // Historical exports need no access to the working tree. For a live view,
    // take at most one snapshot and fail closed if verification is unavailable.
    let attempted = false;
    let revision: string | undefined;
    function snapshot() {
      if (!attempted) {
        attempted = true;
        try {
          revision = current?.();
        } catch {
          // Pending operations or unreadable files invalidate the receipt.
        }
      }
      return revision;
    }
    const notes: Partial<Record<NoteField, string>> = {};
    const issues = new Map<
      string,
      {
        id: string;
        text: string;
        state: "open" | "closed";
        source: ProjectSource;
        resolution?: string;
        closedBy?: ProjectSource;
      }
    >();
    const tasks: {
        source: ProjectSource;
        id: string;
        state: QueueItem["state"];
        recordedState?: QueueItem["state"];
        objective: string;
        dependencies?: string[];
        priority: number;
        historical: true;
      }[] = [],
      checks: {
        source: ProjectSource;
        command: string;
        exitCode: number;
        summary?: string;
        revision?: string;
        stale?: true;
        historical: true;
      }[] = [],
      decisions: unknown[] = [];
    let updated: string | undefined,
      objective: string | undefined,
      stage: string | undefined,
      next: string | undefined;
    let constraints: string[] = [];
    for (const r of this.db
      .prepare(
        `SELECT e.session,e.seq,e.time,e.type,e.data, v.seq>p.seq AS superseded
       FROM project_refs p JOIN events e USING(session,seq)
       LEFT JOIN project_refs v ON v.workspace=p.workspace AND v.session=p.session
         AND v.kind='veto:'||p.kind
       WHERE p.workspace=? AND p.kind NOT GLOB 'veto:*' ORDER BY e.rowid`,
      )
      .iterate(this.root)) {
      const d = JSON.parse(String(r.data)),
        source = {
          session: String(r.session),
          seq: Number(r.seq),
          time: String(r.time),
        };
      updated = String(r.time);
      switch (r.type) {
        case "project.issue": {
          if (d.state === "open")
            issues.set(d.id, { id: d.id, text: d.text, state: "open", source });
          else {
            const issue = issues.get(d.id);
            if (issue)
              issues.set(d.id, {
                ...issue,
                state: "closed",
                resolution: d.text,
                closedBy: source,
              });
          }
          break;
        }
        case "project.note":
          if (noteFields.includes(d.field))
            notes[d.field as NoteField] = d.text;
          break;
        case "goal.updated":
          objective = d.objective;
          constraints = d.constraints ?? [];
          break;
        case "state.changed":
          stage = d.state;
          next = d.reason;
          break;
        case "decision":
          decisions.push({ source, decision: d });
          break;
        case "task.queue": {
          const stale =
            current &&
            (d.state === "completed" || d.state === "awaiting_confirmation") &&
            (!!r.superseded || !currentReceipt(d.receipt, snapshot()));
          tasks.push({
            source,
            id: d.id,
            state: stale ? "stale" : d.state,
            recordedState: stale ? d.state : undefined,
            objective: d.objective,
            dependencies: d.dependencies,
            priority: d.priority,
            historical: true,
          });
          break;
        }
        case "tool.result": {
          const { command, exitCode, summary, revision } = d.check;
          checks.push({
            source,
            command,
            exitCode,
            summary,
            revision,
            stale:
              current && (!revision || revision !== snapshot() || d.check.stale)
                ? true
                : undefined,
            historical: true,
          });
          break;
        }
      }
    }
    const facts = this.db
      .prepare(
        "SELECT body FROM facts WHERE workspace=? AND scope IN ('decision','project','knowledge') ORDER BY rowid",
      )
      .all(this.root)
      .map((r) => JSON.parse(String(r.body)) as Fact)
      .filter(active);
    for (const f of facts) {
      if (!updated || updated < f.updated) updated = f.updated;
      if (f.scope === "decision") decisions.push(f);
    }
    return {
      enabled: this.enabled,
      updated,
      description: notes.description,
      architecture: notes.architecture,
      stage: notes.stage ?? stage,
      stageHistorical: notes.stage === undefined && stage ? true : undefined,
      goal: notes.goal ?? objective,
      tasks,
      decisions,
      constraints: notes.constraint
        ? [...constraints, notes.constraint]
        : constraints,
      checks,
      issue: notes.issue,
      issues: [...issues.values()],
      next: notes.next ?? next,
      memory: facts.filter((f) => f.scope !== "decision"),
    };
  }
  document(path: string) {
    const s = this.status();
    const values: Record<string, unknown> = {
      "STATUS.md": s,
      "PROJECT.md": {
        description: s.description,
        architecture: s.architecture,
        constraints: s.constraints,
        goal: s.goal,
      },
      "ROADMAP.md": {
        goal: s.goal,
        stage: s.stage,
        stageHistorical: s.stageHistorical,
        tasks: s.tasks,
        issue: s.issue,
        issues: s.issues,
        next: s.next,
      },
      "DECISIONS.md": { decisions: s.decisions },
      "MEMORY.md": { memory: s.memory },
    };
    if (!Object.hasOwn(values, path))
      throw Error("Expected " + Object.keys(values).join(", "));
    const lines = [
      "# " + path.slice(0, -3),
      "",
      s.updated ?? "No timestamp",
      "",
    ];
    for (const [name, value] of Object.entries(
      values[path] as Record<string, unknown>,
    )) {
      if (value === undefined) continue;
      lines.push(
        "## " + name,
        "",
        ...JSON.stringify(value, null, 2)
          .split("\n")
          .map((line) => "    " + line),
        "",
      );
    }
    return lines.join("\n");
  }
}
