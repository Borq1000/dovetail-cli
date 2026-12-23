import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, isAbsolute, relative, sep } from "node:path";
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createPrivateStateDir } from "./security/acl.js";
import { processDecision } from "./security/process-rules.js";
import { Broker } from "./broker.js";
import { Config, hash } from "./config.js";
import type { Session } from "./store/index.js";
import {
  safePath,
  readChecked,
  sandboxInputs,
  authorize,
  decide,
} from "./security/index.js";

// This program runs only in the verified container. The source of all archives
// is the private, read-only /input, never a project path or the user's cache.
const install = String.raw`
"use strict";
const fs=require("node:fs");
const cp=require("node:child_process");
const crypto=require("node:crypto");
const base="/input/dt-offline/";
const cache="/tmp/cache";
for(const name of fs.readdirSync(base)){
 if(name==="install.cjs")continue;
 if(!/^[a-f0-9]{128}$/.test(name))throw Error("Invalid archive digest");
 const bytes=fs.readFileSync(base+name);
 if(crypto.createHash("sha512").update(bytes).digest("hex")!==name)throw Error("Changed package");
 const dir=cache+"/_cacache/content-v2/sha512/"+name.slice(0,2)+"/"+name.slice(2,4);
 fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(dir+"/"+name.slice(4),bytes,{flag:"wx"});
}
const env={HOME:"/tmp",PATH:process.env.PATH,CI:"1",npm_config_offline:"true",npm_config_ignore_scripts:"true"};
const setup=cp.spawnSync("npm",["ci","--offline","--ignore-scripts","--no-audit","--no-fund","--no-update-notifier","--cache",cache,"--userconfig=/dev/null"],{stdio:"inherit",env});
if(setup.status!==0)process.exit(setup.status||1);
const result=cp.spawnSync(process.execPath,["--test","--test-concurrency=1","--test-reporter=tap"],{encoding:"utf8",env,maxBuffer:1048576});
process.stdout.write(result.stdout||"");
process.stderr.write(result.stderr||"");
if(result.status!==0)process.exit(result.status||1);
if(!/^# pass [1-9]\d*\s*$/m.test(result.stdout))throw Error("No passing tests");
`;
function validate(root: string) {
  const read = (name: string) =>
    readChecked(safePath(root, name), 2 * 1024 * 1024);
  const manifest = read("package.json"),
    lock = read("package-lock.json");
  const pkg = JSON.parse(manifest.toString()),
    doc = JSON.parse(lock.toString());
  if (
    !pkg ||
    pkg.workspaces ||
    doc?.lockfileVersion !== 3 ||
    !doc.packages?.[""]
  )
    throw Error("Requires one npm package and package-lock.json v3");
  for (const record of [pkg, ...Object.values(doc.packages)]) {
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const declarations = record?.[field] ?? {};
      if (
        !declarations ||
        typeof declarations !== "object" ||
        Object.values(declarations).some(
          (spec) => typeof spec !== "string" || /[:\\/#@]/.test(spec),
        )
      )
        throw Error(
          "Unsupported dependency source. Use registry version ranges.",
        );
    }
  }
  const inputNames = ["package.json", "package-lock.json"];
  const files = [manifest, lock].map((x, i) => ({
    path: inputNames[i],
    sha: createHash("sha256").update(x).digest("hex"),
  }));
  const archives = new Set<string>();
  const entries: string[] = [];
  for (const [path, value] of Object.entries(doc.packages)) {
    if (!path) continue;
    const p = value as {
      link?: boolean;
      resolved?: string;
      integrity?: string;
      version?: string;
      os?: unknown;
      cpu?: unknown;
      libc?: unknown;
      optional?: boolean;
    };
    if (
      entries.length >= 512 ||
      path.length > 256 ||
      !/^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+$/.test(
        path,
      ) ||
      path.split("/").some((part) => part === "." || part === "..") ||
      !p ||
      p.link ||
      typeof p.version !== "string" ||
      !/^\d+\.\d+\.\d+[-+\w.]{0,80}$/.test(p.version) ||
      typeof p.resolved !== "string" ||
      !/^https:\/\/registry\.npmjs\.org\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(
        p.resolved,
      ) ||
      p.resolved !==
        "https://registry.npmjs.org/" +
          path.split("node_modules/").at(-1) +
          "/-/" +
          path.split("/").at(-1) +
          "-" +
          p.version +
          ".tgz" ||
      typeof p.integrity !== "string" ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(p.integrity)
    )
      throw Error(
        "Unsupported package. Expected public npm registry URL and SHA-512 lock.",
      );
    if (
      p.optional &&
      [
        [p.os, "linux"],
        [p.cpu, "x64"],
        [p.libc, "glibc"],
      ].some(
        ([set, expected]) =>
          Array.isArray(set) && set.length && !set.includes(expected),
      )
    )
      continue;
    const digest = Buffer.from(p.integrity.slice(7), "base64").toString("hex");
    archives.add(digest);
    entries.push(path + "@" + p.version + " #" + digest.slice(0, 12));
  }
  if (!entries.length || entries.length > 512)
    throw Error("Expected 1–512 locked packages");
  return { archives, entries, files };
}
function outside(root: string, target: string) {
  const rel = relative(root, target);
  return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
}
export async function dependencyTest(
  b: Broker,
  s: Session,
  signal: AbortSignal,
) {
  const { config: c, permission } = b,
    { root, home } = c;
  const generation = c.trustVersion;
  // The staged checkout runs under a delegated grant, including when
  // /deps was requested directly by the user. Check it before any reads.
  const command = {
    executable: "node",
    argv: ["/input/dt-offline/install.cjs"],
    timeout: 180000,
  };
  const allowed = () =>
    processDecision(c.processRules, true, "run_process", command) !== "deny";
  const custom = JSON.stringify(c.settings.custom);
  const policy = {
    mode: s.mode,
    permission,
    trusted: !!generation,
    sandbox: true,
    custom: c.settings.custom,
  };
  if (
    s.id !== b.id ||
    s.readOnly ||
    s.mode !== "build" ||
    authorize({ ...policy, effect: "process" }) === "deny"
  )
    throw Error("Requires trusted build, read and isolated process access");
  if (!allowed()) throw Error("Command denied by processRules");
  const current = () =>
    !signal.aborted &&
    allowed() &&
    !b.files.hasPending() &&
    c.trustVersion === generation &&
    s.mode === "build" &&
    !s.readOnly &&
    permission === b.permission &&
    custom === JSON.stringify(c.settings.custom);
  const guard = () => {
    signal.throwIfAborted();
    if (!current()) throw Error("Dependency access revoked");
  };
  guard();
  b.db.assertResolved();
  if (b.files.hasPending())
    throw Error("Reconcile pending patches before installing");
  if (
    decide({ ...policy, effect: "read" }) === "ask" &&
    !(await b.approve(
      "Read permitted workspace inputs and npm lock for offline dependency test?",
    ))
  )
    throw Error("Read access declined");
  guard();
  const { entries, files, archives } = validate(root);
  const inputs = await sandboxInputs(root, signal, guard);
  if (
    inputs.some(([path]) =>
      /^(?:dt-offline|npm-shrinkwrap\.json|node_modules)(?:\/|$)/i.test(path),
    )
  )
    throw Error(
      "Remove conflicting inputs or exclude node_modules in .dovetailignore",
    );
  for (const file of files)
    if (!inputs.some(([path, , sha]) => path === file.path && sha === file.sha))
      throw Error("Manifest changed during inspection");
  const cache =
    process.env.DOVETAIL_NPM_CACHE ||
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA || homedir(), "npm-cache")
      : join(homedir(), ".npm"));
  if (
    /^[\\/]{2}/.test(cache) ||
    !isAbsolute(cache) ||
    !outside(root, cache) ||
    !outside(home, cache)
  )
    throw Error("Use an absolute npm cache outside the project and state");
  const digest = hash(JSON.stringify(inputs));
  guard();
  const accepted = await b.approve(
    c.clean(
      JSON.stringify(
        {
          project: root,
          files,
          inputs: inputs.length,
          snapshot: digest,
          cache,
          packages: entries,
          action:
            "Read only these SHA-512 archives from npm cache. Docker without network: npm ci --offline --ignore-scripts, then node --test. Project tests can execute dependency code in the disposable copy. No host install.",
        },
        null,
        2,
      ),
    ),
  );
  b.db.append(b.id, "permission.decision", {
    name: "deps_test",
    effect: "process",
    request: digest,
    approved: accepted,
  });
  if (!accepted) throw Error("Dependency test declined");
  guard();
  if (hash(JSON.stringify(await sandboxInputs(root, signal, guard))) !== digest)
    throw Error("Workspace changed after approval");
  const temp = realpathSync.native(tmpdir());
  if (!outside(root, temp) || !outside(home, temp))
    throw Error("Temporary directory must be outside the workspace and state");
  const stage = join(temp, "dt-deps-test-" + randomUUID());
  createPrivateStateDir(stage);
  const initial = lstatSync(stage, { bigint: true });
  try {
    const project = join(stage, "project"),
      state = join(stage, "state");
    mkdirSync(project, { mode: 0o700 });
    mkdirSync(state, { mode: 0o700 });
    let remaining = 96 * 1024 * 1024;
    for (const [path, mode, sha] of inputs) {
      signal.throwIfAborted();
      const target = join(project, path);
      if (path.endsWith("/")) mkdirSync(target, { mode: 0o700 });
      else {
        const bytes = readChecked(safePath(root, path), remaining);
        if (createHash("sha256").update(bytes).digest("hex") !== sha)
          throw Error("Workspace changed during copy");
        remaining -= bytes.length;
        writeFileSync(target, bytes, { flag: "wx", mode: mode & 0o700 });
      }
    }
    guard();
    const packages = join(project, "dt-offline");
    mkdirSync(packages, { mode: 0o700 });
    writeFileSync(join(packages, "install.cjs"), install, {
      flag: "wx",
      mode: 0o600,
    });
    remaining = Math.min(remaining, 24 * 1024 * 1024);
    for (const sha of archives) {
      guard();
      const path = safePath(
        cache,
        join(
          "_cacache",
          "content-v2",
          "sha512",
          sha.slice(0, 2),
          sha.slice(2, 4),
          sha.slice(4),
        ),
      );
      const bytes = readChecked(path, remaining);
      if (createHash("sha512").update(bytes).digest("hex") !== sha)
        throw Error("Locked package integrity mismatch");
      remaining -= bytes.length;
      writeFileSync(join(packages, sha), bytes, { flag: "wx", mode: 0o600 });
    }
    guard();
    const child = new Config(state, project, c.credentialHome);
    child.inheritConfiguration(c);
    if (!child.delegated) c.bindChild(child);
    const scoped = new Broker(
      child,
      b.db,
      b.id,
      (msg, _s, _r, _e, deny) => b.approve(msg, undefined, undefined, undefined, deny),
      permission,
    );
    const result = await scoped.execute(
      {
        id: randomUUID(),
        name: "run_process",
        arguments: command,
      },
      "build",
      signal,
      undefined,
      true,
      current,
    );
    guard();
    if (
      hash(JSON.stringify(await sandboxInputs(root, signal, guard))) !== digest
    )
      throw Error(
        "Workspace changed during dependency test. Discarding result.",
      );
    return { ok: result.ok, content: result.content, snapshot: digest };
  } finally {
    const final = lstatSync(stage, { bigint: true });
    if (
      final.isDirectory() &&
      initial.dev === final.dev &&
      initial.ino === final.ino &&
      realpathSync.native(stage) === stage
    )
      rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
