import { randomUUID } from "node:crypto";
import type { Broker } from "../broker.js";
import type { Session } from "./index.js";
import { memoryRecipient, validateNote } from "./memory.js";
import { hash } from "../config.js";
import { revision } from "../evidence.js";

function split(text: string) {
  const [, word = "", tail = ""] =
    text.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/) ?? [];
  return [word, tail];
}
function entry(scope: string, value: string) {
  const [, days, rest] = value.match(/^--days=(\d+)\s+([\s\S]+)$/) ?? [];
  const expiresAt = days ? Date.now() + Number(days) * 86400000 : undefined;
  const [text, reason, alternative, extra] =
    scope === "decision" ? (rest ?? value).split(/\s+\|\s+/) : [rest ?? value];
  if (extra !== undefined)
    throw Error(
      "Expected one alternative per decision. Use choice | reason | alternative",
    );
  const rejected = alternative?.match(/^(?:rejected|отклонено):\s+([\s\S]+)$/i);
  if (rejected)
    return {
      text,
      reason,
      alternative: rejected[1],
      alternativeStatus: "rejected" as const,
      expiresAt,
    };
  return { text, reason, alternative, expiresAt };
}
const memoryUsage = [
  "/memory add TEXT | save SCOPE [--days=N] TEXT",
  "global · project · session · knowledge · agent:ID · team:ID · task:ID",
  "/memory save decision CHOICE | REASON | ALTERNATIVE",
  "Prefix the alternative with rejected: to record a rejection",
  "/memory edit ID TEXT | pin ID [PROFILE] | unpin ID | withdraw ID | forget ID",
].join("\n");
export async function knowledgeCommand(
  name: string,
  arg: string,
  s: Session,
  broker: Broker,
  signal: AbortSignal,
) {
  const { id } = s,
    { config: c, db } = broker,
    k = db.knowledge;
  const [op, rest] = split(arg),
    [ref, tail] = split(rest);
  const generation = c.trustVersion;
  const policy = broker.permission;
  function check() {
    signal.throwIfAborted();
    if (
      !c.trusted ||
      generation !== c.trustVersion ||
      policy !== broker.permission ||
      (broker.permission === "custom" && c.settings.custom?.read !== "allow")
    )
      throw Error("Project access requires trust and read permission");
  }
  async function confirm(details: unknown) {
    if (!(await broker.approve(c.clean(JSON.stringify(details, null, 2)))))
      throw Error("Not approved");
    check();
  }
  check();
  if (name === "autostatus") {
    if (!["", "on", "off"].includes(op) || rest)
      throw Error("/autostatus on|off");
    if (op) k.toggle(id, op === "on");
    return {
      autostatus: k.enabled,
      storage: "local SQLite",
      files: "only explicit /project export",
    };
  }
  if (name === "project") {
    const status = () => {
      const view = k.status(() => {
        check();
        db.assertGoalReady(id);
        return revision(db.root);
      });
      check();
      return view;
    };
    if ((!op || op === "status") && !rest) return status();
    if (op === "issue") {
      if (!k.enabled) throw Error("Use /autostatus on first");
      if (ref !== "add" && ref !== "close")
        throw Error("/project issue add TEXT | close ID RESOLUTION");
      const [issueId, text] =
        ref === "add" ? [randomUUID(), tail] : split(tail);
      validateNote("issue", text);
      db.append(id, "project.issue", {
        id: issueId,
        text,
        state: ref === "add" ? "open" : "closed",
      });
      return status();
    }
    if (op === "set") {
      if (!k.enabled) throw Error("Use /autostatus on first");
      validateNote(ref, tail);
      db.append(id, "project.note", { field: ref, text: tail });
      return status();
    }
    if (op !== "export" || !rest)
      throw Error(
        "/project status | set FIELD TEXT | issue add TEXT | issue close ID RESOLUTION | export STATUS.md, PROJECT.md, ROADMAP.md, DECISIONS.md or MEMORY.md",
      );
    if (
      s.mode !== "build" ||
      broker.permission === "read-only" ||
      (broker.permission === "custom" && c.settings.custom?.write === "deny")
    )
      throw Error("Export requires /build and write permission");
    const path = rest;
    const content = k.document(path);
    const previous = db
      .events(id)
      .findLast(
        (e) => e.type === "project.export" && e.data.path === path,
      )?.data;
    let action = "create_file",
      args: Record<string, string> = { path, content };
    if (previous) {
      // A previous export grants no permission to overwrite manual edits.
      const file = JSON.parse(broker.files.read("read_file", { path }));
      if (file.truncated || file.hash !== previous.hash)
        throw Error(
          "Previous export changed or too large. Preserve the existing file.",
        );
      if (file.content === content) return { path, unchanged: true };
      action = "replace_text";
      args = { path, old: file.content, new: content, hash: file.hash };
    }
    const patch = broker.files.prepare(action, args);
    if (c.clean(patch.diff) !== patch.diff)
      throw Error("Export would contain a protected value");
    await confirm({ path, diff: patch.diff });
    if (k.document(path) !== content)
      throw Error("Status changed during approval. Review again.");
    // A user invoked export is bound to the exact full diff reviewed above.
    // It must not mint a model read receipt for this file.
    await broker.effect(
      { name: "project.export", paths: [path], patch: hash(patch.diff) },
      async () => {
        check();
        if (c.clean(patch.diff) !== patch.diff || k.document(path) !== content)
          throw Error("Export preview stale");
        return patch.apply();
      },
    );
    db.append(id, "project.export", { path, hash: hash(content) });
    return { path, bytes: Buffer.byteLength(content) };
  }
  const recipient = memoryRecipient(
    s.profile,
    c.profile(s.profile),
    generation,
  );
  if (op === "add" || op === "save") {
    const scope = op === "add" ? "project" : ref;
    const { text, ...details } = entry(scope, op === "add" ? rest : tail);
    if (!text.trim()) throw Error(memoryUsage);
    await confirm({
      scope,
      text,
      ...details,
      action: "Save locally. Use /memory pin ID to include in model context.",
    });
    return k.add(id, scope, text, details);
  }
  if (op === "forget" && rest && db.memory().includes(rest)) {
    await confirm({ removeLegacy: rest });
    db.forgetMemory(rest);
  } else if (op && !["list", "help"].includes(op)) {
    if (!ref || !["forget", "edit", "withdraw", "pin", "unpin"].includes(op))
      throw Error(memoryUsage);
    const fact = k.find(id, ref);
    if (op === "edit") {
      const { text, ...details } = entry(fact.scope, tail);
      await confirm({
        change: fact,
        text,
        ...details,
        action: "Editing invalidates all pins",
      });
      return k.edit(id, fact, text, details);
    }
    if (op === "pin") {
      const profile = tail || s.profile,
        p = c.profile(profile),
        target = memoryRecipient(profile, p, generation);
      if (p?.apiKeyEnv && !process.env[p.apiKeyEnv])
        throw Error("Missing recipient credential");
      if (c.clean(JSON.stringify(fact)) !== JSON.stringify(fact))
        throw Error("Protected memory cannot be pinned");
      await confirm({
        pin: fact,
        profile,
        model: p?.model,
        endpoint: p?.baseURL,
        credentialVariable: p?.apiKeyEnv,
        session: id,
      });
      if (
        target !== memoryRecipient(profile, c.profile(profile), c.trustVersion)
      )
        throw Error("Memory recipient changed during approval");
      k.pin(id, fact, target);
    } else {
      if (tail) throw Error(memoryUsage);
      await confirm({ action: op, fact });
      if (op === "forget") k.remove(id, fact);
      if (op === "withdraw") k.withdraw(id, fact);
      if (op === "unpin") k.unpin(id, fact);
    }
  }
  if (op === "help") return memoryUsage;
  return {
    facts: k.list(id),
    legacy: db.memory(),
    pinnedHere: k.pins(id, recipient).map((f) => f.id),
    usage: memoryUsage,
  };
}
