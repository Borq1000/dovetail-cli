import { WorkspaceBinding } from "../security/workspace.js";
import {
  checkChanges,
  fileDecision,
  type FileRules,
} from "../security/file-rules.js";
import fs from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { join, dirname, relative, isAbsolute, posix } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTwoFilesPatch } from "diff";
import { checkTreeParents, safePath, redact, readChecked } from "../security/path.js";
import { isDeepStrictEqual } from "node:util";

export const sha = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
export const MAX = 1048576;
export type Version = {
  hash: string;
  mode: number;
  directory?: true;
  // Tree snapshots are opaque. Show a manifest, never render the payload.
  tree?: true;
  size?: number;
} | null;
export const directoryVersion = {
  hash: sha("Dovetail directory"),
  mode: 0o700,
  directory: true,
} as const;
type Parent = { path: string; identity: string };
export function objectIdentity(root: string, path: string) {
  const stat = fs.lstatSync(safePath(root, path), {
    bigint: true,
    throwIfNoEntry: false,
  });
  return stat && [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}
function identity(path: string) {
  const s = fs.lstatSync(path, { bigint: true });
  if (!s.isDirectory()) throw Error("Not directory");
  return [s.dev, s.ino, s.birthtimeNs].join(":");
}
export function treeObject(
  root: string,
  path: string,
): { version: NonNullable<Version>; data?: Buffer } {
  const absolute = safePath(root, path, true);
  const stat = fs.lstatSync(absolute);
  const mode = stat.mode & 0o777;
  const required =
    process.platform === "win32" ? 0o600 : stat.isDirectory() ? 0o700 : 0o400;
  if (stat.mode & 0o7000 || (mode & required) !== required)
    throw Error("Unsupported tree permissions");
  if (stat.isDirectory())
    return { version: { ...directoryVersion, mode, tree: true as const } };
  const data = readChecked(absolute, MAX);
  return {
    version: { hash: sha(data), mode, tree: true as const, size: data.length },
    data,
  };
}
function treeLabel(v: NonNullable<Version>) {
  const mode = "0" + v.mode.toString(8);
  return v.directory
    ? "directory " + mode
    : "file " + mode + " " + v.size + " B SHA256 " + v.hash;
}
function objectAt(
  root: string,
  path: string,
  hint?: Version,
): { version: Version; text: string } {
  const absolute = safePath(root, path);
  const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (stat && hint?.tree) {
    const { version } = treeObject(root, path);
    return { version, text: treeLabel(version) };
  }
  if (stat?.isDirectory())
    return { version: directoryVersion, text: "[directory]" };
  return current(root, path);
}

export interface Change {
  path: string;
  rename?: string;
  // Mixed transactions (merge and checkpoint) can contain both move
  // endpoints and independent creations, deletions or edits.
  move?: true;
  before: Version;
  after: Version;
}
export function treeRow({ path, before, after }: Change) {
  return (
    (after ? "Create " : "Delete ") +
    JSON.stringify(path) +
    " " +
    treeLabel((before ?? after)!)
  );
}
function directoryCovered(dir: string, path: string, changes: Change[]) {
  const children = fs.opendirSync(dir);
  try {
    for (let entry; (entry = children.readSync());) {
      if (!changes.some((d) => d.path === path + "/" + entry.name))
        return false;
    }
    return true;
  } finally {
    children.closeSync();
  }
}
interface Transaction {
  id: string;
  changes: Change[];
  move?: boolean;
  parents?: Parent[];
}
interface History {
  inherited?: Transaction[];
  done: Transaction[];
  redo: Transaction[];
  points: string[];
  pending?: { kind: "undo" | "redo" | "edit"; tx: Transaction };
}
export type Recovery = {
  id: string;
  kind: "undo" | "redo" | "edit";
  paths: (Change & {
    current: Version | undefined;
    identity?: string;
    state: "applied" | "unchanged" | "conflict" | "unreadable";
  })[];
};
const same = (a: Version, b: Version) =>
  a?.hash === b?.hash && a?.mode === b?.mode && a?.directory === b?.directory;
const reverse = (changes: Change[]) =>
  changes.toReversed().map(({ path, rename, before, after, move }) => ({
    path: rename ?? path,
    rename: rename ? path : undefined,
    ...(move && { move }),
    before: after,
    after: before,
  }));

// Keep the endpoints even when subsequent text edits change the content.
// Collapsed patches omit paths with no net effect, e.g. intermediate names.
function movePaths(transactions: Transaction[]) {
  const paths = new Set<string>();
  for (const tx of transactions)
    for (const c of tx.changes) if (tx.move || c.move || c.rename) {
      paths.add(c.path);
      if (c.rename) paths.add(c.rename);
    }
  return paths;
}
export function textFile(buf: Buffer) {
  if (buf.length > MAX || buf.includes(0))
    throw Error("Binary or oversized file");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
}
export function normalize(root: string, path: string, write = false) {
  if (
    !path ||
    (process.platform !== "win32" && path.includes("\\")) ||
    isAbsolute(path) ||
    /[\x00-\x1f]/.test(path) ||
    path.split(/[\\/]/).includes("..")
  )
    throw Error("Use workspace-relative paths");
  return (
    relative(root, safePath(root, path, write)).replaceAll("\\", "/") || "."
  );
}
export function current(root: string, path: string) {
  const absolute = safePath(root, path);
  let info: fs.Stats;
  try {
    info = fs.lstatSync(absolute);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { version: null, text: "" };
    throw e;
  }
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX)
    throw Error("Unsafe or oversized file");
  const fd = fs.openSync(
    absolute,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
  );
  try {
    const stat = fs.fstatSync(fd);
    if (
      stat.size > MAX ||
      !stat.isFile() ||
      (info.dev !== 0 && stat.dev !== info.dev) ||
      stat.ino !== info.ino ||
      stat.nlink !== 1 ||
      safePath(root, path) !== absolute
    )
      throw Error("File changed while opening");
    const buf = Buffer.alloc(stat.size + 1);
    const length = fs.readSync(fd, buf, 0, buf.length, 0);
    if (length !== stat.size) throw Error("File changed while reading");
    const text = textFile(buf.subarray(0, length));
    return { text, version: { hash: sha(text), mode: stat.mode & 0o777 } };
  } finally {
    fs.closeSync(fd);
  }
}

export function preview(
  path: string,
  before: string | null,
  after: string | null,
) {
  const patch = createTwoFilesPatch(
    before === null ? "/dev/null" : "a/" + path,
    after === null ? "/dev/null" : "b/" + path,
    before ?? "",
    after ?? "",
    undefined,
    undefined,
    { timeout: 150 },
  );
  if (patch === undefined) throw Error("Diff too large");
  return redact(patch);
}

function save(path: string, text: string | Buffer) {
  const tmp = path + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, text, { flag: "wx", flush: true, mode: 0o600 });
    fs.renameSync(tmp, path);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export class Journal {
  private binding: WorkspaceBinding;
  private folder: string;
  private manifest: string;
  constructor(
    readonly root: string,
    state: string,
    session: string,
    private readonly fileRules: () => FileRules = () => undefined,
  ) {
    this.binding = new WorkspaceBinding(root, state);
    this.folder = join(state, "patches", sha(this.binding.key), sha(session));
    this.manifest = join(this.folder, "history.json");
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
  }
  history(): History {
    this.binding.check();
    return Journal.readHistory(this.manifest);
  }
  movePaths() {
    return movePaths(this.history().done);
  }
  static hasPending(state: string, workspace: string, session: string) {
    const manifest = join(
      state,
      "patches",
      sha(workspace),
      sha(session),
      "history.json",
    );
    return !!Journal.readHistory(manifest).pending;
  }
  private static readHistory(manifest: string): History {
    try {
      return JSON.parse(fs.readFileSync(manifest, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { done: [], redo: [], points: [] };
    }
  }
  lock<T>(fn: (h: History) => T) {
    const db = new DatabaseSync(join(this.folder, "..", "writer.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
      return fn(this.history());
    } finally {
      db.close();
    }
  }
  private persist(h: History) {
    save(this.manifest, JSON.stringify(h));
  }
  private bytes(v: NonNullable<Version>) {
    if (!/^[a-f0-9]{64}$/.test(v.hash)) throw Error("Invalid snapshot ID");
    const path = join(this.folder, v.hash);
    const stat = fs.lstatSync(path);
    // Forked sessions may share a blob by hard link.
    if (!stat.isFile() || stat.size > MAX) throw Error("Invalid snapshot");
    const data = fs.readFileSync(path);
    if (sha(data) !== v.hash || (v.tree && v.size !== data.length))
      throw Error("Invalid snapshot");
    return data;
  }
  private content(v: Version) {
    if (!v) return null;
    if (v.directory) return v.tree ? treeLabel(v) : "[directory]";
    const data = this.bytes(v);
    return v.tree ? treeLabel(v) : textFile(data);
  }
  private check(path: string, expected: Version) {
    this.binding.check();
    const now = objectAt(this.root, path, expected);
    if (!same(now.version, expected))
      throw Error(
        "Conflict: " + path + " changed; inspect /diff before retrying",
      );
    const dest = safePath(this.root, path, true);
    if (expected && normalize(this.root, path, true) !== path)
      throw Error("Conflict: path case changed");
    return dest;
  }
  private write({ path, rename, before, after }: Change, parents?: Parent[]) {
    const dest = this.check(path, before);
    if (rename) {
      if (
        safePath(this.root, rename, true) !== dest ||
        rename.toLowerCase() !== path.toLowerCase()
      )
        throw Error("Conflict: rename target changed");
      fs.renameSync(dest, join(this.root, rename));
      this.check(rename, after);
      return;
    }
    if (!after) {
      if (before?.directory) fs.rmdirSync(dest);
      else fs.unlinkSync(dest);
    } else {
      // Tree transactions list every directory explicitly. Never recreate
      // a missing ancestor that wasn't reviewed, even during recovery.
      const made = after.tree
        ? undefined
        : fs.mkdirSync(dirname(dest), {
            recursive: true,
            mode: 0o700,
          });
      if (made && parents) {
        let dir = dirname(dest);
        while (dir !== this.root && dir !== dirname(dir)) {
          const rel = relative(this.root, dir).replaceAll("\\", "/");
          parents.push({
            path: rel,
            identity: identity(safePath(this.root, rel, true)),
          });
          if (dir === made) break;
          dir = dirname(dir);
        }
      }
      if (after.directory) {
        this.check(path, before);
        fs.mkdirSync(dest, { mode: 0o700 });
        if (after.tree && process.platform !== "win32")
          fs.chmodSync(safePath(this.root, path, true), after.mode);
        this.check(path, after);
        return;
      }
      const bytes = this.bytes(after);
      const tmp = join(dirname(dest), ".dovetail-" + randomUUID() + ".tmp");
      this.check(path, before);
      const fd = fs.openSync(tmp, "wx", 0o600);
      try {
        try {
          fs.writeFileSync(fd, bytes);
          fs.fchmodSync(fd, after.mode);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        this.check(path, before);
        if (before) fs.renameSync(tmp, dest);
        else {
          fs.linkSync(tmp, dest);
          fs.unlinkSync(tmp);
        }
      } finally {
        if (fs.existsSync(tmp) && safePath(this.root, path, true) === dest)
          fs.rmSync(tmp, { force: true });
      }
    }
    this.check(path, after);
  }
  private finalize(h: History) {
    const { tx, kind } = h.pending!;
    if (kind === "undo") {
      for (const parent of [...(tx.parents ?? [])].sort(
        (a, b) => b.path.length - a.path.length,
      )) {
        try {
          // Optional cleanup cannot rely on consent for the explicit changes.
          if (
            fileDecision(this.fileRules(), "remove_directory", parent.path) !==
            "allow"
          )
            continue;
          const dir = safePath(this.root, parent.path, true);
          if (identity(dir) === parent.identity) fs.rmdirSync(dir);
        } catch {
          // A user-added file, changed identity or narrower policy wins.
        }
      }
      h.done.pop();
      h.redo.push(tx);
    } else {
      if (kind === "redo") h.redo.pop();
      else h.redo = [];
      h.done.push(tx);
    }
    delete h.pending;
    this.persist(h);
  }
  private inspect(h: History): Recovery | null {
    if (!h.pending) return null;
    const { tx, kind } = h.pending;
    const changes = kind === "undo" ? reverse(tx.changes) : tx.changes;
    const paths = changes.map((change): Recovery["paths"][number] => {
      const { path, rename, before, after } = change;
      try {
        const { version } = objectAt(this.root, path, before ?? after);
        const tree = before?.tree || after?.tree;
        const extra =
          version?.tree &&
          version.directory &&
          !directoryCovered(safePath(this.root, path, true), path, changes);
        return {
          ...change,
          ...(tree && { identity: this.identities([change])[0] }),
          current: version,
          state: extra
            ? "conflict"
            : same(version, after) &&
                (!rename || normalize(this.root, rename) === rename)
              ? "applied"
              : same(version, before) &&
                  (!rename || normalize(this.root, path) === path)
                ? "unchanged"
                : "conflict",
        };
      } catch {
        return { ...change, current: undefined, state: "unreadable" };
      }
    });
    return { id: tx.id, kind, paths };
  }
  inspectRecovery() {
    return this.inspect(this.history());
  }
  recover(expected?: Recovery, guard?: () => void) {
    return this.lock((h) => {
      const observed = this.inspect(h);
      guard?.();
      if (expected && !isDeepStrictEqual(expected, observed))
        throw Error("Conflict: pending patch changed after approval");
      if (!observed) return "";
      const changes = observed.paths;
      const report = changes.map(({ path, state }) => ({
        path,
        state: String(state),
      }));
      if (report.every((item) => item.state === "applied")) this.finalize(h);
      else {
        if (report.some((item) => item.state === "unreadable"))
          return JSON.stringify(report);
        const tree = changes.some((c) => c.before?.tree || c.after?.tree);
        // A conflict inside a tree can affect several other paths, e.g.
        // removing a parent directory after encountering an extra child.
        if (tree && report.some((item) => item.state === "conflict"))
          return JSON.stringify(report);
        const rollback = reverse(changes.filter((c) => c.state === "applied"));
        checkChanges(this.root, this.fileRules(), rollback, h.pending?.tx.move);
        if (tree) {
          this.preflight(rollback);
          for (const c of rollback) this.content(c.after);
        }
        for (let i = changes.length - 1; i >= 0; i--) {
          if (report[i].state !== "applied") continue;
          guard?.();
          this.write(reverse([changes[i]])[0]);
          report[i].state = "rolled back";
        }
        if (!report.some((item) => item.state === "conflict")) {
          delete h.pending;
          this.persist(h);
        }
      }
      return JSON.stringify(report);
    });
  }
  private preflight(changes: Change[]) {
    const creatable = new Set<string>();
    const removable: Change[] = [];
    const paths = new Set(changes.map((c) => c.path));
    for (const c of changes) {
      if ((c.before?.tree || c.after?.tree) && !paths.has(posix.dirname(c.path)))
        checkTreeParents(this.root, c.path);
      const path = this.check(c.path, c.before);
      if (
        c.before?.directory &&
        !c.after &&
        !directoryCovered(path, c.path, removable)
      )
        throw Error("Directory no longer empty");
      if (!c.after) removable.push(c);
      if (c.after?.tree) {
        if (c.after.directory) safePath(this.root, c.path, true, true);
        if (
          !fs
            .lstatSync(dirname(path), { throwIfNoEntry: false })
            ?.isDirectory() &&
          !creatable.has(posix.dirname(c.path))
        )
          throw Error("Conflict: missing destination parent");
      }
      if (c.after?.directory) creatable.add(c.path);
    }
  }
  commit(
    kind: "edit" | "undo" | "redo",
    patch?: Change[],
    blobs?: ReadonlyMap<string, string | Buffer>,
    review?: {
      checkpoint?: string;
      head: string;
      binding?: string;
      identities: (string | undefined)[];
    },
    move = false,
    verify?: () => void,
    guard?: () => void,
  ) {
    return this.lock((h) => {
      if (h.pending) throw Error("Pending patch: recover before writing");
      // Another writer may have held the lock since the approval. Validate
      // the observed objects, including read-only sources, under this lock.
      verify?.();
      if (
        review?.checkpoint &&
        (h.done.at(-1)?.id !== review.head ||
          !isDeepStrictEqual(patch, this.inverseSince(h, review.checkpoint)))
      )
        throw Error("Conflict: checkpoint history changed after approval");
      const tx: Transaction | undefined = patch
        ? { id: randomUUID(), changes: patch, ...(move && { move }) }
        : (kind === "undo" ? h.done : h.redo).at(-1);
      if (!tx) throw Error("Nothing to " + kind);
      const changes = kind === "undo" ? reverse(tx.changes) : tx.changes;
      checkChanges(this.root, this.fileRules(), changes, tx.move);
      if (
        review &&
        ((!review.checkpoint && tx.id !== review.head) ||
          (review.binding && review.binding !== sha(JSON.stringify(tx))) ||
          !isDeepStrictEqual(review.identities, this.identities(changes)))
      )
        throw Error("Conflict: history or object changed after approval");
      this.preflight(changes);
      for (const [hash, text] of blobs ?? [])
        save(join(this.folder, hash), text);
      for (const c of changes) {
        this.content(c.before);
        this.content(c.after);
      }
      guard?.();
      h.pending = { kind, tx };
      this.persist(h);
      if (kind !== "undo") tx.parents = [];
      for (const c of changes) {
        guard?.();
        this.write(c, kind === "undo" ? undefined : tx.parents);
      }
      this.finalize(h);
      return JSON.stringify({
        id: tx.id,
        changes: changes.map((c) => ({
          path: c.rename ?? c.path,
          hash: c.after?.hash ?? null,
        })),
      });
    });
  }
  private identities(changes: Change[]) {
    return changes.map((c) => {
      const object = objectIdentity(this.root, c.path);
      if (!(c.before?.tree || c.after?.tree)) return object;
      let parent = posix.dirname(c.path);
      while (parent !== "." && !objectIdentity(this.root, parent))
        parent = posix.dirname(parent);
      return JSON.stringify([
        object,
        parent,
        objectIdentity(this.root, parent),
      ]);
    });
  }
  prepareHistory(kind: "undo" | "redo", guard?: () => void) {
    const h = this.history();
    if (h.pending) throw Error("Pending patch: recover before writing");
    const tx = (kind === "undo" ? h.done : h.redo).at(-1);
    if (!tx) throw Error("Nothing to " + kind);
    const changes = kind === "undo" ? reverse(tx.changes) : tx.changes;
    checkChanges(this.root, this.fileRules(), changes, tx.move);
    const review = {
      head: tx.id,
      binding: sha(JSON.stringify(tx)),
      identities: this.identities(changes),
    };
    this.preflight(changes);
    const diff =
      tx.id +
      "\n" +
      changes
        .map((c) => {
          if ((!c.before || !c.after) && (c.before?.tree || c.after?.tree)) {
            this.content(c.before);
            this.content(c.after);
            return treeRow(c);
          }
          return (
            (c.before?.hash ?? "new") +
            "\n" +
            (c.rename
              ? "Rename " + c.path + " → " + c.rename
              : preview(c.path, this.content(c.before), this.content(c.after)))
          );
        })
        .join("\n");
    return {
      diff,
      paths: changes.map((c) => c.path),
      apply: () =>
        this.commit(kind, undefined, undefined, review, false, undefined, guard),
    };
  }
  checkpoint() {
    return this.lock((h) => {
      if (h.pending) throw Error("Pending patch: recover before checkpoint");
      const point = h.done.at(-1)?.id ?? "base";
      h.points.push(point);
      this.persist(h);
      return point;
    });
  }
  checkpoints() {
    const h = this.history();
    const active = new Set(["base", ...h.done.map((tx) => tx.id)]);
    return [...new Set(h.points.filter((id) => active.has(id)))];
  }
  // Collapse a continuous sequence of agent changes to one inverse per
  // path. The first preimage includes any pre-existing user work. If the
  // agent ever built on a manual edit in the middle, there is no safe
  // single inverse for that path.
  private inverseSince(h: History, id: string) {
    if (h.pending) throw Error("Pending patch: recover before restoring");
    const start =
      id === "base" ? 0 : h.done.findIndex((tx) => tx.id === id) + 1;
    if (!h.points.includes(id) || (id !== "base" && !start))
      throw Error("Checkpoint is not on the active branch");
    const inverse = new Map<string, Change>();
    const transactions = h.done.slice(start);
    for (const tx of transactions) {
      for (const c of tx.changes) {
        if (c.rename) throw Error("Use /undo for case-only renames");
        const key =
          process.platform === "win32" ? c.path.toLowerCase() : c.path;
        const prior = inverse.get(key);
        if (prior) {
          if (prior.path !== c.path || !same(prior.before, c.before))
            throw Error(
              "Conflict: external edit between agent changes to " + c.path,
            );
          prior.before = c.after;
        } else
          inverse.set(key, { path: c.path, before: c.after, after: c.before });
      }
    }
    const patch = [...inverse.values()]
      .reverse()
      .filter((c) => !same(c.before, c.after));
    const moved = movePaths(transactions);
    for (const c of patch) {
      if (c.before && c.after && (c.before.directory || c.after.directory))
        throw Error("Use /undo for directory replacements");
      if ((!c.before || !c.after) && moved.has(c.path)) c.move = true;
    }
    for (const c of inverse.values()) this.check(c.path, c.before);
    if (!patch.length) throw Error("Nothing to restore");
    return patch;
  }
  restoreCheckpoint(id: string, guard?: () => void) {
    const history = this.history();
    const patch = this.inverseSince(history, id);
    checkChanges(this.root, this.fileRules(), patch);
    const review = {
      checkpoint: id,
      head: history.done.at(-1)!.id,
      identities: this.identities(patch),
    };
    let diff = "";
    for (const { path, before, after } of patch) {
      if (before && after && before.mode !== after.mode)
        diff +=
          "Mode " +
          path +
          " " +
          before.mode.toString(8) +
          " → " +
          after.mode.toString(8) +
          "\n";
      diff += preview(path, this.content(before), this.content(after));
      if (diff.length > 120000)
        throw Error("Checkpoint diff too large for full review; use /undo");
    }
    return {
      diff,
      paths: patch.map((c) => c.path),
      protected: true,
      apply: () =>
        this.commit("edit", patch, undefined, review, false, undefined, guard),
    };
  }
  diff(path?: string) {
    const h = this.history();
    let result = "";
    const last = new Map<string, Version>();
    const deleted = new Map<string, Version>();
    for (const tx of [
      ...(h.inherited ?? []),
      ...h.done,
      ...(h.pending ? [h.pending.tx] : []),
    ]) {
      const label =
        tx === h.pending?.tx
          ? "Pending "
          : h.inherited?.includes(tx)
            ? "Inherited "
            : "Agent ";
      for (const c of tx.changes) {
        if (path && path !== c.path && path !== c.rename) continue;
        if (c.rename) {
          safePath(this.root, c.rename);
          result +=
            label + tx.id + "\nRename " + c.path + " → " + c.rename + "\n";
          last.delete(c.path);
          last.set(c.rename, c.after);
          continue;
        }
        safePath(this.root, c.path);
        if (last.has(c.path) && !same(last.get(c.path)!, c.before))
          result +=
            "External\n" +
            preview(
              c.path,
              this.content(last.get(c.path)!),
              this.content(c.before),
            );
        result +=
          label +
          tx.id +
          "\n" +
          preview(c.path, this.content(c.before), this.content(c.after));
        last.set(c.path, c.after);
        if (!c.after && c.before?.tree) deleted.set(c.path, c.before);
        if (result.length > 120000) return result.slice(0, 120000) + "\n…";
      }
    }
    for (const [name, v] of last) {
      // An external replacement at a deleted tree path may also be binary.
      const now = objectAt(this.root, name, v ?? deleted.get(name));
      if (!same(now.version, v))
        result +=
          "External\n" +
          preview(name, this.content(v), now.version ? now.text : null);
    }
    return result;
  }
}
