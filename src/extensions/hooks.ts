import { workspaceKey } from "../security/workspace.js";
import type { Store } from "../store/index.js";
import type { Broker } from "../broker.js";
import type { Goal } from "../core/index.js";
import type { Budget, Limits } from "../runner.js";
import type { AncestorQuota } from "../store/ledger.js";
import { Config, atomic, hash } from "../config.js";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readChecked, safePath } from "../security/path.js";
import { GoalQueue, newTask } from "../queue.js";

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
  eventId?: string;
  invocationId?: string;
  operationId?: string;
  version?: number;
  aborted?: boolean;
  summary?: { outputBytes: number; changedPaths: number; exitCode?: number };
  tool?: string;
  prompt?: string;
  status?: string;
  callId?: string;
  durationMs?: number;
  agent?: string;
  attemptId?: string;
  parentId?: string;
  parentAttemptId?: string;
  profile?: string;
  scope?: {
    mode: string;
    readPaths: string[] | "workspace";
    writePaths: string[] | "workspace";
    tools?: string[];
    mcp?: string[];
  };
  budget?: Budget | null;
  limits?: Limits;
  quota?: { maxTokens?: number; maxCost?: number };
  ancestors?: AncestorQuota[];
  revision?: string;
  kind?: string;
  from?: number;
  to?: number;
  bytes?: number;
  role?: string;
};
const before = new Set<Event>([
  "PreToolUse",
  "UserPromptSubmit",
  "PreCompact",
  "SubagentStart",
]);
const installed = new WeakMap<Store, Map<string, Policy>>();
export function workflowHookDigest(db: Store, id: string, event: string) {
  const rules = installed.get(db)?.get(id)?.rules.filter((r) => r.event === event);
  return rules?.length ? hash(JSON.stringify(rules)) : undefined;
}
// A specialist's private journal disappears with its working copy. Keep
// tool notifications and their drafts in the session that approved the rules.
type Owner = { db: Store; id: string };
const owners = new WeakMap<Store, Map<string, Owner>>();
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
  if (!policy) return;
  install(child, childId, policy);
  let map = owners.get(child);
  if (!map) owners.set(child, (map = new Map()));
  map.set(childId, owners.get(db)?.get(id) ?? { db, id });
}
// Completion is a journal transition. Only return the already approved
// actions here, never accept a result or a success flag from a rule.
export function completionPolicy(db: Store, id: string) {
  const hits = installed
    .get(db)
    ?.get(id)
    ?.rules.filter((r) => r.event === "TaskCompleted");
  if (!hits?.length) return;
  return {
    messages: hits.map((r) => r.message).filter(Boolean),
    followups: followups(db, id, hits),
  };
}
function followups(db: Store, id: string, hits: Rule[]) {
  const rules = hits.filter((r) => r.action === "enqueue");
  if (!rules.length) return [];
  const pending = new GoalQueue(db, id)
    .list()
    .filter((t) => t.state === "queued");
  const tasks = [];
  for (const rule of rules) {
    if (pending.length >= 100) break;
    const message = rule.message!.trim();
    if (pending.some((t) => t.objective === message)) continue;
    const task = newTask(message);
    pending.push(task);
    tasks.push(task);
  }
  return tasks;
}
// Select individual scalar fields. Neither a provider result nor an error
// message may cross from a private worker into the owner's hook journal.
function toolMetadata(fields: Fields) {
  const {
    tool,
    callId,
    invocationId,
    operationId,
    agent,
    status,
    aborted,
    version,
    revision,
    durationMs,
    summary,
  } = fields;
  return {
    tool,
    callId,
    invocationId,
    operationId,
    agent,
    status,
    aborted,
    version,
    revision,
    durationMs,
    summary: summary && {
      outputBytes: summary.outputBytes,
      changedPaths: summary.changedPaths,
      exitCode: summary.exitCode,
    },
  };
}
// No subprocess, network access, event mutation, raw prompt logging or recursive
// dispatch. Enqueued work stays pending until independently started and checked.
export function fireHook(
  db: Store,
  id: string,
  event: Event,
  fields: Fields = {},
) {
  if (event === "TaskCompleted")
    throw Error("TaskCompleted requires a verified completion receipt");
  const toolEvent = event === "PreToolUse" || event === "PostToolUse";
  if (toolEvent) {
    const owner = owners.get(db)?.get(id);
    if (owner) ({ db, id } = owner);
  }
  const rules = installed.get(db)?.get(id)?.rules;
  if (!rules?.length) return;
  const { prompt, ...meta } = fields;
  const hits = rules.filter(
    (r) =>
      r.event === event &&
      (!r.tool || r.tool === fields.tool) &&
      (!r.contains || prompt?.includes(r.contains)),
  );
  // The pending receipt must commit with the start, even for a stop-only
  // policy. Keep it out of /hooks log when no start rule was requested.
  const pending =
    event === "SubagentStart" &&
    fields.attemptId &&
    rules.some((r) => r.event === "SubagentStop");
  if (!hits.length && !pending) return;
  let blocked = hits.some((r) => r.action === "deny");
  // Never use a provider-supplied call ID as a raw journal turn ID.
  const eventId =
    fields.operationId ??
    fields.attemptId ??
    fields.eventId ??
    fields.invocationId ??
    (fields.callId ? hash(fields.callId) : randomUUID());
  try {
    if (!hits.length) {
      const { agent, role, attemptId, parentId, parentAttemptId } = fields;
      db.appendHook(
        id,
        "worker.hook_pending",
        {
          event,
          agent,
          role,
          attemptId,
          parentId,
          parentAttemptId,
          stopForSession: id,
        },
        eventId,
      );
      return;
    }
    const saved = db.appendHook(
      id,
      "hook.event",
      {
        ...(toolEvent ? toolMetadata(fields) : meta),
        event,
        eventId,
        ...(pending && !blocked ? { stopForSession: id } : {}),
        blocked,
        messages: hits.map((r) => r.message).filter(Boolean),
      },
      eventId,
      followups(db, id, hits),
    );
    blocked ||= saved.data.blocked === true;
  } catch (error) {
    if (before.has(event)) throw Error("Pre-action hook failed");
    try {
      db.appendHook(
        id,
        "hook.failure",
        {
          event,
          eventId,
          attemptId: fields.attemptId,
          operationId: fields.operationId,
          agent: fields.agent,
        },
        eventId,
      );
    } catch {}
  }
  if (blocked) throw Object.assign(Error(event + " hook denied"), { code: 3 });
}

// Only the session writer runs this on entry. A fork copies history but
// never acquires the parent's outstanding attempts. Recovery is audit-only:
// never rerun an enqueue or apply a newly approved rule to an old attempt.
export function recoverSubagentHooks(db: Store, id: string) {
  const pending = new Map<string, Fields>();
  for (const { type, data } of db.hookEvents(id)) {
    if (!data.attemptId) continue;
    if (data.event === "SubagentStart" && data.stopForSession === id)
      pending.set(data.attemptId, data);
    if (type === "hook.event" && data.event === "SubagentStop")
      pending.delete(data.attemptId);
  }
  for (const [attemptId, { agent, role, parentId, parentAttemptId }] of pending)
    db.append(
      id,
      "hook.event",
      {
        event: "SubagentStop",
        agent,
        role,
        attemptId,
        parentId,
        parentAttemptId,
        status: "interrupted",
        recovered: true,
        blocked: false,
        messages: [],
      },
      attemptId,
    );
}
export async function hookCommand(broker: Broker, arg: string) {
  const { id, db, config: c } = broker;
  const path = policyPath(c);
  if ((arg === "log" || arg === "status" || !arg) && !c.trusted)
    throw Error("Trust required");
  if (arg === "log")
    return db
      .hookEvents(id)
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
  owners.delete(db);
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
