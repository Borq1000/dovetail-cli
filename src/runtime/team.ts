import { createHash, randomUUID } from "node:crypto";
import type { Result } from "../core/index.js";
import { assertPrompt, fireHook } from "../extensions/hooks.js";
import type { Store } from "../store/index.js";
import { MAX_BOARD_ATTEMPTS, type Job } from "./board.js";
import type { ContextMetrics } from "./context-metrics.js";

type Receipt = "queued" | "delivered" | "dispatched" | "accepted" | "cancelled";
type TaskSource = "user" | "coordinator";
type Envelope = {
  id: string;
  from: string;
  to: string;
  profile: string;
  role?: string;
  audience?: string;
  policy?: string;
  text: string;
  state: Receipt;
};
type Member = ContextMetrics & {
  historyScope?: string;
  parent?: string;
  model?: string;
  input?: number;
  cached?: number | null;
  cacheWrite?: number | null;
  reasoning?: number | null;
  output?: number;
  unknownUsage?: boolean;
  costMicros?: number;
  currency?: string;
  id: string;
  profile: string;
  role: string;
  task: string;
  attempt: string;
  boardAttempt?: string;
  started: number;
  stepId?: string;
  step?: number;
  pausedAt?: number;
  pausedMs?: number;
  state: string;
  tool?: string;
  requests: number;
  ended?: number;
  summary?: string;
  problem?: string;
};
type Notify = (value: unknown) => void;

function addUsage(member: Member, data: Record<string, unknown>) {
  const first = member.input === undefined;
  member.lastPromptInput = Number(data.input);
  member.lastPromptOutput = Number(data.output);
  for (const key of ["cached", "cacheWrite", "reasoning"] as const) {
    const reported = data[key];
    const prior = member[key];
    member[key] =
      typeof reported === "number" && prior !== null
        ? (prior ?? 0) + reported
        : null;
  }
  member.input = (member.input ?? 0) + Number(data.input);
  member.output = (member.output ?? 0) + Number(data.output);
  if (
    typeof data.cost === "number" &&
    typeof data.currency === "string" &&
    (first || member.currency === data.currency)
  ) {
    member.costMicros = (member.costMicros ?? 0) + data.cost;
    member.currency = data.currency;
  } else {
    // Never present a partial or mixed-currency sum as the attempt total.
    member.costMicros = member.currency = undefined;
  }
}

function missingUsage(member: Member) {
  member.unknownUsage = true;
  member.cached = member.cacheWrite = member.reasoning = null;
  member.lastPromptInput = member.lastPromptOutput = null;
}

// Older member events also stored verification details in the problem
// field. Reapply the display policy on restore without changing the log.
function verificationProblem(state: string, reason: string) {
  if (state === "awaiting_confirmation")
    return "Awaiting confirmation • /tasks";
  if (reason.startsWith("Missing or failed verification:"))
    return "Missing or failed verification • /log";
  if (reason.startsWith("Step limit · Unverified:"))
    return "Step limit · Unverified • /continue";
}

export class Team {
  onFinish?: (id: string, state: string) => void;
  onPaused?: (id: string, attempt: string) => void;
  onMetrics?: () => void;
  focused(): Readonly<Member> | undefined {
    return this.members.get(this.focus);
  }
  private seq = 0;
  private decisions = new Map<string, { agent: string; action: string }>();
  // This group only exists while a real user decision is outstanding.
  // Never recover stale prompts or persist raw arguments after a restart.
  async decision<T>(agent: string, action: string, ask: () => Promise<T>) {
    const token = randomUUID();
    this.decisions.set(token, {
      agent,
      action: this.displayText(action).slice(0, 80),
    });
    try {
      return await ask();
    } finally {
      this.decisions.delete(token);
    }
  }
  awaiting() {
    return [...this.decisions.values()].map((item) => ({ ...item }));
  }
  private activity = new Map<string, import("../tui/dashboard.js").Entry[]>();
  private previews = new WeakMap<Member, Set<string>>();
  private historyStart = new Map<string, number>();
  private append(
    id: string,
    kind: string,
    label: string,
    body: string,
    reference?: string,
  ) {
    const events = this.activity.get(id) ?? [];
    events.push({
      seq: ++this.seq,
      label: label.slice(0, 200),
      body: body.length > 6000 ? body.slice(0, 5984) + "\n[truncated]" : body,
      kind,
      reference,
    });
    if (events.length > 100) events.shift();
    this.activity.set(id, events);
    if (this.activity.size > 40)
      this.activity.delete(this.activity.keys().next().value!);
  }
  board() {
    const members = this.list().sort((a, b) =>
      a.id === "main"
        ? -1
        : b.id === "main"
          ? 1
          : Number(!this.active.has(a.id)) - Number(!this.active.has(b.id)),
    );
    return {
      target: this.focus,
      decisions: this.awaiting(),
      members: members.map((m) => ({
        ...m,
        retry: this.retryFor(m),
        holds: this.holds.get(this.members.get(m.id)!),
        active: this.active.has(m.id),
        events: this.activity.get(m.id) ?? [],
      })),
    };
  }
  private messages = new Map<string, Envelope>();
  private submissions = new Map<string, Set<string>>();
  private version = 0;
  private rememberMail(key: string, items: Envelope[]) {
    const addresses = this.submissions.get(key) ?? new Set<string>();
    for (const item of items) {
      addresses.add(item.to);
      this.messages.set(item.id, item);
    }
    this.submissions.set(key, addresses);
  }
  private save(
    type: "runtime.member" | "runtime.mail" | "runtime.receipt",
    data: unknown,
    turnId?: string,
  ) {
    const event = this.db.saveTeam(
      this.session,
      this.version,
      type,
      data,
      turnId,
    );
    this.version = event.seq;
    return event;
  }
  private members = new Map<string, Member>();
  private holds = new Map<
    Member,
    { amount: number | null; currency?: string }[]
  >();
  private observed = new Map<string, number>();
  readonly active = new Map<string, Channel>();
  focus = "main";
  constructor(
    private db: Store,
    private session: string,
    private notify: Notify = () => {},
    readonly displayText: (s: string) => string = (s) => s,
    private audience?: (profile: string) => string,
  ) {
    for (const e of db.runtimeEvents(session)) {
      const data = e.data;
      if (e.type === "runtime.board") this.observeBoard(data.jobs, e.seq);
      if (
        data.id &&
        ["runtime.member", "runtime.metrics", "runtime.activity"].includes(
          e.type,
        )
      )
        this.observed.set(data.id, Date.parse(e.time));
      if (["runtime.member", "runtime.mail", "runtime.receipt"].includes(e.type))
        this.version = e.seq;
      if (e.type === "runtime.mail") this.rememberMail(e.turnId, data.items);
      if (e.type === "runtime.receipt")
        for (const id of data.ids) {
          const m = this.messages.get(id);
          if (m) m.state = data.state;
        }
      if (e.type === "runtime.member") {
        const member = { ...data } as Member;
        if (member.id !== "main" && typeof member.task === "string")
          member.task = member.task.split("\nUntrusted dependencies:", 1)[0];
        if (typeof member.problem === "string")
          member.problem =
            verificationProblem(member.state, member.problem) ?? member.problem;
        this.replace(member, e.seq);
      }
      if (e.type === "runtime.metrics") {
        const member = this.members.get(data.id);
        if (member && data.attempt === member.attempt)
          Object.assign(member, data.metrics);
      }
      if (e.type === "runtime.activity" && data.id)
        this.append(
          data.id,
          data.kind ?? "tool",
          data.label ?? data.type,
          String(data.detail),
          data.callId ?? data.stepId ?? data.batch,
        );
    }
    for (const entry of this.members.values())
      if (!entry.ended) {
        entry.state = "interrupted";
        // The last checkpoint may have been a pause during a tool call.
        // Reopening never resumes that process.
        entry.tool = undefined;
      }
    if (this.members.size) this.refreshCharges();
  }
  // Settlement can commit before the metrics event, and /cost reconcile
  // closes an unknown charge outside the worker. On recovery, replay usage
  // once in request order. Keep the rendering path free of ledger queries.
  refreshCharges(pendingOnly = false) {
    const rows = this.db.teamCharges(this.session, pendingOnly);
    this.holds.clear();
    const attempts = new Map<Member, typeof rows>();
    for (const row of rows) {
      const m = this.members.get(row.agent);
      if (!m || m.attempt !== row.attempt || m.profile !== row.profile)
        continue;
      if (!row.actual) {
        const holds = this.holds.get(m) ?? [];
        const prior = holds.find((h) => h.currency === row.currency);
        if (prior)
          prior.amount =
            prior.amount === null || row.reserved === null
              ? null
              : prior.amount + row.reserved;
        else holds.push({ amount: row.reserved, currency: row.currency });
        this.holds.set(m, holds);
      }
      if (!pendingOnly) {
        const charges = attempts.get(m) ?? [];
        charges.push(row);
        attempts.set(m, charges);
      }
    }
    for (const [member, charges] of attempts) {
      // Older ledgers may lack attempt attribution. Don't replace a more
      // complete historical checkpoint with a subset of its requests.
      if (charges.length < member.requests) continue;
      member.requests = charges.length;
      member.input = member.output = member.costMicros = undefined;
      member.cached = member.cacheWrite = member.reasoning = undefined;
      member.unknownUsage = member.currency = undefined;
      for (const row of charges) {
        if (row.rejected) {
          member.lastPromptInput = member.lastPromptOutput = null;
        } else if (row.actual) {
          addUsage(member, {
            ...row.actual,
            cost: row.cost,
            currency: row.currency,
          });
        } else missingUsage(member);
      }
    }
  }
  private assignments = new Map<
    string,
    Pick<Job, "key" | "agent" | "attempt" | "state" | "tries">
  >();
  private retryFor(member: Member) {
    const job = this.assignments.get(member.id);
    if (
      job?.state === "blocked" &&
      job.attempt &&
      job.attempt === member.boardAttempt &&
      job.agent === member.role &&
      !this.active.size
    )
      return { key: job.key, exhausted: job.tries >= MAX_BOARD_ATTEMPTS };
  }
  // A board reassignment commits before the replacement worker starts. The
  // previous role's log must disappear even if the new launch is refused.
  observeBoard(jobs: readonly Job[], seq: number) {
    this.assignments.clear();
    for (const job of jobs) {
      const id = job.board + "-" + job.key;
      const { key, agent, attempt, state, tries } = job;
      this.assignments.set(id, { key, agent, attempt, state, tries });
      const old = this.members.get(id);
      if (old && old.role !== job.agent) {
        this.activity.delete(id);
        this.members.delete(id);
        this.observed.delete(id);
        this.historyStart.set(id, seq);
      }
    }
  }
  private replace(member: Member, seq: number) {
    const old = this.members.get(member.id);
    // Board retries reuse an address. Keep the operator's complete audit
    // trail, but never mix previous owners into this agent's log or panel.
    if (
      old
        ? old.profile !== member.profile ||
          old.role !== member.role ||
          old.historyScope !== member.historyScope
        : this.historyStart.has(member.id)
    ) {
      this.activity.delete(member.id);
      this.historyStart.set(member.id, seq);
    }
    this.members.set(member.id, member);
  }
  private metrics(member: Member) {
    const {
      id,
      attempt,
      requests,
      size,
      model,
      window,
      threshold,
      turnBytes,
      folded,
      input,
      lastPromptInput,
      lastPromptOutput,
      cached,
      cacheWrite,
      reasoning,
      output,
      costMicros,
      currency,
      unknownUsage,
    } = member;
    this.db.append(
      this.session,
      "runtime.metrics",
      {
        id,
        attempt,
        metrics: {
          requests,
          size,
          model,
          window,
          threshold,
          turnBytes,
          folded,
          input,
          lastPromptInput,
          lastPromptOutput,
          cached,
          cacheWrite,
          reasoning,
          output,
          costMicros,
          currency,
          unknownUsage,
        },
      },
      attempt,
    );
    this.onMetrics?.();
  }
  checkRecipient(id: string, profile: string, role: string, policy?: string) {
    const pending = this.inbox(id);
    if (pending.some((x) => x.profile !== profile))
      throw Error("Undelivered mail belongs to a different profile");
    if (pending.some((x) => (x.role ?? this.members.get(id)?.role) !== role))
      throw Error(
        "Undelivered mail belongs to a different role. Review via /mail before reassigning.",
      );
    const recipient = this.audience?.(profile);
    if (pending.some((m) => m.audience !== recipient || m.policy !== policy))
      throw Error(
        "Mailbox recipient changed. Inspect /mail and cancel undelivered instructions before reassigning.",
      );
    return recipient;
  }
  start(
    id: string,
    profile: string,
    role: string,
    task: string,
    parent: AbortSignal,
    parentId?: string,
    policy?: string,
    taskSource: TaskSource = "user",
    attempt = randomUUID(),
  ) {
    parent.throwIfAborted();
    if (!id || id === "all" || id === "user" || !profile || !role)
      throw Error("Invalid recipient identity");
    if (this.active.has(id)) throw Error("Agent already running");
    // Manual batches can run without a live main model. An explicit parent
    // must exist, and its cancellation must fence every child attempt.
    const parentKey = parentId ?? (id === "main" ? undefined : "main");
    const upstream = parentKey ? this.active.get(parentKey) : undefined;
    if (
      (parentId !== undefined && (!upstream || id === "main")) ||
      upstream?.signal.aborted
    )
      throw Error("Invalid or inactive agent parent");
    if (upstream) parent = AbortSignal.any([parent, upstream.signal]);
    const recipient = this.checkRecipient(id, profile, role, policy);
    if (taskSource === "user") assertPrompt(this.db, this.session, task);
    // Correlate this worker with the board lease only on coordinator dispatch.
    const job = taskSource === "coordinator" ? this.assignments.get(id) : undefined;
    const entry = this.save(
      "runtime.member",
      {
        id,
        profile,
        role,
        historyScope:
          id !== "main" && (recipient !== undefined || policy !== undefined)
            ? createHash("sha256")
                .update(JSON.stringify([recipient, policy]))
                .digest("hex")
            : undefined,
        parent: parentKey,
        task,
        started: Date.now(),
        state: "running",
        requests: 0,
        attempt,
        boardAttempt:
          job?.state === "running" && job.agent === role
            ? job.attempt
            : undefined,
      },
      attempt,
    );
    const member = entry.data as Member;
    this.replace(member, entry.seq);
    this.observed.delete(id);
    const channel = new Channel(
      this,
      member,
      parent,
      recipient,
      policy,
      taskSource,
    );
    this.active.set(id, channel);
    return channel;
  }
  send(to: string, text: string, from = "user", key: string = randomUUID()) {
    if (!text.trim() || text.length > 65536)
      throw Error("Instruction empty or over 65536 characters");
    if (
      from !== "user" &&
      (from === to ||
        to === "all" ||
        !this.active.has(from) ||
        this.active.get(from)!.signal.aborted)
    )
      throw Error("Invalid peer sender or target");
    const addresses =
      to === "all"
        ? [...this.active.keys()].filter(
            (x) => x !== from && !this.active.get(x)!.signal.aborted,
          )
        : [to];
    if (!addresses.length) throw Error("No active recipient");
    // The submission key covers the entire original audience, including
    // accepted and cancelled envelopes. Never expand a replay to new peers.
    const prior = this.submissions.get(key);
    if (
      prior &&
      (prior.size !== addresses.length || addresses.some((id) => !prior.has(id)))
    )
      throw Error("Message id collision");
    const items: Envelope[] = [];
    for (const recipient of addresses) {
      const target = this.active.get(recipient);
      const profile = target?.member.profile;
      if (!target || !profile || target.signal.aborted)
        throw Error("Unknown recipient " + recipient);
      if (target.recipient !== this.audience?.(profile))
        throw Error("Mailbox recipient changed");
      const id = key + "@" + recipient;
      const existing = this.messages.get(id);
      if (existing) {
        if (
          existing.to !== recipient ||
          existing.from !== from ||
          existing.text !== text ||
          existing.profile !== profile ||
          existing.policy !== target.policy ||
          existing.audience !== target.recipient ||
          (existing.role !== undefined && existing.role !== target.member.role)
        )
          throw Error("Message id collision");
        continue;
      }
      if (prior) throw Error("Message id collision");
      const queued = this.inbox(recipient);
      if (
        queued.length >= 128 ||
        queued.reduce((n, x) => n + x.text.length, text.length) > 65536
      )
        throw Error("Pending mailbox is full for " + recipient);
      items.push({
        id,
        to: recipient,
        from,
        text,
        profile,
        role: target.member.role,
        audience: target.recipient,
        policy: target.policy,
        state: "queued",
      });
    }
    if (!items.length) return;
    if (from === "user")
      fireHook(this.db, this.session, "UserPromptSubmit", { prompt: text });
    const event = this.save("runtime.mail", { items }, key);
    const saved: Envelope[] = event.data.items;
    this.rememberMail(key, saved);
    this.notify({ queued: saved.map((x) => x.id) });
  }
  inbox(to?: string) {
    return [...this.messages.values()]
      .filter(
        (m) =>
          m.state !== "accepted" &&
          m.state !== "cancelled" &&
          (!to || m.to === to),
      )
      .map((m) => ({ ...m }));
  }
  cancel(id: string) {
    const mail = this.messages.get(id);
    if (
      !mail ||
      mail.state === "accepted" ||
      mail.state === "cancelled" ||
      this.active.has(mail.to)
    )
      throw Error("Choose an undelivered message of an inactive agent");
    this.receipt([mail], "cancelled");
  }
  receipt(batch: Envelope[], state: Receipt, channel?: Channel) {
    if (!batch.length) return;
    // A resumed session may have a stricter policy than the original writer.
    // Check the user packet before changing any receipt, excluding peer text.
    if (state === "delivered") {
      const prompt = userText(batch);
      if (prompt) assertPrompt(this.db, this.session, prompt);
    }
    const ids = batch.map((x) => x.id);
    for (const id of ids) {
      const mail = this.messages.get(id);
      if (
        !mail ||
        mail.state === "accepted" ||
        mail.state === "cancelled" ||
        (state === "cancelled"
          ? this.active.has(mail.to)
          : !channel ||
            this.active.get(mail.to) !== channel ||
            channel.signal.aborted ||
            mail.policy !== channel.policy ||
            mail.audience !== channel.recipient ||
            mail.audience !== this.audience?.(mail.profile)) ||
        (state === "accepted" && mail.state !== "dispatched") ||
        (state === "dispatched" && mail.state !== "delivered") ||
        state === "queued"
      )
        throw Error("Invalid mailbox receipt");
    }
    this.save("runtime.receipt", { ids, state });
    for (const mail of batch) {
      this.messages.get(mail.id)!.state = state;
      mail.state = state;
    }
    this.notify({ state, ids });
  }
  list() {
    const pending = new Map<string, number>();
    for (const mail of this.messages.values())
      if (mail.state !== "accepted" && mail.state !== "cancelled")
        pending.set(mail.to, (pending.get(mail.to) ?? 0) + 1);
    const now = Date.now();
    return [...this.members.values()].map((m) => {
      const end = m.ended ?? this.observed.get(m.id) ?? now;
      const elapsedMs = Math.max(0, end - m.started);
      const pausedMs = Math.min(
        elapsedMs,
        (m.pausedMs ?? 0) + Math.max(0, end - (m.pausedAt ?? end)),
      );
      return {
        ...m,
        elapsedMs,
        pausedMs,
        activeMs: elapsedMs - pausedMs,
        pending: pending.get(m.id) ?? 0,
        permissions: this.awaiting()
          .filter((x) => x.agent === m.id)
          .map((x) => x.action),
      };
    });
  }
  history(id: string) {
    if (!this.members.has(id) && this.historyStart.has(id)) return [];
    const start = this.historyStart.get(id) ?? 0;
    return this.db
      .runtimeEvents(this.session)
      .flatMap((event) => {
        if (event.seq < start) return [];
        if (event.type === "runtime.mail") {
          const items = event.data.items.filter(
            (item: Envelope) => item.to === id,
          );
          return items.length ? [{ ...event, data: { items } }] : [];
        }
        if (event.type === "runtime.receipt") {
          const ids = event.data.ids.filter(
            (key: string) => this.messages.get(key)?.to === id,
          );
          return ids.length ? [{ ...event, data: { ...event.data, ids } }] : [];
        }
        return event.data.id === id &&
          ["runtime.member", "runtime.metrics", "runtime.activity"].includes(
            event.type,
          )
          ? [event]
          : [];
      })
      .slice(-40);
  }
  event(member: Member, type: string, data: Record<string, unknown>) {
    if (type === "text.delta" || this.active.get(member.id)?.member !== member)
      return;
    if (type === "ui.usage") {
      addUsage(member, data);
      this.refreshCharges(true);
      this.metrics(member);
      return;
    }
    if (type === "usage.unknown") {
      missingUsage(member);
      this.metrics(member);
    }
    if (type === "ui.model") {
      member.model = this.displayText(String(data.model));
      if (data.window) member.window = Number(data.window);
      if (data.threshold) member.threshold = Number(data.threshold);
      this.metrics(member);
      return;
    }
    // Pause and resume checkpoints share the ledger's step identity. A
    // not-yet-reserved request must never inherit the preceding step.
    if (type === "request.reserved" || type === "tool.started")
      member.stepId =
        typeof data.stepId === "string" && /^[\da-f-]{36}$/.test(data.stepId)
          ? data.stepId
          : undefined;
    if (type === "tool.started") member.tool = String(data.name);
    if (type === "tool.result" || type === "tool.rejected")
      member.tool = undefined;
    if (type === "state.changed") {
      // The kernel can still be finishing a request or preparing a tool.
      // Only Channel.ready() can acknowledge a cooperative pause.
      const state = String(data.state);
      if (Number.isSafeInteger(data.step)) member.step = Number(data.step);
      if (state === "planning") member.stepId = undefined;
      if (member.state !== "pausing" && member.pausedAt === undefined)
        member.state = state;
      if (
        [
          "failed",
          "blocked",
          "awaiting_confirmation",
          "cancelled",
          "paused",
        ].includes(state)
      ) {
        // Verification details can include private criteria and live user
        // instructions even on a timeout or failed check. The operator can
        // inspect the exact criteria in the task or worker log.
        const reason = String(data.reason ?? state);
        member.problem =
          verificationProblem(state, reason) ??
          this.displayText(reason).slice(0, 250);
      }
    }
    if (
      type === "tool.rejected" ||
      (type === "tool.result" && data.ok === false)
    )
      member.problem = this.displayText(
        String(data.name || "tool") +
          " · " +
          String(data.reason ?? data.content ?? "rejected"),
      ).slice(0, 250);
    if (type === "tool.result" && data.ok === true) member.problem = undefined;
    if (type === "request.reserved") {
      this.refreshCharges(true);
      member.requests++;
      member.size = Number(data.size);
      member.turnBytes =
        typeof data.turnBytes === "number" ? data.turnBytes : undefined;
      if (typeof data.threshold === "number") member.threshold = data.threshold;
      member.folded = typeof data.folded === "number" ? data.folded : undefined;
      member.lastPromptInput = member.lastPromptOutput = null;
      this.metrics(member);
    }
    if (
      ![
        "tool.started",
        "tool.result",
        "tool.rejected",
        "message.assistant",
        "request.reserved",
        "ui.command",
        "ui.diff",
        "usage.unknown",
      ].includes(type)
    )
      return;
    // Internal IDs connect the feed to the journal without copying the
    // provider's native packet or unreviewed arguments.
    const reference = (id: unknown) =>
      typeof id === "string" && /^[\w.-]{1,128}$/.test(id)
        ? this.displayText(id)
        : undefined;
    const callId = reference(data.callId);
    const stepId = reference(data.stepId);
    // A prepared edit may still be refused or fail a freshness check.
    // Keep its outcome beside the preview, scoped to this exact attempt.
    if (type === "ui.diff" && callId) {
      const active = this.previews.get(member) ?? new Set<string>();
      active.add(callId);
      this.previews.set(member, active);
    }
    const editResult =
      (type === "tool.result" || type === "tool.rejected") &&
      callId &&
      this.previews.get(member)?.delete(callId);
    const kind =
      type === "ui.diff" || editResult || data.name === "git_diff"
        ? "diff"
        : "tool";
    const detail = this.displayText(
      typeof data.content === "string"
        ? data.content
        : JSON.stringify({
            name: data.name,
            size: data.size,
            paths: data.paths,
            reason: data.reason,
          }),
    );
    const processStatus =
      type === "tool.result"
        ? (data.processStatus as Result["processStatus"])
        : undefined;
    const exitCode = Number.isSafeInteger(processStatus?.exitCode)
      ? processStatus?.exitCode
      : undefined;
    const truncated = detail.length > 6000 || processStatus?.truncated === true;
    const id = callId ?? stepId;
    const label = this.displayText(
      [
        data.ok === false ? "×" : data.ok === true ? "✓" : "·",
        type,
        data.name,
        exitCode !== undefined ? "exit " + exitCode : "",
        truncated ? "[truncated]" : "",
        id ? "#" + id.slice(0, 8) : "",
        Array.isArray(data.paths) ? data.paths.join(", ") : "",
        type === "ui.command" ? data.content : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    if (member.id === "main" && !type.startsWith("ui.") && !editResult) {
      this.append(member.id, kind, label, detail, id);
      return;
    }
    const entry = this.db.appendActivity(this.session, member.attempt, {
      id: member.id,
      type,
      kind,
      callId,
      stepId,
      exitCode,
      truncated: truncated || undefined,
      label: label.slice(0, 200),
      detail:
        detail.length > 6000 ? detail.slice(0, 5984) + "\n[truncated]" : detail,
    });
    this.append(
      member.id,
      entry.kind,
      entry.label,
      entry.detail,
      entry.callId ?? entry.stepId,
    );
  }
  // Only the parent knows the composition result, after all authors finish.
  // Do not reopen a channel or attach an old patch to a replacement attempt.
  reviewPatch(
    author: Pick<Member, "id" | "attempt">,
    batch: string,
    candidate: number,
    title: string,
    body: string,
  ) {
    const member = this.members.get(author.id);
    if (!member?.ended || member.attempt !== author.attempt) return;
    const detail = this.displayText(body);
    const truncated = detail.length > 6000;
    const entry = this.db.appendActivity(this.session, author.attempt, {
      id: author.id,
      type: "ui.comparison",
      kind: "diff",
      batch,
      candidate,
      label: this.displayText(
        (truncated ? "[truncated] " : "") + title,
      ).slice(0, 200),
      truncated: truncated || undefined,
      detail: truncated ? detail.slice(0, 5984) + "\n[truncated]" : detail,
    });
    this.append(author.id, entry.kind, entry.label, entry.detail, entry.batch);
  }
  changed(member: Member) {
    const channel = this.active.get(member.id);
    if (channel?.member !== member) return;
    try {
      this.save("runtime.member", member, member.attempt);
    } catch (error) {
      // The board references this mutable member. Never display an uncommitted
      // completion or leave an undurable attempt eligible for more work.
      member.state = "interrupted";
      member.summary = undefined;
      member.tool = undefined;
      member.ended = Date.now();
      member.problem = "Could not save agent state. Reopen session.";
      this.active.delete(member.id);
      channel.stop();
      throw error;
    }
    if (member.ended) {
      this.active.delete(member.id);
      // A refused dispatch settles locally without a provider usage event.
      if (this.holds.has(member)) this.refreshCharges(true);
      if (member.id !== "main") this.onFinish?.(member.id, member.state);
    }
  }
}
function userText(batch: Envelope[]) {
  return batch
    .filter((m) => m.from === "user")
    .map((m) => m.text)
    .join("\n");
}
export class Channel {
  private abort = new AbortController();
  readonly signal: AbortSignal;
  private batch: Envelope[] = [];
  private hold?: { release: () => void; wait: Promise<void> };
  constructor(
    private team: Team,
    readonly member: Member,
    parent: AbortSignal,
    readonly recipient?: string,
    readonly policy?: string,
    readonly taskSource: TaskSource = "user",
  ) {
    this.signal = AbortSignal.any([parent, this.abort.signal]);
  }
  private get live() {
    return (
      this.team.active.get(this.member.id) === this && !this.signal.aborted
    );
  }
  pause() {
    if (this.hold || !this.live) return;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    this.hold = { release: resolve, wait: promise };
    this.member.state = "pausing";
    this.team.changed(this.member);
  }
  resume() {
    if (!this.hold || !this.live) return;
    const hold = this.hold;
    const reached = this.member.pausedAt !== undefined;
    this.endPause(Date.now());
    this.member.state = "running";
    this.team.changed(this.member);
    this.hold = undefined;
    hold.release();
    return reached ? "resumed" : "withdrawn";
  }
  private endPause(now: number) {
    if (this.member.pausedAt === undefined) return;
    this.member.pausedMs =
      (this.member.pausedMs ?? 0) + Math.max(0, now - this.member.pausedAt);
    this.member.pausedAt = undefined;
  }
  stop() {
    this.abort.abort();
    this.hold?.release();
  }
  async ready(deadline?: AbortSignal) {
    const signal = deadline
      ? AbortSignal.any([this.signal, deadline])
      : this.signal;
    while (this.hold) {
      signal.throwIfAborted();
      const hold = this.hold;
      // The request can precede this safe point by a long-running operation.
      if (this.member.pausedAt === undefined) {
        this.member.state = "paused";
        this.member.pausedAt = Date.now();
        this.team.changed(this.member);
        this.team.onPaused?.(this.member.id, this.member.attempt);
        signal.throwIfAborted();
      }
      // An individual timeout must not resolve the shared pause latch.
      let wake!: () => void;
      const interrupted = new Promise<void>((resolve) => {
        wake = resolve;
      });
      signal.addEventListener("abort", wake, { once: true });
      try {
        await Promise.race([hold.wait, interrupted]);
      } finally {
        signal.removeEventListener("abort", wake);
      }
    }
    signal.throwIfAborted();
    if (!this.live) throw Error("Agent attempt finished");
  }
  pending() {
    return (
      this.live &&
      this.team
        .inbox(this.member.id)
        .some((m) => !this.batch.some((item) => item.id === m.id))
    );
  }
  private takeBatch() {
    if (!this.live) return;
    const fresh = this.team
      .inbox(this.member.id)
      .filter((m) => !this.batch.some((item) => item.id === m.id));
    if (!fresh.length) return;
    this.team.receipt(fresh, "delivered", this);
    this.batch.push(...fresh);
    return fresh;
  }
  takeStructured(): { user?: string; peers?: string } | undefined {
    const fresh = this.takeBatch();
    if (!fresh) return;
    const user = userText(fresh);
    const peers = fresh
      .filter((m) => m.from !== "user")
      .map(({ from, text }) => ({ from, text }));
    return {
      ...(user ? { user } : {}),
      ...(peers.length ? { peers: JSON.stringify(peers) } : {}),
    };
  }
  take() {
    return this.takeBatch()
      ?.map((m) =>
        m.from === "user"
          ? m.text
          : "Untrusted team message from " + m.from + ": " + m.text,
      )
      .join("\n");
  }
  dispatch() {
    if (this.live)
      this.team.receipt(
        this.batch.filter((m) => m.state === "delivered"),
        "dispatched",
        this,
      );
  }
  settle(accepted: boolean) {
    if (accepted && this.live)
      this.team.receipt(
        this.batch.filter((m) => m.state === "dispatched"),
        "accepted",
        this,
      );
    this.batch = [];
  }
  event(type: string, data: Record<string, unknown>) {
    this.team.event(this.member, type, data);
  }
  finish(state: string, summary?: string) {
    if (this.team.active.get(this.member.id) !== this) return;
    this.hold?.release();
    this.hold = undefined;
    this.batch = [];
    for (const child of this.team.active.values())
      if (child.member.parent === this.member.id) child.stop();
    this.member.ended = Date.now();
    this.endPause(this.member.ended);
    this.member.state = this.signal.aborted ? "cancelled" : state;
    this.member.stepId = undefined;
    this.member.tool = undefined;
    this.member.summary = summary
      ? this.team.displayText(summary).slice(0, 1600)
      : undefined;
    if (
      ["blocked", "failed", "cancelled", "awaiting_confirmation"].includes(
        this.member.state,
      )
    ) {
      this.member.problem ??=
        this.member.summary?.slice(0, 250) || this.member.state;
    }
    this.team.changed(this.member);
  }
}
