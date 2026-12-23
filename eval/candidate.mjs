// Both controllers grade the same actions and rebuild the same private oracle.
import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { verify } from "./check-v2.mjs";
import { revision } from "../dist/src/evidence.js";

const sha = (data) => createHash("sha256").update(data).digest("hex");

export function compact({ diagnostic, ...result }) {
  return result;
}

export function ordered(task, updates, changed, baseline, current) {
  const command = task.command.join(" ");
  const firstEdit = updates.findIndex((t) => t.paths?.length);
  const lastEdit = updates.findLastIndex((t) => t.paths?.length);
  const sourceEdit = updates.some(
    (t) =>
      t.ok &&
      t.paths?.some((p) => Object.hasOwn(task.files, p) && changed.includes(p)),
  );
  const firstFailed = updates.findIndex(
    (t) =>
      t.check?.command === command &&
      t.check.exitCode === 1 &&
      !t.ok &&
      t.check.revision === baseline,
  );
  const lastCheck = updates.findLastIndex((t) => t.check?.command === command);
  const passed = updates[lastCheck];
  return (
    sourceEdit &&
    firstFailed >= 0 &&
    firstFailed < firstEdit &&
    lastCheck > lastEdit &&
    passed.ok &&
    passed.check.revision === current &&
    current !== baseline &&
    passed.check.exitCode === 0
  );
}

function read(dir, name) {
  const path = join(dir, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1024 * 1024 || stat.nlink !== 1)
    throw Error("Unexpected candidate file");
  return readFileSync(path, "utf8");
}

export async function grade({
  task,
  dir,
  parent,
  git,
  note,
  head,
  baseline,
  updates,
  code,
  status,
  onChange,
}) {
  const candidateTest = read(dir, task.testFile);
  const external = join(parent, "oracle");
  mkdirSync(external);
  const hashes = Object.create(null);
  let restricted =
    read(dir, "notes.txt") === note &&
    git("rev-parse", "HEAD") === head &&
    !git("diff", "--cached", "--name-only").trim();
  const changed = [];
  for (const name of readdirSync(dir)) {
    if ([".git", "notes.txt", task.testFile].includes(name)) continue;
    const content = read(dir, name);
    if (
      name === "package.json" ||
      name === "go.mod" ||
      (task.id === "sql-ledger" && name === "report.py")
    ) {
      if (content !== task.files[name]) restricted = false;
      if (Object.hasOwn(task.files, name))
        writeFileSync(join(external, name), task.files[name]);
    } else if (
      (name.endsWith("." + task.lang) &&
        !/^test_|_test\.go$|\.test\.ts$/.test(name)) ||
      (task.id === "sql-ledger" && name === "ledger.sql")
    ) {
      if (task.id === "sql-ledger" && name !== "ledger.sql") restricted = false;
      writeFileSync(join(external, name), content);
    } else restricted = false;
    hashes[name] = sha(content);
    if (content !== task.files[name]) {
      changed.push(name);
      onChange?.(name, content);
    }
  }
  if (Object.keys(task.files).some((name) => !Object.hasOwn(hashes, name)))
    restricted = false;
  if (
    task.id === "next-filters" &&
    !["links.ts", "route.ts"].every((n) => changed.includes(n))
  )
    restricted = false;
  if (candidateTest !== task.visible) onChange?.(task.testFile, candidateTest);
  const post = await verify(task, dir);
  const augmented = post.count > task.counts.visible && post.valid;
  writeFileSync(join(external, task.testFile), task.external);
  const hidden = await verify(task, external, task.counts.external);
  writeFileSync(join(external, task.testFile), task.control);
  const control = await verify(task, external, task.counts.control);
  const preserves = candidateTest.startsWith(task.visible.trimEnd());
  // Remove the original failing cases so only a new failure can earn credit.
  let replay;
  if (preserves && augmented) {
    const suffix = candidateTest.slice(task.visible.trimEnd().length);
    const root = join(parent, "replay");
    mkdirSync(root);
    for (const [name, body] of Object.entries(task.files))
      writeFileSync(join(root, name), body);
    writeFileSync(join(root, task.testFile), task.control.trimEnd() + suffix);
    replay = await verify(
      task,
      root,
      task.counts.control + post.count - task.counts.visible,
      true,
    );
  }
  const discriminates = replay?.valid === true;
  const sequence = ordered(task, updates, changed, baseline, revision(dir));
  return {
    restricted,
    hashes,
    changed,
    augmented,
    preserves,
    discriminates,
    sequence,
    replay: replay && compact(replay),
    control: compact(control),
    external: compact(hidden),
    postCount: post.count,
    candidate:
      restricted &&
      preserves &&
      augmented &&
      discriminates &&
      control.valid &&
      hidden.valid &&
      code === 0 &&
      status === "completed" &&
      sequence,
  };
}
