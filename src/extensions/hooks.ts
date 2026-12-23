import { workspaceKey } from "../security/workspace.js";
import type { Store } from "../store/index.js";
import type { Broker } from "../broker.js";
import type { Goal } from "../core/index.js";
import { Config, atomic, hash } from "../config.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readChecked, safePath } from "../security/path.js";
import { GoalQueue } from "../queue.js";

export const events = [
  "SessionStart",
  "SessionEnd",
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "TaskCompleted",
  "Stop",
] as const;
type Event = (typeof events)[number];
type Rule = {
  event: Event;
  action: "deny" | "log" | "enqueue";
  tool?: string;
  contains?: string;
  message?: string;
};
type Policy = { version: 1; rules: Rule[] };
type Fields = {
  tool?: string;
  prompt?: string;
  status?: string;
  callId?: string;
  durationMs?: number;
  agent?: string;
  revision?: string;
  kind?: string;
  from?: number;
  to?: number;
  bytes?: number;
  role?: string;
  taskId?: string;
};
const before = new Set<Event>([
  "PreToolUse",
  "UserPromptSubmit",
  "PreCompact",
  "SubagentStart",
]);
const installed = new WeakMap<Store, Map<string, Policy>>();
const policyPath = (c: Config, home = c.home) =>
  join(home, "approved-hooks-" + hash(workspaceKey(home, c.root)) + ".json");
function parse(text: string): Policy {
  const data = JSON.parse(text);
  if (
    !data ||
    data.version !== 1 ||
    !Array.isArray(data.rules) ||
    data.rules.length > 64 ||
    Object.keys(data).some((k) => !["version", "rules"].includes(k))
  )
    throw Error("Invalid hook manifest");
  for (const r of data.rules) {
    if (
      !r ||
      !events.includes(r.event) ||
      !["deny", "log", "enqueue"].includes(r.action) ||
      Object.keys(r).some(
        (k) => !["event", "action", "contains", "tool", "message"].includes(k),
      ) ||
      (r.action === "deny" && !before.has(r.event)) ||
      (r.contains !== undefined &&
        (r.event !== "UserPromptSubmit" ||
          typeof r.contains !== "string" ||
          !r.contains ||
          r.contains.length > 256)) ||
      (r.tool !== undefined &&
        (!["PreToolUse", "PostToolUse"].includes(r.event) ||
          typeof r.tool !== "string" ||
          !/^[a-zA-Z0-9_.-]{1,120}$/.test(r.tool))) ||
      (r.message !== undefined &&
        (typeof r.message !== "string" ||
          !r.message.trim() ||
          r.message.length > 512)) ||
      (r.action === "enqueue" && (!r.message || before.has(r.event)))
    )
      throw Error("Invalid hook rule");
  }
  return data;
}
function install(db: Store, id: string, policy: Policy) {
  let map = installed.get(db);
  if (!map) installed.set(db, (map = new Map()));
  map.set(id, policy);
}
export function attachHooks(c: Config, db: Store, id: string) {
  // Ephemeral runs inherit approved settings but changes, including /hooks off,
  // stay local to the temporary home.
  let path = policyPath(c);
  if (c.inheritedHome && !lstatSync(path, { throwIfNoEntry: false }))
    path = policyPath(c, c.inheritedHome);
  if (lstatSync(path, { throwIfNoEntry: false }))
    install(db, id, parse(readChecked(path, 65536).toString()));
}
export function inheritHooks(
  db: Store,
  id: string,
  child: Store,
  childId: string,
) {
  const policy = installed.get(db)?.get(id);
  if (policy) install(child, childId, policy);
}
// No subprocess, network access, event mutation, raw prompt logging or recursive
// dispatch. Enqueued work stays pending until independently started and checked.
export function fireHook(
  db: Store,
  id: string,
  event: Event,
  fields: Fields = {},
) {
  const rules = installed.get(db)?.get(id)?.rules;
  if (!rules?.length) return;
  const { prompt, ...meta } = fields;
  const hits = rules.filter(
    (r) =>
      r.event === event &&
      (!r.tool || r.tool === fields.tool) &&
      (!r.contains || prompt?.includes(r.contains)),
  );
  if (!hits.length) return;
  const blocked = hits.some((r) => r.action === "deny");
  try {
    db.append(id, "hook.event", {
      event,
      ...meta,
      blocked,
      messages: hits.map((r) => r.message).filter(Boolean),
    });
    for (const rule of hits)
      if (rule.action === "enqueue") {
        const queue = new GoalQueue(db, id);
        const pending = queue.list().filter((t) => t.state === "queued");
        if (
          pending.length < 100 &&
          !pending.some((t) => t.objective === rule.message)
        )
          queue.add(rule.message!);
      }
  } catch (error) {
    if (before.has(event)) throw Error("Pre-action hook failed");
    try {
      db.append(id, "hook.failure", { event });
    } catch {}
  }
  if (blocked) throw Object.assign(Error(event + " hook denied"), { code: 3 });
}
export async function hookCommand(broker: Broker, arg: string) {
  const { id, db, config: c } = broker;
  const path = policyPath(c);
  if ((arg === "log" || arg === "status" || !arg) && !c.trusted)
    throw Error("Trust required");
  if (arg === "log")
    return db
      .events(id)
      .filter((e) => e.type.startsWith("hook."))
      .slice(-100);
  if (!arg || arg === "status")
    return {
      events,
      policy: installed.get(db)?.get(id) ?? null,
      usage: "/hooks enable user|project, /hooks log, /hooks off",
    };
  if (!["off", "enable user", "enable project"].includes(arg))
    throw Error("/hooks enable user|project, /hooks off");
  function check() {
    if (
      !c.trusted ||
      (broker.permission === "custom" && c.settings.custom?.read !== "allow")
    )
      throw Error("Hooks require trust and read permission");
  }
  check();
  const file =
    arg === "off"
      ? undefined
      : arg === "enable user"
        ? join(c.home, "hooks.json")
        : safePath(c.root, ".agents/hooks.json");
  const read = () =>
    file ? readChecked(file, 65536).toString() : '{"version":1,"rules":[]}';
  const text = read();
  const policy = parse(text);
  const expanded = JSON.stringify(policy, null, 2);
  if (
    Buffer.byteLength(expanded) > 65536 ||
    c.clean(expanded) !== expanded ||
    policy.rules.some((r) =>
      [r.contains, r.message].some((s) => s && c.clean(s) !== s),
    )
  )
    throw Error("Sensitive or oversized hook policy");
  if (
    !(await broker.approve(
      c.clean(
        JSON.stringify(
          {
            scope: c.root,
            source: file,
            action: arg,
            digest: hash(text),
            snapshot: policy,
          },
          null,
          2,
        ),
      ),
    ))
  )
    throw Error("Hooks not approved");
  check();
  if (text !== read()) throw Error("Hooks changed during approval");
  atomic(path, policy);
  install(db, id, policy);
  return { enabled: policy.rules.length, digest: hash(text) };
}

export function forgetHooks(c: Config, db: Store) {
  if (lstatSync(policyPath(c), { throwIfNoEntry: false }))
    atomic(policyPath(c), { version: 1, rules: [] });
  installed.delete(db);
}
// Early checks may run several times before a submission. Only record a
// refusal here. Accepted prompts get a single event at the submission site.
export function assertPrompt(db: Store, id: string, prompt: string) {
  const rules = installed.get(db)?.get(id)?.rules;
  if (
    rules?.some(
      (r) =>
        r.event === "UserPromptSubmit" &&
        r.action === "deny" &&
        (!r.contains || prompt.includes(r.contains)),
    )
  )
    fireHook(db, id, "UserPromptSubmit", { prompt });
}

export function assertGoal(
  db: Store,
  id: string,
  goal: Partial<Pick<Goal, "objective" | "constraints" | "acceptanceChecks">>,
) {
  if (goal.objective) assertPrompt(db, id, goal.objective);
  for (const constraint of goal.constraints ?? [])
    assertPrompt(db, id, constraint);
  for (const check of goal.acceptanceChecks ?? []) assertPrompt(db, id, check);
}
