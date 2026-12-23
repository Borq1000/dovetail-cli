import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Call } from "../providers/types.js";

// Hash the tool and arguments, never the transient call ID, role, mode,
// profile, preview or checkout path. Preserve array order (especially argv).
export function denialKey(
  call: Call,
  root: string,
  kind: "file" | "process" | "other",
) {
  function local(value: unknown) {
    if (typeof value !== "string") return value;
    const path = relative(root, resolve(root, value)) || ".";
    return process.platform === "win32" ? path.toLowerCase() : path;
  }
  const args = { ...call.arguments };
  if (kind === "file") {
    if ("path" in args) args.path = local(args.path);
    if ("to" in args) args.to = local(args.to);
    if (call.name === "apply_patch" && Array.isArray(args.changes))
      args.changes = args.changes.map((edit) => ({
        ...edit,
        path: local(edit?.path),
      }));
  }
  if (kind === "process") {
    args.cwd = local(args.cwd ?? ".");
    args.env ??= {};
  }
  const canonical = JSON.stringify([call.name, args], (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

// Independent of expiring grants. Revoking all *permissions* must never
// silently remove restrictions. Match against the issuing project's identity.
export class ProjectDenials {
  private readonly path: string;
  constructor(home: string, identity: string) {
    this.path = join(home, "denials-" + identity + ".sqlite");
  }

  private access<T>(
    mode: "read" | "save" | "remove",
    fn: (db: DatabaseSync) => T,
  ) {
    const stat = lstatSync(this.path, { throwIfNoEntry: false });
    if (!stat && mode !== "save") return;
    if (stat && (!stat.isFile() || stat.nlink !== 1))
      throw Error("Unsafe project denial database");
    const db = new DatabaseSync(this.path, { readOnly: mode === "read" });
    try {
      db.exec("PRAGMA busy_timeout=3000");
      if (mode === "save")
        db.exec(
          "CREATE TABLE IF NOT EXISTS denials (id TEXT PRIMARY KEY, name TEXT NOT NULL, action TEXT UNIQUE NOT NULL)",
        );
      return fn(db);
    } finally {
      db.close();
    }
  }

  find(action: string) {
    return this.access("read", (db) => {
      const row = db
        .prepare("SELECT id FROM denials WHERE action=?")
        .get(action);
      return row && String(row.id);
    });
  }

  save(name: string, action: string) {
    return this.access("save", (db) => {
      const row = db
        .prepare(
          "INSERT INTO denials VALUES (?,?,?) ON CONFLICT(action) DO UPDATE SET name=excluded.name RETURNING id",
        )
        .get(randomUUID(), name, action);
      return String(row!.id);
    })!;
  }

  list() {
    return (
      this.access("read", (db) =>
        db
          .prepare(
            "SELECT id, name, substr(action,1,12) AS fingerprint FROM denials ORDER BY rowid",
          )
          .all(),
      ) ?? []
    );
  }

  unblock(id: string) {
    return !!this.access(
      "remove",
      (db) => db.prepare("DELETE FROM denials WHERE id=?").run(id).changes,
    );
  }
}
