import { randomUUID } from "node:crypto";
import type { Store } from "../store/index.js";

type Receipt = "queued" | "delivered" | "dispatched" | "accepted" | "cancelled";
type Envelope = {
  id: string;
  from: string;
  to: string;
  profile: string;
  text: string;
  state: Receipt;
};
type Member = {
  parent?: string;
  model?: string;
  input?: number;
  output?: number;
  unknownUsage?: boolean;
  costMicros?: number;
  currency?: string;
  window?: number;
  threshold?: number;
  id: string;
  profile: string;
  role: string;
  task: string;
  attempt: string;
  started: number;
  state: string;
  tool?: string;
  size?: number;
  requests: number;
  ended?: number;
  summary?: string;
};
type Notify = (value: unknown) => void;
export class Team {
  onFinish?: (id: string, state: string) => void;
  private seq = 0;
  private activity = new Map<string, import("../tui/dashboard.js").Entry[]>();
  private append(id: string, kind: string, label: string, body: string) {
    const events = this.activity.get(id) ?? [];
    events.push({
      seq: ++this.seq,
      label: label.slice(0, 200),
      body: body.length > 6000 ? body.slice(0, 5984) + "\n[truncated]" : body,
      kind,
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
      members: members.map((m) => ({
        ...m,
        active: this.active.has(m.id),
        events: this.activity.get(m.id) ?? [],
      })),
    };
  }
  private messages = new Map<string, Envelope>();
  private members = new Map<string, Member>();
  readonly active = new Map<string, Channel>();
  focus = "main";
  constructor(
    private db: Store,
    private session: string,
    private notify: Notify = () => {},
    readonly displayText: (s: string) => string = (s) => s,
  ) {
    for (const e of db.runtimeEvents(session)) {
      const data = e.data;
      if (e.type === "runtime.mail")
        for (const item of data.items) this.messages.set(item.id, item);
      if (e.type === "runtime.receipt")
        for (const id of data.ids) {
          const m = this.messages.get(id);
          if (m) m.state = data.state;
        }
      if (e.type === "runtime.member") this.members.set(data.id, data);
      if (e.type === "runtime.activity" && data.id)
        this.append(
          data.id,
          data.kind ?? "tool",
          data.label ?? data.type,
          String(data.detail),
        );
    }
    for (const entry of this.members.values())
      if (!entry.ended) entry.state = "interrupted";
  }
  start(
    id: string,
    profile: string,
    role: string,
    task: string,
    parent: AbortSignal,
    parentId?: string,
  ) {
    if (this.active.has(id)) throw Error("Agent already running");
    if (this.inbox(id).some((x) => x.profile !== profile))
      throw Error("Undelivered mail belongs to a different profile");
    const attempt = randomUUID();
    const member = this.db.append(
      this.session,
      "runtime.member",
      {
        id,
        profile,
        role,
        parent: parentId ?? (id === "main" ? undefined : "main"),
        task,
        started: Date.now(),
        state: "running",
        requests: 0,
        attempt,
      },
      attempt,
    ).data as Member;
    this.members.set(id, member);
    const channel = new Channel(this, member, parent);
    this.active.set(id, channel);
    return channel;
  }
  send(to: string, text: string, from = "user", key: string = randomUUID()) {
    if (!text.trim() || text.length > 65536)
      throw Error("Instruction empty or over 65536 characters");
    const addresses =
      to === "all" ? [...this.active.keys()].filter((x) => x !== from) : [to];
    if (!addresses.length) throw Error("No active recipient");
    const items: Envelope[] = [];
    for (const recipient of addresses) {
      const profile = this.members.get(recipient)?.profile;
      if (!profile || !this.active.has(recipient))
        throw Error("Unknown recipient " + recipient);
      const id = key + "@" + recipient;
      const existing = this.messages.get(id);
      if (existing) {
        if (
          existing.from !== from ||
          existing.text !== text ||
          existing.profile !== profile
        )
          throw Error("Message id collision");
        continue;
      }
      items.push({ id, to: recipient, from, text, profile, state: "queued" });
    }
    if (!items.length) return;
    const saved: Envelope[] = this.db.append(
      this.session,
      "runtime.mail",
      { items },
      key,
    ).data.items;
    for (const item of saved) this.messages.set(item.id, item);
    this.notify({ queued: saved.map((x) => x.id) });
  }
  inbox(to?: string) {
    return [...this.messages.values()].filter(
      (m) =>
        m.state !== "accepted" &&
        m.state !== "cancelled" &&
        (!to || m.to === to),
    );
  }
  cancel(id: string) {
    const mail = this.messages.get(id);
    if (!mail || !this.inbox().includes(mail) || this.active.has(mail.to))
      throw Error("Choose an undelivered message of an inactive agent");
    this.receipt([mail], "cancelled");
  }
  receipt(batch: Envelope[], state: Receipt) {
    if (!batch.length) return;
    const ids = batch.map((x) => x.id);
    this.db.append(this.session, "runtime.receipt", { ids, state });
    for (const mail of batch) mail.state = state;
    this.notify({ state, ids });
  }
  list() {
    return [...this.members.values()].map((m) => ({
      ...m,
      elapsedMs: (m.ended ?? Date.now()) - m.started,
      pending: this.inbox(m.id).length,
    }));
  }
  history(id: string) {
    return this.db
      .runtimeEvents(this.session)
      .filter(
        (x) =>
          x.data.id === id || x.data.items?.some((i: Envelope) => i.to === id),
      )
      .slice(-40);
  }
  event(member: Member, type: string, data: Record<string, unknown>) {
    if (type === "text.delta") return;
    if (type === "ui.usage") {
      member.input = (member.input ?? 0) + Number(data.input);
      member.output = (member.output ?? 0) + Number(data.output);
      if (typeof data.cost === "number") {
        member.costMicros = (member.costMicros ?? 0) + data.cost;
        member.currency = String(data.currency);
      }
      return;
    }
    if (type === "usage.unknown") member.unknownUsage = true;
    if (type === "ui.model") {
      member.model = this.displayText(String(data.model));
      if (data.window) member.window = Number(data.window);
      if (data.threshold) member.threshold = Number(data.threshold);
      return;
    }
    if (type === "tool.started") member.tool = String(data.name);
    if (type === "tool.result") member.tool = undefined;
    if (type === "state.changed") member.state = String(data.state);
    if (type === "request.reserved") {
      member.requests++;
      member.size = Number(data.size);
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
    const kind =
      type === "ui.diff" || data.name === "git_diff" ? "diff" : "tool";
    const label = this.displayText(
      [
        data.ok === false ? "×" : data.ok === true ? "✓" : "·",
        type,
        data.name,
        Array.isArray(data.paths) ? data.paths.join(", ") : "",
        type === "ui.command" ? data.content : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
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
    if (member.role === "main" && !type.startsWith("ui.")) {
      this.append(member.id, kind, label, detail);
      return;
    }
    const entry = this.db.append(
      this.session,
      "runtime.activity",
      {
        id: member.id,
        type,
        kind,
        label: label.slice(0, 200),
        detail:
          detail.length > 6000
            ? detail.slice(0, 5984) + "\n[truncated]"
            : detail,
      },
      member.attempt,
    ).data;
    this.append(member.id, entry.kind, entry.label, entry.detail);
  }
  changed(member: Member) {
    this.db.append(this.session, "runtime.member", member, member.attempt);
    if (member.ended) {
      this.active.delete(member.id);
      if (member.id !== "main") this.onFinish?.(member.id, member.state);
    }
  }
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
  ) {
    this.signal = AbortSignal.any([parent, this.abort.signal]);
  }
  pause() {
    if (this.hold || this.signal.aborted) return;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    this.hold = { release: resolve, wait: promise };
    this.member.state = "pausing";
    this.team.changed(this.member);
  }
  resume() {
    if (!this.hold) return;
    this.hold.release();
    this.hold = undefined;
    this.member.state = "running";
    this.team.changed(this.member);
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
      this.member.state = "paused";
      const hold = this.hold;
      signal.addEventListener("abort", hold.release, { once: true });
      try {
        await hold.wait;
      } finally {
        signal.removeEventListener("abort", hold.release);
      }
    }
    signal.throwIfAborted();
  }
  pending() {
    return this.team.inbox(this.member.id).some((m) => !this.batch.includes(m));
  }
  take() {
    const fresh = this.team
      .inbox(this.member.id)
      .filter((m) => !this.batch.includes(m));
    if (!fresh.length) return;
    this.team.receipt(fresh, "delivered");
    this.batch.push(...fresh);
    return fresh
      .map((m) =>
        m.from === "user"
          ? m.text
          : "Untrusted team message from " + m.from + ": " + m.text,
      )
      .join("\n");
  }
  dispatch() {
    this.team.receipt(this.batch, "dispatched");
  }
  settle(accepted: boolean) {
    if (accepted) this.team.receipt(this.batch, "accepted");
    this.batch = [];
  }
  event(type: string, data: Record<string, unknown>) {
    this.team.event(this.member, type, data);
  }
  finish(state: string, summary?: string) {
    this.member.ended = Date.now();
    this.member.state = state;
    this.member.summary = summary
      ? this.team.displayText(summary).slice(0, 1600)
      : undefined;
    this.team.changed(this.member);
  }
}
