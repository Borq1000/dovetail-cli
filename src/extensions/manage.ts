import { randomUUID } from "node:crypto";
import { join, dirname, relative } from "node:path";
import {
  lstatSync,
  mkdirSync,
  renameSync,
  realpathSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { safePath, readChecked } from "../security/path.js";
import { authorize } from "../security/index.js";
import {
  processDecision,
  processToolAllowed,
} from "../security/process-rules.js";
import { type Kind, entries, metadata } from "./index.js";
import type { Broker } from "../broker.js";
import type { Session } from "../store/index.js";
import { commands } from "../tui/registry.js";
import { fireHook } from "./hooks.js";
import { hash } from "../config.js";

function trust(b: Broker) {
  if (
    !b.config.trusted ||
    (b.permission === "custom" && b.config.settings.custom?.read !== "allow")
  )
    throw Error("Read access required");
}
export async function author(
  b: Broker,
  s: Session,
  kind: Kind,
  op: string,
  id: string,
  editor: (seed: string) => Promise<string>,
  signal: AbortSignal,
) {
  trust(b);
  const version = () =>
    (b.config as { trustVersion?: string }).trustVersion ?? b.config.trusted;
  const lease = version();
  const permission = b.permission;
  const { root, home } = b.config;
  const match = /^(user|project):([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(id);
  if (
    !match ||
    match[2].length > 64 ||
    /^(nul|con|aux|prn|com\d|lpt\d)$/i.test(match[2]) ||
    commands.some((c) => kind === "commands" && c.name === match[2])
  )
    throw Error(
      "Expected user:NAME or project:NAME, lowercase words joined by hyphens",
    );
  const [, scope, name] = match;
  const existing = entries(home, root, kind).filter(
    (e) => e.source === scope && e.name === name,
  );
  const create = op === "create";
  if (existing.length !== (create ? 0 : 1))
    throw Error("Extension already exists, is absent or ambiguous");
  const project = scope === "project";
  const checkUserPolicy = () => {
    if (
      !project &&
      authorize({
        mode: s.mode,
        permission: b.permission,
        trusted: b.config.trusted,
        custom: b.config.settings.custom,
        effect: "protected",
        sandbox: false,
      }) === "deny"
    )
      throw Error("Protected user extension edit denied");
  };
  if (
    s.mode !== "build" ||
    b.permission === "read-only" ||
    (b.permission === "custom" && b.config.settings.custom?.write !== "allow")
  )
    throw Error("Editing requires write permission and /build");
  checkUserPolicy();
  const file =
    existing[0]?.file ??
    join(
      project ? join(root, ".agents") : home,
      kind,
      name,
      kind === "skills" ? "SKILL.md" : "COMMAND.md",
    );
  const before = create ? "" : readChecked(file, 65536).toString();
  if (b.config.clean(before) !== before) throw Error("Protected extension");
  const content = await editor(
    create
      ? (kind === "skills"
          ? "---\nname: " + name + "\ndescription: \n---\n"
          : "") + "{{args}}\n"
      : before,
  );
  if (!content.trim() || content === before) return "No changes";
  if (Buffer.byteLength(content) > 65536 || b.config.clean(content) !== content)
    throw Error("Unsafe or excessive content");
  metadata({ name }, content);
  signal.throwIfAborted();
  trust(b);
  const verify = () => {
    signal.throwIfAborted();
    trust(b);
    if (
      version() !== lease ||
      b.permission !== permission ||
      s.mode !== "build" ||
      (permission === "custom" && b.config.settings.custom?.write !== "allow")
    )
      throw Error("Extension permission changed");
    if (project) safePath(root, file, true);
    else checkUserPolicy();
    if (
      create
        ? lstatSync(file, { throwIfNoEntry: false })
        : readChecked(file, 65536).toString() !== before
    )
      throw Error("Extension changed");
  };
  verify();
  if (project) {
    const path = relative(root, file);
    const action = create ? "create_file" : "replace_text";
    if (!create) b.files.read("read_file", { path });
    const args: Record<string, string> = create
      ? { path, content }
      : { path, hash: hash(before), old: before, new: content };
    const patch = b.files.prepare(action, args);
    const review = () => {
      verify();
      if (
        patch.protected &&
        permission === "custom" &&
        !["ask", "allow"].includes(b.config.settings.custom?.protected ?? "")
      )
        throw Error("Protected edit denied");
      if (b.config.clean(patch.diff) !== patch.diff)
        throw Error("Protected extension");
    };
    review();
    if (!(await b.approve(patch.diff))) throw Error("Extension declined");
    review();
    const callId = randomUUID();
    if (create) {
      const result = await b.execute(
        { id: callId, name: action, arguments: args },
        "build",
        signal,
      );
      if (!result.ok) throw Error(result.content);
    } else {
      // The human approved this exact diff. A model edit would require a
      // separate model-visible read receipt. Never issue one for this read.
      const info = {
        tool: action,
        callId,
        operationId: randomUUID(),
        agent: b.auditAgent,
      };
      fireHook(b.db, b.id, "PreToolUse", info);
      let status = "error";
      let outputBytes = 0;
      const start = performance.now();
      try {
        const output = await b.effect(
          {
            name: "extension.edit",
            paths: patch.paths,
            patch: hash(patch.diff),
          },
          async () => {
            review();
            return patch.apply();
          },
          false,
          info.operationId,
        );
        outputBytes = Buffer.byteLength(output);
        status = "ok";
      } finally {
        fireHook(b.db, b.id, "PostToolUse", {
          ...info,
          version: 1,
          status: status === "error" && signal.aborted ? "cancelled" : status,
          aborted: signal.aborted,
          summary:
            status === "ok"
              ? { outputBytes, changedPaths: patch.paths.length }
              : undefined,
          durationMs: Math.round(performance.now() - start),
        });
      }
    }
  } else {
    if (
      !(await b.approve(
        JSON.stringify({ file, before, after: content }, null, 2),
      ))
    )
      throw Error("Extension declined");
    verify();
    // User configuration belongs to the operator. Project tool hooks must
    // neither observe this edit nor enqueue work in response to it.
    await b.effect(
      { name: create ? "extension.user.create" : "extension.user.edit", kind },
      async () => {
        try {
          verify();
          let dir = home;
          if (realpathSync.native(dir) !== dir)
            throw Error("Unsafe user extension directory");
          for (const part of relative(home, dirname(file)).split(/[\\/]/)) {
            dir = join(dir, part);
            if (!lstatSync(dir, { throwIfNoEntry: false }))
              mkdirSync(dir, { mode: 0o700 });
            if (
              !lstatSync(dir).isDirectory() ||
              realpathSync.native(dir) !== dir
            )
              throw Error("Unsafe user extension directory");
          }
          verify();
          const options = { mode: 0o600, flag: "wx", flush: true };
          if (create) writeFileSync(file, content, options);
          else {
            const tmp = file + randomUUID();
            writeFileSync(tmp, content, options);
            try {
              verify();
              renameSync(tmp, file);
            } finally {
              rmSync(tmp, { force: true });
            }
          }
          return { ok: true };
        } catch (error) {
          // Filesystem errors can contain private paths. Don't persist them.
          if ((error as NodeJS.ErrnoException).path)
            throw Error("Cannot write user extension");
          throw error;
        }
      },
    );
  }
  return { id, digest: hash(content) };
}
export async function skillScript(
  b: Broker,
  s: Session,
  args: string,
  signal: AbortSignal,
) {
  trust(b);
  const { config, permission } = b;
  const generation = config.trustVersion;
  if (
    s.mode !== "build" ||
    authorize({
      mode: s.mode,
      permission,
      trusted: !!generation,
      effect: "process",
      sandbox: true,
      custom: config.settings.custom,
    }) === "deny"
  )
    throw Error("Script requires /build and process access");
  if (!processToolAllowed(config.processRules, config.delegated, "run_process"))
    throw Error("Script denied by processRules");
  const m = /^(user|project):([\w-]+)\s+([\w-]+\.(js|py))$/.exec(args);
  if (!m) throw Error("/skills run user:NAME script.py");
  const { home, root } = b.config;
  const entry = entries(home, root, "skills").find(
    (e) => e.source === m[1] && e.name === m[2],
  );
  if (!entry) throw Error("Unknown skill");
  const file = join(dirname(entry.file), "scripts", m[3]);
  function load() {
    if (entry!.source === "project") safePath(root, file);
    return readChecked(file, 16384).toString();
  }
  const code = load();
  if (b.config.clean(code) !== code) throw Error("Protected script");
  const spec =
    m[4] === "js"
      ? { executable: "node", argv: ["-e", code] }
      : { executable: "python", argv: ["-c", code] };
  const allowed = () =>
    processDecision(
      config.processRules,
      config.delegated,
      "run_process",
      spec,
    ) !== "deny";
  if (!allowed()) throw Error("Script denied by processRules");
  if (
    !(await b.approve(
      JSON.stringify(
        { file, digest: hash(code), isolated: true, ...spec },
        null,
        2,
      ),
    ))
  )
    throw Error("Script denied");
  trust(b);
  signal.throwIfAborted();
  if (
    b.config !== config ||
    generation !== config.trustVersion ||
    b.permission !== permission ||
    !allowed()
  )
    throw Error("Script permission changed");
  // User scripts are outside the project revision that the process broker
  // checks. Keep this binding active through its separate process consent.
  const current = () => {
    try {
      return b.config === config && load() === code;
    } catch {
      return false;
    }
  };
  if (!current()) throw Error("Script changed");
  return b.execute(
    { name: "run_process", id: randomUUID(), arguments: spec },
    s.mode,
    signal,
    undefined,
    true,
    current,
  );
}
