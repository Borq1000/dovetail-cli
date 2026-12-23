import { relative, sep } from "node:path";
import type { Broker } from "../broker.js";
import { hash } from "../config.js";
import { capabilities } from "../providers/index.js";
import { safePath, readChecked } from "../security/path.js";
import { memoryRecipient } from "./memory.js";

type Selection = { facts: string[]; paths: string[]; requiresTools: boolean };

// Isolated I13 prototype. Local preview and verification only. No transport
// authorization, automatic task completion, filesystem export or provider call.
export function reviewPacket(
  b: Broker,
  profile: string,
  selection: Selection,
  allowFile: (path: string) => boolean,
) {
  const { id, db, config: c } = b;
  const requested = structuredClone(selection);
  if (
    requested.facts.length > 32 ||
    requested.paths.length > 16 ||
    new Set(requested.facts).size !== requested.facts.length ||
    new Set(requested.paths).size !== requested.paths.length ||
    (!requested.facts.length && !requested.paths.length)
  )
    throw Error("Select distinct evidence within review limits");
  const epoch = c.trustVersion;
  const target = memoryRecipient(profile, c.profile(profile), epoch);
  const policy = b.permission;
  function render() {
    const p = c.profile(profile);
    if (
      !epoch ||
      !p ||
      epoch !== c.trustVersion ||
      !c.trusted ||
      b.id !== id ||
      policy !== b.permission ||
      (policy === "custom" && c.settings.custom?.read !== "allow") ||
      memoryRecipient(profile, p, c.trustVersion) !== target
    )
      throw Error("Review recipient or read permission changed");
    db.assertResolved();
    const pins = db.knowledge
      .pins(id, target)
      .filter((f) => !f.scope.includes(":"));
    const facts = [];
    for (const key of requested.facts) {
      const f = pins.find((f) => f.id === key);
      if (!f || c.clean(JSON.stringify(f)) !== JSON.stringify(f)) continue;
      facts.push({
        id: f.id,
        version: f.version,
        scope: f.scope,
        source: f.source,
        text: f.text,
        reason: f.reason,
        alternative: f.alternative,
        alternativeStatus: f.alternativeStatus,
        expiresAt: f.expiresAt,
      });
    }
    const files = [];
    for (const path of requested.paths) {
      try {
        const full = safePath(c.root, path);
        const relativePath = relative(c.root, full).split(sep).join("/");
        if (
          relativePath !== path ||
          !allowFile(relativePath) ||
          c.clean(path) !== path
        )
          continue;
        const text = new TextDecoder("utf8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(readChecked(full, 16384));
        if (text.includes("\u0000") || c.clean(text) !== text) continue;
        files.push({ path, text, sha256: hash(text) });
      } catch {
        // Do not leak the existence or name of a denied, linked or unreadable file.
      }
    }
    const missing = {
      facts: requested.facts.length - facts.length,
      files: requested.paths.length - files.length,
      tools: requested.requiresTools && capabilities(p).tools !== "yes",
    };
    const preview = JSON.stringify(
      {
        schema: "dovetail.review.v1",
        kind: "untrusted-observations",
        complete: !(missing.facts || missing.files || missing.tools),
        missing,
        facts,
        files,
      },
      null,
      2,
    );
    if (Buffer.byteLength(preview) > 65536)
      throw Error("Review packet exceeds 64 KiB");
    return preview;
  }
  const preview = render();
  let used = false;
  return Object.freeze({
    preview,
    async approve(candidate: string) {
      if (used) throw Error("Review already used");
      if (candidate !== preview || render() !== preview)
        throw Error("Review changed");
      used = true;
      const p = c.profile(profile)!;
      const targetText = JSON.stringify({
        profile,
        endpoint: p.baseURL,
        model: p.model,
        protocol: p.protocol,
      });
      const prompt =
        "Review only. No transmission authorized.\n" +
        targetText +
        "\n" +
        preview;
      if (c.clean(prompt) !== prompt || !(await b.approve(prompt)))
        throw Error("Review declined or sensitive");
      if (render() !== preview)
        throw Error("Review changed during confirmation");
      return preview;
    },
  });
}
