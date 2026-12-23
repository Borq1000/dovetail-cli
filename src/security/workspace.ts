import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// Keep the original trust digest to recognize existing workspaces on upgrade.
export function workspaceIdentity(root: string) {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino)
    throw Error("Workspace identity unavailable");
  return hash([root, stat.dev, stat.ino, stat.birthtimeNs].join("|"));
}
export function legacyOwner(record: unknown): string | null {
  if (typeof record === "string")
    return /^[a-f0-9]{64}$/.test(record) ? record : null;
  if (!record || typeof record !== "object") return null;
  if ("legacyOwner" in record)
    return typeof record.legacyOwner === "string" &&
      /^[a-f0-9]{64}$/.test(record.legacyOwner)
      ? record.legacyOwner
      : null;
  if (
    "generation" in record &&
    typeof record.generation === "string" &&
    record.generation &&
    "identity" in record &&
    typeof record.identity === "string" &&
    /^[a-f0-9]{64}$/.test(record.identity)
  )
    return record.identity;
  return null;
}

// A fresh grant cannot attest to the provenance of older path-only data.
// Keep old namespaces in place for their original owner (including WAL files,
// undo history, and unresolved costs). Other roots use an opaque namespace.
export function workspaceKey(
  home: string,
  root: string,
  identity = workspaceIdentity(root),
) {
  if (home !== ":memory:") {
    const path = join(home, "trust-" + hash(root) + ".json");
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st) {
      if (!st.isFile() || st.nlink !== 1 || st.size > 4096)
        throw Error("Unsafe project trust record");
      const record: unknown = JSON.parse(
        readFileSync(path, "utf8").replace(/^\uFEFF/, ""),
      );
      if (legacyOwner(record) === identity) return root;
    }
  }
  return "dt:project:" + identity;
}
export class WorkspaceBinding {
  readonly identity: string;
  readonly key: string;
  constructor(
    private root: string,
    home: string,
  ) {
    this.identity = workspaceIdentity(root);
    this.key = workspaceKey(home, root, this.identity);
  }
  check() {
    if (
      workspaceIdentity(this.root) !== this.identity ||
      realpathSync.native(this.root) !== this.root
    )
      throw Error("Project identity changed. Reopen this workspace.");
    return this.key;
  }
}
