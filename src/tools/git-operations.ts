import {
  existsSync,
  lstatSync,
  realpathSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { Tool } from "../core/index.js";
import type { Config } from "../config.js";
import { fileDecision } from "../security/file-rules.js";
import { workspaceIdentity } from "../security/workspace.js";
import { readChecked, safePath } from "../security/path.js";
import { current, normalize, sha, textFile } from "./files.js";
import { gitBytes } from "./git.js";
import type { Args } from "./schema.js";

export interface GitPolicy {
  branch?: "ask" | "deny";
  commit?: "ask" | "deny";
  pushTo?: string;
}
const branch = {
  type: "string",
  maxLength: 100,
  pattern: "^[A-Za-z0-9][A-Za-z0-9_/-]*$",
};
function tool(name: string, description: string, properties: Args): Tool {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties,
      additionalProperties: false,
      required: Object.keys(properties),
    },
  };
}
export const gitWrites = [
  tool("git_branch", "Create a new local branch at HEAD without switching.", {
    branch,
  }),
  tool(
    "git_commit",
    "Commit only named modified tracked files on the current branch. Requires a clean index.",
    {
      message: { type: "string", minLength: 1, maxLength: 512 },
      paths: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        uniqueItems: true,
        items: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
  ),
  tool(
    "git_push_local",
    "Publish just the current HEAD as a shallow snapshot to the user's configured empty local test repository. Creates one new branch.",
    { branch },
  ),
];
export function gitAllowed(policy: GitPolicy | undefined, name: string) {
  switch (name) {
    case "git_branch":
      return policy?.branch === "ask";
    case "git_commit":
      return policy?.commit === "ask";
    case "git_push_local":
      return !!policy?.pushTo;
    default:
      return false;
  }
}
function requireSafe(value: unknown): asserts value {
  if (!value)
    throw Error(
      "Unsupported Git operation, unsafe repository or unreviewable changes",
    );
}
function outside(base: string, path: string) {
  const part = relative(base, path);
  return part === ".." || part.startsWith(".." + sep) || isAbsolute(part);
}
function decode(bytes: Buffer) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}

// Only ordinary independent repositories. In particular a .git file can
// point to a different project, a linked worktree or another worker.
function repository(owner: Config, dir: string, bare: boolean) {
  const meta = bare ? dir : join(dir, ".git");
  requireSafe(
    realpathSync.native(meta) === meta && lstatSync(meta).isDirectory(),
  );
  let budget = 30000;
  function inspect(path: string, depth: number) {
    requireSafe(depth < 40);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      requireSafe(--budget > 0 && !entry.isSymbolicLink());
      const file = join(path, entry.name);
      if (entry.isDirectory()) inspect(file, depth + 1);
      else {
        requireSafe(entry.isFile() && lstatSync(file).nlink === 1);
        // for-each-ref omits dangling symbolic and broken loose refs.
        if (bare) requireSafe(outside(join(meta, "refs"), file));
      }
    }
  }
  inspect(meta, 0);
  for (const file of [
    "commondir",
    "config.worktree",
    "objects/info/alternates",
    "info/grafts",
    "shallow",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-apply",
    "rebase-merge",
    "sequencer",
    "index.lock",
  ])
    requireSafe(!existsSync(join(meta, file)));
  const bytes = (args: string[], input?: Buffer) =>
    gitBytes(
      dir,
      ["--git-dir=" + meta, ...(bare ? [] : ["--work-tree=" + dir]), ...args],
      input,
      owner.gitBoundaries,
    );
  const run = (...args: string[]) => decode(bytes(args));
  const config = join(meta, "config");
  const configHash = sha(readChecked(config, 65536));
  const keys = run(
    "config",
    "--file",
    config,
    "--no-includes",
    "--name-only",
    "-z",
    "--list",
  );
  for (const key of keys.split("\0").filter(Boolean))
    requireSafe(
      /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode|autocrlf|eol|hookspath)|user\.(?:name|email)|remote\.[\w-]+\.(?:url|fetch)|branch\.[\w/-]+\.(?:remote|merge))$/i.test(
        key,
      ),
    );
  requireSafe(run("config", "--bool", "core.bare").trim() === String(bare));
  const binding = [workspaceIdentity(meta), configHash];
  return { bytes, run, binding };
}
function oid(id: string) {
  requireSafe(/^[a-f0-9]{40}$/.test(id));
  return id;
}
function targetFor(config: Config, path: string) {
  requireSafe(
    isAbsolute(path) &&
      !/^[\\/]{2}|[\x00-\x1f]/.test(path) &&
      /^dovetail-[\w-]+\.git$/.test(basename(path)),
  );
  requireSafe(!outside(realpathSync.native(tmpdir()), path));
  for (const base of config.gitBoundaries)
    requireSafe(outside(base, path) && outside(path, base));
  requireSafe(realpathSync.native(path) === path);
  const target = repository(config, path, true);
  requireSafe(!target.run("for-each-ref") && !existsSync(join(path, "index")));
  const objects = join(path, "objects");
  requireSafe(
    readdirSync(objects).every(
      (name) =>
        (name === "info" || name === "pack") &&
        !readdirSync(join(objects, name)).length,
    ),
  );
  requireSafe(
    /^ref: refs\/heads\/[A-Za-z0-9][A-Za-z0-9_/-]*\r?\n?$/.test(
      decode(readChecked(join(path, "HEAD"), 1024)),
    ),
  );
  return target;
}

// A shallow transfer keeps the exact commit ID without transferring
// unreviewed parents, tags, reflogs or unreachable objects. No transport
// helper, remote, receive-pack or model-provided destination is involved.
function snapshot(
  config: Config,
  source: ReturnType<typeof repository>,
  head: string,
) {
  const objects = new Map<string, { type: string; data: Buffer }>();
  const load = (type: string, id: string) => {
    const data = source.bytes(["cat-file", type, oid(id)]);
    objects.set(id, { type, data });
    return data;
  };
  const message = textFile(load("commit", head));
  const tree = oid(source.run("rev-parse", head + "^{tree}").trim());
  load("tree", tree);
  const entries = source
    .run("ls-tree", "-r", "-t", "-z", tree)
    .split("\0")
    .filter(Boolean);
  requireSafe(entries.length && entries.length <= 48);
  const parents = config.gitParentRoots;
  const paths: string[] = [];
  let preview = JSON.stringify({ commit: message });
  for (const entry of entries) {
    const match =
      /^(100644|100755|040000) (blob|tree) ([0-9a-f]{40})\t([^\t\r\n]+)$/.exec(
        entry,
      );
    requireSafe(match);
    const [, mode, type, id, path] = match;
    requireSafe(
      normalize(config.root, path) === path &&
        parents.every((parent) => normalize(parent, path) === path) &&
        (mode === "040000") === (type === "tree"),
    );
    const data = load(type, id);
    if (type === "blob") {
      paths.push(path);
      const content = textFile(data);
      requireSafe(
        config.clean(content) === content && config.clean(path) === path,
      );
      preview += "\n" + JSON.stringify({ path, mode, id, content });
    }
    requireSafe(Buffer.byteLength(preview) <= 16384);
  }
  requireSafe(!source.run("ls-files", "-ci", "--exclude-standard", "-z"));
  // Scoped seeds may omit .gitignore. Recheck only the proposed paths in
  // the granting checkout, including its private .git/info/exclude rules.
  for (const root of parents)
    requireSafe(
      paths.length &&
        !gitBytes(
          root,
          [
            "--git-dir=" + join(root, ".git"),
            "--work-tree=" + root,
            "ls-files",
            "-ci",
            "--exclude-standard",
            "-z",
            "--",
            ...paths,
          ],
          undefined,
          config.gitBoundaries,
        ).length,
    );
  requireSafe(config.clean(message) === message);
  return {
    objects,
    preview,
    shallow: /^parent [a-f0-9]{40}$/m.test(message.split("\n\n")[0]),
  };
}

export function prepareGit(config: Config, name: string, args: Args) {
  const root = safePath(config.root, ".");
  const policy = config.gitPolicy();
  requireSafe(policy && gitAllowed(policy, name));
  const source = repository(config, root, false);
  const { run } = source;
  const ref = run("symbolic-ref", "--no-recurse", "HEAD").trim();
  requireSafe(/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9_/-]*$/.test(ref));
  requireSafe(ref === run("symbolic-ref", "HEAD").trim());
  const head = oid(run("rev-parse", "--verify", "HEAD^{commit}").trim());
  const index = sha(readChecked(join(root, ".git", "index"), 16 * 1024 * 1024));
  const binding = [...source.binding, head, ref, index];
  const base = ref + " " + head + "\n";
  if (name !== "git_branch")
    requireSafe(
      !run(
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-textconv",
        "--name-only",
        "-z",
        head,
        "--",
      ),
    );
  if (name === "git_commit") {
    const paths = args.paths as string[],
      message = String(args.message);
    requireSafe(message.trim() && !/[\x00-\x1f]/.test(message));
    for (const path of paths) {
      requireSafe(
        normalize(root, path) === path &&
          fileDecision(config.fileRules, "edit_file", path) !== "deny",
      );
      const file = current(root, path);
      requireSafe(file.version && config.clean(file.text) === file.text);
      binding.push(JSON.stringify(file.version));
      const stage = run("ls-files", "--stage", "-v", "-z", "--", path);
      requireSafe(
        /^H 100(?:644|755) [0-9a-f]{40} 0\t/.test(stage) &&
          stage.slice(stage.indexOf("\t") + 1) === path + "\0",
      );
    }
    const diff = run(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      head,
      "--",
      ...paths,
    );
    requireSafe(
      diff && Buffer.byteLength(diff) <= 16384 && !/^Binary files /m.test(diff),
    );
    return {
      binding,
      detail:
        base +
        "Commit named working files as Dovetail <local@localhost>\n" +
        diff,
      apply() {
        run(
          "-c",
          "user.name=Dovetail",
          "-c",
          "user.email=local@localhost",
          "commit",
          "--only",
          "--no-gpg-sign",
          "--cleanup=verbatim",
          "-m",
          message,
          "--",
          ...paths,
        );
        return "Committed " + oid(run("rev-parse", "HEAD").trim());
      },
    };
  }
  const dest = "refs/heads/" + String(args.branch);
  run("check-ref-format", dest);
  if (name === "git_branch") {
    requireSafe(
      !existsSync(join(root, ".git", dest)) && !run("for-each-ref", dest),
    );
    return {
      binding,
      detail: base + "Create " + dest + " without checkout",
      apply() {
        run("update-ref", "--no-deref", dest, head, "0".repeat(40));
        return "Created " + dest + " at " + head;
      },
    };
  }
  const path = policy.pushTo!;
  const target = targetFor(config, path);
  const { objects, preview, shallow } = snapshot(config, source, head);
  binding.push(...target.binding);
  return {
    binding,
    detail:
      base +
      "Publish this one commit and complete tree to " +
      path +
      " " +
      dest +
      "\n" +
      preview,
    apply(guard: () => void) {
      for (const [id, { type, data }] of objects) {
        guard();
        requireSafe(
          decode(
            target.bytes(["hash-object", "-w", "-t", type, "--stdin"], data),
          ).trim() === id,
        );
      }
      guard();
      if (shallow)
        writeFileSync(join(path, "shallow"), head + "\n", {
          flag: "wx",
          mode: 0o600,
        });
      target.run("update-ref", "--no-deref", dest, head, "0".repeat(40));
      return "Published one local snapshot " + head + " to " + dest;
    },
  };
}
