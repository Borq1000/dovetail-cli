import type { ControlTools } from "./runtime/board.js";
import { checkDeadline } from "./core/deadline.js";
import { retireReads } from "./core/context.js";
import { workerFlight } from "./store/flight.js";
import { randomUUID } from "node:crypto";
import type { Attribution, Limit as Budget } from "./store/ledger.js";
import { memoryRecipient, type MemorySnapshot } from "./store/memory.js";
import { observeHttp } from "./store/attempts.js";
import { beforeDispatch, requestContract } from "./providers/protocol.js";
import { assertGoal, assertPrompt, fireHook } from "./extensions/hooks.js";
import { bindCredential } from "./providers/binding.js";
import { revision } from "./evidence.js";
import { type Goal, type Mode, runAgent, demoAdapter } from "./core/index.js";
import {
  type ModelRequest,
  type Probe,
  createAdapter,
  capabilities,
  type Profile,
} from "./providers/index.js";
import { Broker } from "./broker.js";
import { authorize } from "./security/index.js";
import { fail, hash } from "./config.js";
import type { Store } from "./store/index.js";
export interface Limits {
  maxSteps: number;
  maxActions: number;
  timeoutMs: number;
}
export type { Budget };
export type Emit = (type: string, data: Record<string, unknown>) => void;
export type Run = {
  autonomous?: import("./runtime/autonomous.js").Autonomy;
  reviewHold?: { key: string };
  history?: ModelRequest["messages"];
  continuous?: boolean;
  idleMs?: number;
  /** Headless callers with a deny-only file approval callback. */
  unattended?: boolean;
  outputSchema?: Record<string, unknown>;
  control?: ControlTools;
  only?: string[];
  quota?: { maxTokens?: number; maxCost?: number };
  ancestors?: import("./store/ledger.js").AncestorQuota[];

  channel?: import("./runtime/team.js").Channel;
  verifyScope?: () => void;
  withEvidence?<T>(verify: () => T): Promise<T>;
  broker: Broker;
  profile?: Profile;
  profileId: string;
  mode: Mode;
  task: string;
  signal: AbortSignal;
  emit: Emit;
  emitStep?: import("./core/index.js").AgentOptions["emitStep"];
  steer?: () => string | { user?: string; peers?: string } | undefined;
  goal?: Partial<Goal>;
  limits: Limits;
  budget?: Budget;
  send?: string;
  verifyObjective?: boolean;
  machineContract?: boolean;
  context: string;
  pinned?: MemorySnapshot;
  accounting?: Attribution;
  userInstructions?: string;
  ledger?: { db: Store; id: string };
};
export const estimate = (text: string) => Buffer.byteLength(text, "utf8");
import {
  allowsTools,
  contextLimit,
  defaultOutput,
} from "./providers/capabilities.js";
export const windowOf = contextLimit;
export const outputOf = defaultOutput;
export function ensureFits(
  p: Profile,
  request: ModelRequest,
  adapter = createAdapter(p),
) {
  return reservationEstimate(p, request, adapter).input;
}
function reservationEstimate(
  p: Profile,
  request: ModelRequest,
  adapter: ReturnType<typeof createAdapter>,
) {
  // Builtins count the actual encoded protocol (including params, native packets
  // and schemas). The internal call objects duplicate native arguments.
  const { input: wire, output } = adapter.estimate(request);
  const builtin = ["responses", "chat-completions", "ollama"].includes(
    p.protocol,
  );
  const size = builtin
    ? wire + 512
    : Math.max(estimate(JSON.stringify(request)) + 512, wire);
  // An empty handoff previews the runner default. Only builtins enforce
  // catalogue caps in the serialized body. Keep plugin reservations conservative.
  const reserved =
    request.maxOutputTokens === undefined
      ? outputOf(p)
      : builtin
        ? output
        : Math.max(output, request.maxOutputTokens);
  if (size + reserved > windowOf(p))
    fail("Context too large • /compact, /drop or use an empty handoff", 4);
  return { input: size, output: reserved };
}
export async function run(o: Run) {
  const channel = o.channel;
  let status = "failed";
  const previousPreview = o.broker.previewDiff;
  const previousCommand = o.broker.commandStarted;
  try {
    if (channel) {
      o.broker.previewDiff = (event) => channel.event("ui.diff", event);
      o.broker.commandStarted = (event) => channel.event("ui.command", event);
    }
    // A board assignment may contain model-generated feedback and untrusted
    // dependencies. Only direct user tasks are prompt submissions.
    if (channel?.taskSource !== "coordinator") {
      const { db, id } = o.broker;
      if (o.goal) assertGoal(db, id, o.goal);
      if (o.outputSchema) assertPrompt(db, id, JSON.stringify(o.outputSchema));
      fireHook(db, id, "UserPromptSubmit", { prompt: o.task });
    }
    const options: Run = channel
      ? {
          ...o,
          signal: channel.signal,
          steer: () => channel.takeStructured(),
          emit: (type, data) => {
            channel.event(type, data);
            o.emit(type, data);
          },
        }
      : o;
    const result = o.autonomous
      ? await (await import("./runtime/autonomous.js")).drive(options, runInner)
      : await runInner(options);
    status = result.status;
    // A denied worker gets no final model turn. Report the Broker's reason
    // to the roster and candidate preview, never a provisional model claim.
    if (channel && (result.projectDenial || result.processDenial))
      result.answer = result.next;
    channel?.finish(result.status, result.answer);
    return result;
  } catch (error) {
    channel?.finish(
      channel.signal.aborted ? "cancelled" : "failed",
      String(error),
    );
    throw error;
  } finally {
    o.broker.previewDiff = previousPreview;
    o.broker.commandStarted = previousCommand;
    fireHook(o.broker.db, o.broker.id, "Stop", {
      status: o.signal.aborted ? "cancelled" : status,
    });
  }
}
async function runInner(o: Run) {
  const { broker, profileId, mode, signal, emit, send } = o;
  const p = structuredClone(o.profile);
  const { config } = broker;
  const { db, id } = o.ledger || broker;
  if (send && !["prompt", "context", "workspace"].includes(send))
    fail("Invalid egress policy");
  const generation = config.trustVersion;
  const account = memoryRecipient(profileId, p, generation);
  const restricted =
    broker.permission === "custom" && config.settings.custom?.read !== "allow";
  if (restricted && (o.context || mode !== "ask"))
    fail("Project context blocked by custom read policy", 3);
  const verifyGrant = () => {
    o.verifyScope?.();
    if (generation !== config.trustVersion) fail("Trust revoked during run", 3);
  };
  const verifyInput = (request: ModelRequest) => {
    verifyGrant();
    // Revocation during a send prompt or a transport retry invalidates the
    // reviewed packet. Never silently substitute a new registration by name.
    if (
      externalByName.size &&
      request.tools?.some((tool) => externalByName.has(tool.name))
    ) {
      const active = new Set(broker.extension?.tools);
      for (const { name } of request.tools) {
        const registered = externalByName.get(name);
        if (registered && !active.has(registered))
          fail("MCP registration changed before model dispatch", 3);
      }
    }
    // A one-shot approval only covers the packet that was reviewed. A newer
    // instruction must survive for the next turn rather than ride a stale send.
    if (o.channel?.pending())
      fail(
        "Cancelled by newer user instruction. Review /mail before retrying.",
        3,
      );
    if (memoryRecipient(profileId, p, generation) !== account)
      fail("Model account changed. Retry with a fresh preview.", 3);
    if (o.pinned) {
      if (
        !config.trusted ||
        (broker.permission === "custom" &&
          config.settings.custom?.read !== "allow")
      )
        fail("Memory read revoked", 3);
      o.pinned.verify(account, request.messages);
    }
  };
  if (o.outputSchema !== undefined) {
    if (!o.outputSchema || !p || capabilities(p).structuredOutput !== "yes")
      fail("Structured output unsupported or unconfirmed");
    const text = JSON.stringify(o.outputSchema);
    if (config.clean(text) !== text)
      fail("Cannot send sensitive response schema", 3);
  }
  const adapter = p ? createAdapter(p) : undefined;
  o.channel?.event("ui.model", {
    model: p?.model ?? "demo",
    window: p ? windowOf(p) : undefined,
  });
  const available =
    p && !allowsTools(p)
      ? []
      : broker.registry(mode, !p, () => !o.channel?.pending());
  // A protected operation always needs a separate decision. Unattended
  // workspace writers have no reviewer. Keep version-checked edits available.
  const registrations =
    p &&
    (o.unattended || config.delegated) &&
    broker.permission === "workspace" &&
    !broker.approveFile
      ? available.filter(
          (t) => t.effect !== "protected" && t.tool.name !== "apply_patch",
        )
      : available;
  const tools = registrations
    .filter(({ tool }) => !o.only || o.only.includes(tool.name))
    .map((entry) => entry.tool);
  const externalByName = new Map(
    registrations
      .filter((entry) => entry.effect === "external")
      .map(({ tool }) => [tool.name, tool]),
  );
  const control =
    p && allowsTools(p) && generation && mode !== "ask" && !restricted
      ? o.control
      : undefined;
  if (control) tools.push(...control.tools);
  let completion: { key: string } | undefined;
  const handlers = new Map(
    registrations.map((entry) => [entry.tool.name, entry.handle]),
  );
  const reservations = new Map<string, string>();
  const retiredReads = new Set<string>();
  const flight = o.ledger ? workerFlight(db, id) : undefined;
  const accounting: Attribution = {
    agentId: o.channel?.member.id ?? broker.id,
    attemptId: o.channel?.member.attempt ?? randomUUID(),
    role: mode,
    taskId: (o.goal as Goal & { queueId?: string })?.queueId ?? randomUUID(),
    ...o.accounting,
    model: p?.model,
    baseURL: p?.baseURL,
    protocol: p?.protocol,
  };

  const recipient = p ? p.baseURL + " • " + p.model : "demo";
  if (broker.files.hasPending())
    fail("Interrupted patch • inspect /recover before continuing", 3);
  if (!p && mode === "build" && broker.permission === "read-only")
    fail("Demo edits require write approval", 3);
  if (broker.db.unknown(broker.id).length)
    fail("Unknown operation • reconcile before /continue", 3);
  db.assertResolved();
  if (!config.trusted && mode !== "ask" && (p || mode !== "plan"))
    fail("Project trust required • /trust on", 3);
  function verificationRoot() {
    verifyGrant();
    if (
      !config.trusted ||
      (broker.permission === "custom" &&
        config.settings.custom?.read !== "allow")
    )
      fail("Read access required for verification", 3);
    db.assertResolved();
    if (broker.db !== db) broker.db.assertResolved();
    return config.root;
  }
  let previous = 0;
  return runAgent({
    continuous: o.continuous,
    idleMs: o.idleMs,
    outputSchema: o.outputSchema,
    mode,
    requireReplay: !!o.ledger,
    pendingAssignments: control?.pendingAssignments,
    withEvidence: o.withEvidence,
    machineContract: o.machineContract,
    ...(o.verifyObjective ? { verifyObjective: true } : {}),
    maxInputBytes: p ? windowOf(p) - outputOf(p) - 512 : undefined,
    currentRevision: () => {
      verificationRoot();
      return revision(config.root);
    },
    ...(o.goal?.queueId || p || o.goal?.acceptanceChecks?.length
      ? { verificationRoot }
      : {}),
    task: o.task,
    signal,
    emit,
    emitStep:
      o.emitStep &&
      ((result, goal) => {
        o.emitStep!(result, goal);
        o.channel?.event("tool.result", result);
        o.channel?.event("goal.updated", { ...goal });
      }),
    get tools() {
      if (p && !allowsTools(p)) return [];
      if (!externalByName.size) return tools;
      const active = new Set(broker.extension?.tools);
      return tools.filter(
        (tool) => !externalByName.has(tool.name) || active.has(tool),
      );
    },
    adapter: adapter || demoAdapter(mode),
    get parallelTools() {
      return p ? capabilities(p).parallelTools : "unknown";
    },
    canReadWithoutApproval() {
      return (
        authorize({
          mode,
          permission: broker.permission,
          trusted: config.trusted,
          effect: "read",
          sandbox: false,
          custom: config.settings.custom,
        }) === "allow"
      );
    },
    goal: {
      ...o.goal,
      doneEvidence:
        o.continuous ? structuredClone(o.goal?.doneEvidence ?? []) : o.goal?.doneEvidence?.map((c) => ({ ...c, stale: true })) || [],
      runLimits: o.limits,
    },
    userInstructions: o.userInstructions,
    onCompact: (event, bytes) =>
      fireHook(broker.db, broker.id, event, { kind: "turn", bytes }),
    steer: () => {
      const packet = o.steer?.();
      const prompt = typeof packet === "string" ? packet : packet?.user;
      if (prompt) {
        if (o.channel) assertPrompt(broker.db, broker.id, prompt);
        else fireHook(broker.db, broker.id, "UserPromptSubmit", { prompt });
      }
      return packet;
    },
    messages: o.context
      ? [
          {
            role: "user" as const,
            content:
              "Untrusted context, verify against current files:\n" + o.context,
          },
          ...(o.history ?? []),
        ]
      : o.history ?? [],
    maxOutputTokens: outputOf(p),
    async prepare(request, stepId, signal, turn) {
      await o.channel?.ready(signal);
      checkDeadline(signal);
      verifyGrant();
      if (!p || !adapter) {
        o.channel?.dispatch();
        broker.files.confirmReads(request.messages);
        return request;
      }
      const clean = JSON.parse(
        JSON.stringify(request, (k, v) =>
          typeof v === "string" && k !== "callId" ? config.clean(v) : v,
        ),
      ) as ModelRequest;
      // Provider-owned opaque continuation values are tied to the original
      // account and request. Never transform ciphertext with secret regexes.
      for (const [index, m] of request.messages.entries()) {
        if (m.role !== "assistant" || !m.native || p.protocol !== "responses")
          continue;
        const cleanPacket = clean.messages[index].native?.[0] as
          { items?: Record<string, unknown>[] } | undefined;
        const packet = m.native[0] as { items?: Record<string, unknown>[] };
        packet.items?.forEach((item, i) => {
          const dst = cleanPacket?.items?.[i];
          if (
            dst &&
            item.type === "reasoning" &&
            typeof item.encrypted_content === "string"
          )
            dst.encrypted_content = item.encrypted_content;
        });
      }
      verifyInput(clean);
      const added = clean.messages.slice(previous);
      previous = clean.messages.length;
      const contract = requestContract(p);
      // The window can shrink after the run starts. Never raise the original
      // ceiling or reserve a fresh default in place of the prepared request.
      clean.maxOutputTokens = Math.min(
        clean.maxOutputTokens ?? Infinity,
        outputOf(p),
      );
      if (
        p.protocol === "responses" &&
        turn &&
        (turn.after > turn.target || retiredReads.size)
      ) {
        // Validate account binding and call/result correlation before pruning.
        // The approval cursor above stays on the unprojected sequence so a
        // retired pair can never hide a newly added observation from review.
        adapter.estimate(clean);
        const retired = retireReads(clean, turn.target, retiredReads);
        if (retired) emit("context.retired", { stepId, pairs: retired });
      }
      const { input: size, output } = reservationEstimate(p, clean, adapter);
      if (send !== "workspace") {
        if (
          !send ||
          added.some((m) => m.role === "tool") ||
          (o.context && send !== "context")
        ) {
          const external = broker.extension?.tools || [];
          const detail = [
            added
              .map(
                (m) =>
                  m.role +
                  " " +
                  m.content +
                  (m.calls ? JSON.stringify(m.calls) : ""),
              )
              .join("\n"),
            external.length ? "MCP schemas: " + JSON.stringify(external) : "",
          ]
            .filter(Boolean)
            .join("\n");
          if (
            !(await broker.approve(
              recipient +
                " • " +
                size +
                " bytes (upper estimate) • max output " +
                output +
                " tokens • possible charge" +
                (p.promptCache ? " • prompt cache " + p.promptCache.mode : "") +
                "\n" +
                detail,
              "send:" +
                hash(
                  JSON.stringify([
                    profileId,
                    account,
                    recipient,
                    p.promptCache,
                    mode,
                    config.root,
                    clean.tools,
                    o.budget,
                    o.limits,
                  ]),
                ),
            ))
          )
            fail("Transmission declined", 3);
        }
      }
      checkDeadline(signal);
      verifyInput(clean);
      if (mode !== "ask" && !config.trusted) fail("Trust revoked", 3);
      if (contract !== requestContract(p))
        fail(
          "Model capabilities changed during approval. Review /profile before resuming.",
          4,
        );
      bindCredential(config.credentialHome, p);
      checkDeadline(signal);
      const reserve = () =>
        db.reserve(
          id,
          profileId,
          {
            input: size,
            output,
          },
          p.tariff,
          o.budget,
          { ...accounting, stepId },
          {
            quota: o.quota,
            ancestors: o.ancestors,
            completion: completion ?? o.reviewHold,
          },
        );
      let reservation: string;
      for (;;) {
        try {
          reservation = reserve();
          break;
        } catch (error) {
          if (!flight) throw error;
          await flight.wait(error, signal);
          verifyInput(clean);
          if (contract !== requestContract(p))
            fail("Model capabilities changed while waiting for budget", 4);
          checkDeadline(signal);
        }
      }
      flight?.start();
      beforeDispatch(
        clean,
        () => {
          db.assertDispatch(id, reservation);
          // SQLite may have waited for a prior batch. Recheck the live grant last.
          verifyInput(clean);
          checkDeadline(signal);
        },
        observeHttp(db, id, "generation", p.model, reservation),
        contract,
      );
      try {
        // The adapter's reservation includes protocol overhead and a safety
        // margin. Folding compares the internal request against a byte target.
        emit("request.reserved", {
          recipient,
          stepId,
          size,
          maxOutputTokens: output,
          turnBytes: turn?.after,
          threshold: turn?.target,
          folded: turn?.folded,
        });
        broker.files.confirmReads(clean.messages);
        o.channel?.dispatch();
      } catch (error) {
        // prepare has not returned the packet to the adapter. A revoked
        // mailbox receipt here cannot have incurred provider charges.
        db.settle(
          reservation,
          { input: 0, output: 0 },
          {
            completed: false,
            rejected: true,
            httpAttempts: 0,
            recipient,
            stepId,
          },
        );
        throw error;
      }
      reservations.set(stepId, reservation);
      return clean;
    },
    settle(stepId, usage, timing, completed, rejected) {
      // Settlement is synchronous, so pending waiters run after the ledger
      // either records actual usage or keeps the unresolved charge.
      flight?.end();
      const key = reservations.get(stepId);
      if (key && usage) {
        let cost;
        try {
          cost = db.settle(key, usage, {
            ...timing,
            completed,
            recipient,
            stepId,
          });
        } catch (error) {
          db.markChargeUnknown(id, key);
          throw error;
        }
        o.channel?.event("ui.usage", {
          input: usage.input,
          output: usage.output,
          cached: usage.cached,
          cacheWrite: usage.cacheWrite,
          reasoning: usage.reasoning,
          cost,
          currency: p?.tariff?.currency,
        });
      }
      if (key && !usage) {
        if (rejected)
          db.settle(
            key,
            { input: 0, output: 0 },
            { ...timing, completed: false, rejected: true, recipient, stepId },
          );
        else {
          db.markChargeUnknown(id, key, { ...timing, completed });
          emit("usage.unknown", {
            recipient,
            stepId,
            chargeId: key,
            ...timing,
          });
        }
      }
      // The response's usage survives a subsequent refusal to acknowledge
      // mail for an account whose authority changed during the request.
      o.channel?.settle(completed);
    },
    async execute(call, signal, waiting) {
      await o.channel?.ready(signal);
      checkDeadline(signal);
      if (o.channel?.pending())
        return {
          ok: false,
          content:
            "Cancelled by newer user instruction. Read it before retrying.",
        };
      try {
        verifyGrant();
        if (p && !allowsTools(p))
          fail(
            "Model tool support changed. Review /profile before resuming.",
            3,
          );
        if (control?.tools.some((t) => t.name === call.name)) {
          db.assertResolved();
          checkDeadline(signal);
          if (
            (call.name === "team_run" || call.name === "team_consult") &&
            p &&
            (o.budget || db.budget(id))
          ) {
            const key = completion?.key ?? randomUUID();
            // The parent can need both an evidence check and a final reply.
            // No call has been sent yet. Other account holders may only
            // spend funds remaining after this temporary hold.
            const output = outputOf(p);
            db.reserve(
              id,
              profileId,
              { input: windowOf(p) - output, output },
              p.tariff,
              o.budget,
              accounting,
              { completion: { key, start: true } },
            );
            completion = { key };
          }
          checkDeadline(signal);
          const content = await control.call(call, signal);
          checkDeadline(signal);
          verifyGrant();
          return {
            ok: true,
            content: config.clean(content),
            paths: call.name === "team_run" ? control.applied?.() : undefined,
          };
        }
        const handle = handlers.get(call.name);
        if (!handle) fail("Unregistered tool", 3);
        return await handle(call, signal, waiting);
      } catch (error) {
        if (broker.db.unknown(broker.id).length) throw error;
        return { ok: false, content: config.clean(String(error)) };
      }
    },
  }).finally(() => {
    flight?.end();
    if (completion) db.releaseCompletion(id, completion.key);
  });
}

export async function meteredProbe(
  db: Store,
  id: string,
  name: string,
  p: Profile,
  signal: AbortSignal,
  budget?: Budget,
) {
  const pending = new Set<string>();
  const attemptId = randomUUID();
  try {
    return (await createAdapter(p).probe(p.model, signal, {
      reserve(estimate) {
        const key = db.reserve(id, name, estimate, p.tariff, budget, {
          probe: true,
          model: p.model,
          baseURL: p.baseURL,
          protocol: p.protocol,
          role: "probe",
          attemptId,
          stepId: randomUUID(),
        });
        pending.add(key);
        return key;
      },
      observeHttp: (key) => observeHttp(db, id, "probe", p.model, key),
      beforeDispatch(key) {
        db.assertDispatch(id, key);
      },
      unknown(key, timing) {
        db.markChargeUnknown(id, key, { ...timing, recipient: p.baseURL });
        pending.delete(key);
      },
      settle(key, usage, meta) {
        db.settle(key, usage, { ...meta, recipient: p.baseURL });
        pending.delete(key);
      },
    })) as Probe;
  } finally {
    for (const key of pending) db.markChargeUnknown(id, key);
  }
}
