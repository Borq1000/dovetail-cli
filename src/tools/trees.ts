import fs from "node:fs";
import { posix } from "node:path";
import {
  checkChanges,
  FileDenied,
  type FileRules,
} from "../security/file-rules.js";
import { checkTreeParents, safePath } from "../security/path.js";
import {
  Journal,
  MAX,
  normalize,
  objectIdentity,
  sha,
  treeObject,
  treeRow,
  type Change,
} from "./files.js";
import type { Prepared } from "./schema.js";

const maxEntries = 50;
const maxBytes = 4 * MAX;

function checkedPath(
  root: string,
  value: string,
  clean: (s: string) => string,
) {
  const path = normalize(root, value, true);
  if (
    path !== value.replaceAll("\\", "/") ||
    path.length > 512 ||
    path.split("/").length > 16 ||
    /[\p{C}\p{Zl}\p{Zp}\uFFFD]/u.test(path) ||
    /(?:^|\/)(?:[^/]*\.git|\.git(?:config|modules|-credentials))(?:\/|$)/i.test(
      path,
    ) ||
    clean(path) !== path
  )
    throw Error("Unsafe or unreviewable tree path");
  return path;
}
function checkContent(data: Buffer, clean: (s: string) => string) {
  // The public cleaner also strips terminal controls. Treat them both as
  // separators between tokens and as padding (e.g. UTF-16 ASCII secrets).
  const raw = data.toString("utf8");
  const control = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
  const joined = raw.replace(control, "");
  const separated = raw.replace(control, "\n");
  if (
    clean(joined) !== joined ||
    (joined !== separated && clean(separated) !== separated)
  )
    throw Error("Sensitive tree content");
}

// A bounded walk may not skip even one rejected entry. Missing directories,
// secret paths, ignored children, hardlinks and links all abort the manifest.
function manifest(
  root: string,
  argv: readonly string[],
  clean: (s: string) => string,
) {
  const [action, source, destination] = argv;
  const move = action === "move";
  if (!(
    (move && argv.length === 3) ||
    (action === "delete" && argv.length === 2)
  ))
    throw Error("Use /tree move SOURCE DEST or /tree delete SOURCE");
  const from = checkedPath(root, source, clean);
  const to = move ? checkedPath(root, destination, clean) : undefined;
  checkTreeParents(root, from);
  if (to) checkTreeParents(root, to);
  const identities = new Map<string, string>();
  const bind = (path: string) => {
    const id = objectIdentity(root, path);
    if (!id) throw Error("Conflict: missing object or parent");
    identities.set(path, id);
  };
  bind(posix.dirname(from));
  if (to) {
    bind(posix.dirname(to));
    if (to.toLowerCase().startsWith(from.toLowerCase() + "/"))
      throw Error("Nested move destination");
  }
  const created: Change[] = [],
    removed: Change[] = [];
  const blobs = new Map<string, Buffer>();
  let total = 0;
  function walk(path: string) {
    if (removed.length >= maxEntries) throw Error("Tree entry limit exceeded");
    checkedPath(root, path, clean);
    bind(path);
    const { version, data } = treeObject(root, path);
    if (data) {
      total += data.length;
      if (total > maxBytes) throw Error("Tree byte limit exceeded");
      checkContent(data, clean);
      blobs.set(version.hash, data);
    }
    removed.push({ path, before: version, after: null });
    if (to) {
      const target = checkedPath(root, to + path.slice(from.length), clean);
      const dest = safePath(root, target, true, !!version.directory);
      if (fs.lstatSync(dest, { throwIfNoEntry: false }))
        throw Error("Destination exists");
      created.push({ path: target, before: null, after: version });
    }
    if (!version.directory) return;
    const children: string[] = [];
    const dir = fs.opendirSync(safePath(root, path, true));
    try {
      for (let entry; (entry = dir.readSync());) {
        if (removed.length + children.length >= maxEntries)
          throw Error("Tree entry limit exceeded");
        children.push(entry.name);
      }
    } finally {
      dir.closeSync();
    }
    if (["HEAD", "objects", "refs"].every((name) => children.includes(name)))
      throw Error("Cannot snapshot Git metadata");
    for (const name of children.sort()) walk(path + "/" + name);
  }
  walk(from);
  // Publish to unused destinations first. Delete exact children before
  // removing an empty directory. Reversing this sequence is the inverse.
  const changes = created.concat(removed.reverse());
  const binding = sha(JSON.stringify([changes, [...identities]]));
  return { changes, blobs, binding, move, total };
}

// Direct foreground command only. This is intentionally outside the model
// tool registry so no existing grants or model read witnesses apply.
export function prepareTree(
  journal: Journal,
  args: readonly string[],
  rules: () => FileRules,
  guard: () => void,
  clean: (s: string) => string,
): Prepared {
  guard();
  if (journal.history().pending)
    throw Error("Pending patch: recover before writing");
  const argv = [...args];
  const { root } = journal;
  const { changes, blobs, binding, move, total } = manifest(root, argv, clean);
  const policy = rules();
  checkChanges(root, policy, changes, move);
  const expected = JSON.stringify(policy);
  const check = () => {
    guard();
    if (JSON.stringify(rules()) !== expected) throw new FileDenied();
  };
  const diff = [
    move ? "Move" : "Delete",
    JSON.stringify(root),
    total + " B",
    ...changes.map(treeRow),
  ].join("\n");
  if (diff.length > 32000 || clean(diff) !== diff)
    throw Error("Unreviewable or oversized tree manifest");
  let used = false;
  return {
    binding,
    paths: changes.map((c) => c.path),
    diff,
    protected: true,
    askOnce: true,
    apply() {
      if (used) throw Error("Tree approval already consumed");
      used = true;
      return journal.commit(
        "edit",
        changes,
        blobs,
        undefined,
        move,
        () => {
          check();
          if (manifest(root, argv, clean).binding !== binding)
            throw Error("Conflict: tree changed after preview");
          check();
        },
        check,
      );
    },
  };
}
