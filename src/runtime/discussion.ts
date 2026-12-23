import { allocated, type Allocation } from "./allocation.js";
import type { Store } from "../store/index.js";
import type { AgentRegistry, Specialist } from "./registry.js";
import type { Job } from "./board.js";
import { hash, type Config } from "../config.js";
import { memoryRecipient } from "../store/memory.js";

type Receipt = {
  id: string;
  attempt: string;
  origin: string;
  profile: string;
  role: string;
  specialist?: string;
  registryRevision?: number;
  recipient: string;
  allocation?: Allocation;
  taskId: string;
  teamId: string;
  objective: string;
};
export type Discussion = Receipt & { spec?: Specialist; context: string };

function recipient(
  c: Config,
  profile: string,
  role: string,
  spec?: Specialist,
) {
  const generation = c.trustVersion;
  if (!generation) throw Error("Project access revoked");
  const model = c.profile(profile);
  return hash(
    JSON.stringify([
      generation,
      memoryRecipient(profile, model, generation),
      model,
      role,
      spec,
    ]),
  );
}

// Only a completed identity handoff permits that exact agent to receive a future turn.
// A new assignment or reassignment starts another lineage under the same board key.
export function bindDiscussion(
  db: Store,
  session: string,
  c: Config,
  member: { id: string; attempt: string; profile: string; role: string },
  task: { objective: string; teamId: string; taskId: string; allocation?: Allocation },
  spec?: Specialist,
  previous?: Discussion,
  registryRevision?: number,
) {
  const { id, attempt, profile, role } = member;
  const record: Receipt = {
    ...task,
    id,
    attempt,
    profile,
    role,
    specialist: spec?.name,
    registryRevision,
    origin: previous?.origin ?? attempt,
    recipient: recipient(c, profile, role, spec),
  };
  if (spec && registryRevision === undefined)
    throw Error("Missing roster revision");
  if (
    previous &&
    (record.id !== previous.id ||
      record.recipient !== previous.recipient ||
      record.registryRevision !== previous.registryRevision)
  )
    throw Error("Agent recipient changed");
  db.append(session, "runtime.discussion", record, attempt);
}

export function validateDiscussion(
  c: Config,
  registry: AgentRegistry,
  receipt: Receipt,
) {
  const spec = receipt.specialist
    ? allocated(registry.get(receipt.specialist), receipt.allocation)
    : undefined;
  if (
    (spec && receipt.registryRevision !== registry.revision()) ||
    receipt.recipient !== recipient(c, receipt.profile, receipt.role, spec)
  )
    throw Error(
      "Agent policy, model or account changed. Start another assignment.",
    );
  return spec;
}

export function discussion(
  db: Store,
  session: string,
  c: Config,
  registry: AgentRegistry,
  id: string,
): Discussion {
  if (!id || ["main", "all", "user"].includes(id))
    throw Error("Choose a worker session");
  const runtime = db.runtimeEvents(session);
  const events = runtime.filter((e) => e.data.id === id);
  const last = events.findLast((e) => e.type === "runtime.member");
  const receipt: Receipt | undefined = events.findLast(
    (e) => e.type === "runtime.discussion",
  )?.data;
  if (
    !receipt ||
    !last ||
    last.data.attempt !== receipt.attempt ||
    receipt.role !== last.data.role ||
    receipt.profile !== last.data.profile ||
    runtime.some(
      (e) =>
        e.seq > last.seq &&
        e.type === "runtime.board" &&
        e.data.jobs.some(
          (j: Job) =>
            j.board + "-" + j.key === id && j.agent !== receipt.role,
        ),
    )
  )
    throw Error("Agent session unavailable. Use /board retry or /agent main");
  const spec = validateDiscussion(c, registry, receipt);
  const owners = new Set(
    events
      .filter(
        (e) =>
          e.type === "runtime.discussion" &&
          e.data.origin === receipt.origin &&
          e.data.recipient === receipt.recipient,
      )
      .map((e) => e.data.attempt),
  );
  const members = new Map<
    string,
    { question?: string; status: string; answer?: string }
  >();
  for (const e of events) {
    const m = e.data;
    if (
      e.type !== "runtime.member" ||
      !owners.has(m.attempt) ||
      m.role !== receipt.role ||
      m.profile !== receipt.profile
    )
      continue;
    const original = m.attempt === receipt.origin;
    members.set(m.attempt, {
      question: original ? undefined : m.task,
      status: m.ended ? m.state : "interrupted",
      answer: m.ended && m.state === "completed" ? m.summary : undefined,
    });
  }
  // Do not feed peer messages, dependency transcripts, tool output, or model-native packets
  // back into later requests. Preserve the opening brief and the latest bounded exchanges.
  const turns = [...members.values()];
  const selected = turns.length <= 5 ? turns : [turns[0], ...turns.slice(-4)];
  const context = JSON.stringify({
    kind: "Prior observations of this worker only. Recheck the fresh read-only snapshot.",
    originalTask: receipt.objective,
    omittedTurns: turns.length - selected.length,
    turns: selected,
  });
  if (Buffer.byteLength(context) > 32768)
    throw Error("Agent context too large. Create a fresh assignment.");
  return { ...receipt, spec, context };
}
