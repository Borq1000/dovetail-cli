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
import type { Approval, Broker } from "./broker.js";
import { denialKey } from "./security/denials.js";
import { PermissionAttempt } from "./security/permission-audit.js";
import { Config, hash } from "./config.js";
import type { Session } from "./store/index.js";
import type { Tool } from "./core/index.js";
import {
  safePath,
  readChecked,
  sandboxInputs,
  authorize,
  decide,
} from "./security/index.js";

export const dependencyTool: Tool = {
  name: "deps_test",
  description:
    "Request one-time approval for npm ci from the locked offline cache, then node --test in a disposable Docker copy. No network or install scripts.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};
const command = {
  executable: "node",
  argv: ["/input/dt-offline/install.cjs"],
  timeout: 180000,
};
export function dependencyAllowed(c: Config) {
  // The staged process always runs under a delegated grant, even for main.
  return (
    processDecision(c.processRules, true, "run_process", command) !== "deny"
  );
}
export type DependencyReview = {
  approve: Approval;
  session: () => Session;
  verify: () => void;
};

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
 if(name==="install.cjs"||name==="locked.json")continue;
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
// A digest pins bytes, but does not establish the package name or version.
// Check the installed metadata against the reviewed entries before any test.
const locked=JSON.parse(fs.readFileSync(base+"locked.json","utf8"));
for(const [path,name,version] of locked){
 const file=process.cwd()+"/"+path+"/package.json";
 if(fs.realpathSync(file)!==file)throw Error("Linked installed package: "+path);
 const actual=JSON.parse(fs.readFileSync(file,"utf8"));
 if(actual.name!==name||actual.version!==version)throw Error("Installed package mismatch: "+path+" expected "+name+"@"+version);
}
console.log("Verified locked packages: "+locked.length);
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
  const locked: [string, string, string][] = [];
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
    locked.push([path, path.split("node_modules/").at(-1)!, p.version]);
    entries.push(path + "@" + p.version + " #" + digest.slice(0, 12));
  }
  if (!entries.length || entries.length > 512)
    throw Error("Expected 1–512 locked packages");
  return { archives, entries, files, locked };
}
function outside(root: string, target: string) {
  const rel = relative(root, target);
  return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
}
type Route = {
  audit: PermissionAttempt;
  review: DependencyReview;
  guard: () => void;
  waiting: () => void;
};
export async function dependencyTest(
  b: Broker,
  s: Session,
  signal: AbortSignal,
  route?: Route,
) {
  const start = performance.now();
  const audit =
    route?.audit ??
    new PermissionAttempt(
      b.db,
      b.id,
      {
        name: dependencyTool.name,
        mode: s.mode,
        permission: b.permission,
        effect: "process",
      },
      b.relayPermission,
    );
  let outcome = "error";
  try {
    const result = await runDependencyTest(b, s, signal, audit, route);
    outcome = result.ok ? "ok" : result.denied ? "denied" : "failed";
    return result;
  } finally {
    if (!route) audit.finish(outcome, signal, Math.round(performance.now() - start));
  }
}

async function runDependencyTest(
  b: Broker,
  s: Session,
  signal: AbortSignal,
  audit: PermissionAttempt,
  route?: Route,
) {
  const { config: c, permission } = b,
    { root } = c;
  const generation = c.trustVersion;
  const image = process.env.DOVETAIL_SANDBOX_IMAGE;
  const runtime = process.env.DOVETAIL_SANDBOX_RUNTIME;
  const cacheSetting = process.env.DOVETAIL_NPM_CACHE;
  const approve = route?.review.approve ?? b.approve;
  const action = denialKey(
    { id: "", name: dependencyTool.name, arguments: {} },
    root,
    "other",
  );
  const launcher = denialKey(
    { id: "", name: "run_process", arguments: command },
    root,
    "process",
  );
  const blocked = () => c.denials.find(action) || c.denials.find(launcher);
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
    (c.delegated && !route) ||
    s.readOnly ||
    s.mode !== "build" ||
    authorize({ ...policy, effect: "process" }) === "deny"
  )
    throw Error("Requires trusted build, read and isolated process access");
  if (!dependencyAllowed(c)) throw Error("Command denied by processRules");
  const current = () => {
    try {
      route?.guard();
    } catch (error) {
      audit.revoked ||= !signal.aborted;
      throw error;
    }
    return (
      !signal.aborted &&
      b.config === c &&
      image === process.env.DOVETAIL_SANDBOX_IMAGE &&
      runtime === process.env.DOVETAIL_SANDBOX_RUNTIME &&
      cacheSetting === process.env.DOVETAIL_NPM_CACHE &&
      dependencyAllowed(c) &&
      !blocked() &&
      !b.files.hasPending() &&
      c.trustVersion === generation &&
      s.mode === "build" &&
      !s.readOnly &&
      permission === b.permission &&
      custom === JSON.stringify(c.settings.custom)
    );
  };
  const guard = () => {
    signal.throwIfAborted();
    if (!current()) {
      audit.revoked = true;
      throw Error("Dependency access revoked or blocked by project rule");
    }
  };
  if (b.files.hasPending())
    throw Error("Reconcile pending patches before installing");
  guard();
  b.db.assertResolved();
  const review = async (effect: "read" | "process", message: string) => {
    route?.waiting();
    const request = hash(message);
    let accepted: boolean;
    try {
      accepted = await approve(message, undefined, undefined, undefined, () => {
        guard();
        return c.denials.save(dependencyTool.name, action);
      });
      if (accepted) guard();
    } catch (error) {
      audit.revoked ||= c.trustVersion !== generation;
      audit.decision({
        source: "prompt",
        scope: "once",
        effect,
        request,
        approved: false,
        decision: audit.revoked
          ? "revoked"
          : signal.aborted
            ? "cancelled"
            : "incomplete",
      });
      throw error;
    }
    audit.decision({
      source: "prompt",
      scope: "once",
      effect,
      request,
      approved: accepted,
      decision: accepted ? "approved" : "refused",
    });
    return accepted;
  };
  if (
    decide({ ...policy, effect: "read" }) === "ask" &&
    !(await review(
      "read",
      "Read permitted workspace inputs and npm lock for offline dependency test?",
    ))
  )
    throw Error("Read access declined");
  guard();
  const { entries, files, archives, locked } = validate(root);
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
    cacheSetting ||
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA || homedir(), "npm-cache")
      : join(homedir(), ".npm"));
  if (
    /^[\\/]{2}/.test(cache) ||
    !isAbsolute(cache) ||
    c.gitBoundaries.some((path) => !outside(path, cache))
  )
    throw Error("Use an absolute npm cache outside the project and state");
  if (
    runtime &&
    c.gitBoundaries.some(
      (path) => !outside(path, runtime) || !outside(runtime, path),
    )
  )
    throw Error("Use a toolchain outside the project and state");
  const digest = hash(JSON.stringify(inputs));
  guard();
  const accepted = await review(
    "process",
    c.clean(
      JSON.stringify(
        {
          project: root,
          agent: b.auditAgent,
          image,
          runtime,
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
  if (!accepted) {
    if (route)
      return {
        ok: false,
        denied: true,
        content: "Dependency test declined",
        snapshot: digest,
      };
    throw Error("Dependency test declined");
  }
  guard();
  if (hash(JSON.stringify(await sandboxInputs(root, signal, guard))) !== digest)
    throw Error("Workspace changed after approval");
  const temp = realpathSync.native(tmpdir());
  if (c.gitBoundaries.some((path) => !outside(path, temp)))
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
    writeFileSync(join(packages, "locked.json"), JSON.stringify(locked), {
      flag: "wx",
      mode: 0o600,
    });
    remaining = Math.min(remaining, 24 * 1024 * 1024);
    for (const sha of archives) {
      guard();
      let bytes: Buffer;
      try {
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
        bytes = readChecked(path, remaining);
      } catch {
        throw Error(
          "Missing, oversized or unsafe locked archive #" + sha.slice(0, 12),
        );
      }
      if (createHash("sha512").update(bytes).digest("hex") !== sha)
        throw Error("Locked package integrity mismatch");
      remaining -= bytes.length;
      writeFileSync(join(packages, sha), bytes, { flag: "wx", mode: 0o600 });
    }
    guard();
    const child = new Config(state, project, c.credentialHome);
    child.inheritConfiguration(c);
    if (!child.delegated) c.bindChild(child);
    const { Broker } = await import("./broker.js");
    guard();
    const scoped = new Broker(
      child,
      b.db,
      b.id,
      async (msg, _s, _r, _e, deny) => {
        guard();
        if (!(await approve(msg, undefined, undefined, undefined, deny)))
          return false;
        guard();
        if (
          hash(JSON.stringify(await sandboxInputs(root, signal, guard))) !==
          digest
        )
          throw Error("Workspace changed during process approval");
        return true;
      },
      permission,
    );
    scoped.auditAgent = b.auditAgent;
    scoped.relayPermission = b.relayPermission;
    scoped.onProjectDenial = b.onProjectDenial;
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
      () => {
        // A scope check can throw when new mail or a roster edit supersedes
        // the request. Let the inner broker finish a known process result
        // as denied. The outer guard then reports the specific revocation.
        try {
          return current();
        } catch {
          audit.revoked = true;
          return false;
        }
      },
    );
    guard();
    if (
      hash(JSON.stringify(await sandboxInputs(root, signal, guard))) !== digest
    )
      throw Error(
        "Workspace changed during dependency test. Discarding result.",
      );
    return {
      ok: result.ok,
      denied: result.denied,
      content: result.content,
      snapshot: digest,
    };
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
