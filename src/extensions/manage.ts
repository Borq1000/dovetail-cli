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
  if (
    s.mode !== "build" ||
    b.permission === "read-only" ||
    (b.permission === "custom" && b.config.settings.custom?.write !== "allow")
  )
    throw Error("Editing requires write permission and /build");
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
      const info = { tool: action, callId };
      fireHook(b.db, b.id, "PreToolUse", info);
      let status = "error";
      const start = performance.now();
      try {
        await b.effect(
          {
            name: "extension.edit",
            paths: patch.paths,
            patch: hash(patch.diff),
          },
          async () => {
            review();
            return patch.apply();
          },
        );
        status = "ok";
      } finally {
        fireHook(b.db, b.id, "PostToolUse", {
          ...info,
          status,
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
    signal.throwIfAborted();
    trust(b);
    verify();
    let dir = home;
    for (const part of relative(home, dirname(file)).split(/[\\/]/)) {
      dir = join(dir, part);
      if (!lstatSync(dir, { throwIfNoEntry: false }))
        mkdirSync(dir, { mode: 0o700 });
      if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir)
        throw Error("Unsafe user extension directory");
    }
    if (create)
      writeFileSync(file, content, { mode: 0o600, flag: "wx", flush: true });
    else {
      const tmp = file + randomUUID();
      writeFileSync(tmp, content, { mode: 0o600, flag: "wx", flush: true });
      try {
        verify();
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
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
  if (s.mode !== "build" || b.permission === "read-only")
    throw Error("Script requires /build and process access");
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
  if (load() !== code) throw Error("Script changed");
  return b.execute(
    { name: "run_process", id: randomUUID(), arguments: spec },
    s.mode,
    signal,
    undefined,
    true,
  );
}
