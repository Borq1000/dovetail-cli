import { WorkspaceBinding } from "./workspace.js";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ProcessSpec, SandboxInputs } from "./process.js";

export type GrantRequest = {
  // Hash of normalized arguments, effective permissions, mode, root, active
  // trust generation, environment, sandbox image and limits. Never store argv.
  action: string;
  name: string;
  inputs?: SandboxInputs;
  allowSourceChanges?: boolean;
  beforeStart?: () => void;
  audit?: { rule: string; scope: Scope; source: "grant-save" | "grant-use" };
};

type Scope = "task" | "session" | "project";
type Grant = {
  id: string;
  scope: Scope;
  generation: string;
  action: string;
  name: string;
  bound: string;
  sources: string[];
  expires: number;
  remaining: number;
};

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function canVarySource(spec: ProcessSpec) {
  return [
    ["npm", "test"],
    ["npm", "run", "test"],
    ["node", "--test"],
    ["go", "test", "./..."],
    ["python", "-m", "unittest"],
    ["python3", "-m", "unittest"],
    ["python", "-m", "pytest"],
    ["python3", "-m", "pytest"],
  ].some(
    (args) =>
      JSON.stringify([spec.executable, ...spec.argv]) === JSON.stringify(args),
  );
}

// Only exact, existing non-executable source files. A user-specified source
// may itself run code during tests. Hence reusable source grants require
// network-disabled, disposable Docker copies and fixed test entrypoints.
function binding(request: GrantRequest, sources: string[]) {
  if (sources.length === 0) return digest([request.action, request.inputs]);
  if (
    !request.allowSourceChanges ||
    request.name !== "test" ||
    !request.inputs ||
    sources.length > 32 ||
    new Set(sources).size !== sources.length
  )
    return;
  const paths = new Set(sources);
  let hits = 0;
  const entries = request.inputs.map(([path, mode, sha]) => {
    if (!paths.has(path)) return [path, mode, sha];
    if (
      mode !== 0o644 ||
      !/^src\/(?:[\w-]+\/)*[\w-]+\.(?:py|ts|tsx|js|jsx|go)$/.test(path) ||
      /(?:^|\/)(?:__|test|conftest\.py$)|(?:\/|[_-])(?:specs?|tests?)(?:\/|[_-]|\.)/i.test(
        path,
      )
    )
      return;
    hits++;
    return [path, mode, "mutable"];
  });
  return hits === paths.size ? digest([request.action, entries]) : undefined;
}

export class ApprovalBook {
  private local = new Map<string, Grant>();
  private path: string;
  private readonly workspace: WorkspaceBinding;
  constructor(
    home: string,
    root: string,
    private now = Date.now,
  ) {
    this.workspace = new WorkspaceBinding(root, home);
    this.path = join(
      home,
      "approvals-" + digest(this.workspace.key) + ".sqlite",
    );
  }

  // Re-read every persistent decision from disk so concurrent CLI instances
  // cannot spend the same final repeat, or reuse a revoked rule after restart.
  private persistent<T>(fn: (db: DatabaseSync) => T, readOnly = false): T {
    this.workspace.check();
    const db = new DatabaseSync(this.path, { readOnly });
    try {
      if (readOnly) {
        db.exec("PRAGMA busy_timeout=3000");
        return fn(db);
      }
      db.exec(
        "PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY, entry TEXT NOT NULL); BEGIN IMMEDIATE",
      );
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  private read(db: DatabaseSync): Grant[] {
    return db
      .prepare("SELECT entry FROM approvals")
      .all()
      .map((row) => JSON.parse(String(row.entry)) as Grant);
  }
  private valid(item: Grant, generation: string) {
    return (
      item.generation === generation &&
      item.remaining > 0 &&
      item.expires > this.now()
    );
  }
  list(generation: string) {
    const rows = [...this.local.values()];
    if (existsSync(this.path))
      rows.push(...this.persistent((db) => this.read(db)));
    return rows
      .filter((item) => this.valid(item, generation))
      .map(({ id, scope, name, sources, action, remaining, expires }) => ({
        id,
        scope,
        name,
        sources,
        action: action.slice(0, 12),
        remaining,
        expires: new Date(expires).toISOString(),
      }));
  }
  clear(scope: "task" | "session") {
    for (const [id, item] of this.local)
      if (scope === "session" || item.scope === "task") this.local.delete(id);
  }
  revoke(id: string) {
    if (!id) throw Error("Use /approvals revoke <id|all>");
    const all = id === "all";
    const count = all ? this.local.size : Number(this.local.delete(id));
    if (all) this.local.clear();
    if (!existsSync(this.path)) return count;
    return (
      count +
      this.persistent((db) =>
        Number(
          (all
            ? db.prepare("DELETE FROM approvals").run()
            : db.prepare("DELETE FROM approvals WHERE id=?").run(id)
          ).changes,
        ),
      )
    );
  }

  private guard(
    item: Grant,
    request: GrantRequest,
    source: "grant-save" | "grant-use",
  ) {
    request.audit = { rule: item.id, scope: item.scope, source };
    request.beforeStart = () => {
      this.workspace.check();
      const stillExists =
        item.scope === "project"
          ? existsSync(this.path) &&
            this.persistent(
              (db) =>
                !!db.prepare("SELECT 1 FROM approvals WHERE id=?").get(item.id),
            )
          : this.local.has(item.id);
      if (!stillExists || item.expires <= this.now())
        throw Error("Approval revoked or expired");
    };
  }
  save(
    scope: Scope,
    generation: string,
    request: GrantRequest,
    sources: string[],
  ) {
    this.workspace.check();
    if (!generation) throw Error("No project trust");
    const bound = binding(request, sources);
    if (!bound)
      throw Error(
        "Invalid source grant. Specify existing files such as src/app.ts",
      );
    const item: Grant = {
      id: randomUUID(),
      scope,
      generation,
      action: request.action,
      name: request.name,
      bound,
      sources: [...sources],
      remaining: 20,
      expires: this.now() + 86400000,
    };
    if (scope === "project")
      this.persistent((db) => {
        for (const row of this.read(db))
          if (row.expires <= this.now())
            db.prepare("DELETE FROM approvals WHERE id=?").run(row.id);
        db.prepare("INSERT INTO approvals VALUES (?,?)").run(
          item.id,
          JSON.stringify(item),
        );
      });
    else this.local.set(item.id, item);
    this.guard(item, request, "grant-save");
    return item.id;
  }
  private matches(generation: string, request: GrantRequest) {
    return (item: Grant) =>
      this.valid(item, generation) &&
      item.name === request.name &&
      item.action === request.action &&
      item.bound === binding(request, item.sources);
  }
  // Advisory only. Never arm a launch guard or reserve a repeat.
  preview(generation: string, request: GrantRequest) {
    this.workspace.check();
    if (!generation) return;
    const matches = this.matches(generation, request);
    for (const item of this.local.values()) if (matches(item)) return item.id;
    if (!existsSync(this.path)) return;
    return this.persistent((db) => this.read(db).find(matches)?.id, true);
  }
  consume(generation: string, request: GrantRequest): string | undefined {
    this.workspace.check();
    if (!generation) return;
    const matches = this.matches(generation, request);
    for (const item of this.local.values())
      if (matches(item)) {
        item.remaining--;
        this.guard(item, request, "grant-use");
        return item.id;
      }
    if (!existsSync(this.path)) return;
    return this.persistent((db) => {
      const item = this.read(db).find(matches);
      if (!item) return;
      item.remaining--;
      db.prepare("UPDATE approvals SET entry=? WHERE id=?").run(
        JSON.stringify(item),
        item.id,
      );
      this.guard(item, request, "grant-use");
      return item.id;
    });
  }
}
