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
  private messages = new Map<string, Envelope>();
  private members = new Map<string, Member>();
  readonly active = new Map<string, Channel>();
  focus = "main";
  constructor(
    private db: Store,
    private session: string,
    private notify: Notify = () => {},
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
    if (type === "tool.started") member.tool = String(data.name);
    if (type === "tool.result") member.tool = undefined;
    if (type === "state.changed") member.state = String(data.state);
    if (type === "request.reserved") {
      member.requests++;
      member.size = Number(data.size);
    }
    if (
      member.role !== "main" &&
      [
        "tool.started",
        "tool.result",
        "tool.rejected",
        "message.assistant",
        "request.reserved",
      ].includes(type)
    ) {
      this.db.append(
        this.session,
        "runtime.activity",
        { id: member.id, type, detail: JSON.stringify(data).slice(0, 6000) },
        member.attempt,
      );
    }
  }
  changed(member: Member) {
    this.db.append(this.session, "runtime.member", member, member.attempt);
    if (member.ended) this.active.delete(member.id);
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
    this.member.summary = summary?.slice(0, 1600);
    this.team.changed(this.member);
  }
}
