import width from "string-width";
import { fit, line, sanitize } from "./input.js";

export type Entry = { seq: number; label: string; body: string; kind: string };
export type BoardMember = {
  id: string;
  attempt?: string;
  parent?: string;
  profile: string;
  role: string;
  task: string;
  model?: string;
  active: boolean;
  state: string;
  tool?: string;
  elapsedMs: number;
  activeMs?: number;
  pausedMs?: number;
  requests: number;
  pending: number;
  permissions?: string[];
  problem?: string;
  summary?: string;
  input?: number;
  lastPromptInput?: number | null;
  cached?: number | null;
  cacheWrite?: number | null;
  reasoning?: number | null;
  output?: number;
  costMicros?: number;
  currency?: string;
  unknownUsage?: boolean;
  size?: number;
  window?: number;
  threshold?: number;
  events: Entry[];
};
export type Board = {
  members: BoardMember[];
  target: string;
  decisions?: { agent: string; action: string }[];
};
type Cursor = {
  attempt?: string;
  selected?: Entry;
  expanded?: number;
  offset: number;
  move: number;
};
function time(ms: number) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function wrap(text: string, columns: number, max = 6001) {
  const out: { text: string; start: number }[] = [];
  let start = 0;
  for (let row of sanitize(text).split("\n")) {
    if (out.length >= max) break;
    do {
      const next = fit(row, columns);
      out.push({ text: next, start });
      start += next.length;
      if (!next || out.length >= max) break;
      row = row.slice(next.length);
    } while (row);
    start++;
  }
  return out;
}
export function usageLabel(
  m: Pick<
    BoardMember,
    "input" | "output" | "costMicros" | "currency" | "unknownUsage"
  >,
) {
  const tokens = m.input === undefined ? "?" : m.input + "↑ " + m.output + "↓";
  const cost =
    m.costMicros === undefined
      ? "?"
      : "≈" + (m.costMicros / 1000000).toFixed(6) + " " + (m.currency ?? "");
  return tokens + " · " + cost + (m.unknownUsage ? " + ?" : "");
}
export function contextLabel(
  m: Pick<BoardMember, "size" | "window" | "threshold">,
) {
  if (m.size === undefined) return "?";
  const used = m.size + " B";
  if (!m.window) return used;
  return (
    used +
    " (~max) / " +
    m.window +
    " tok · " +
    (m.threshold ? Math.max(0, m.threshold - m.size) + " B → compact" : "?")
  );
}
export class Dashboard {
  private id?: string;
  private panel: "team" | "feed" | "diff" = "team";
  private cursors = new Map<string, Cursor>();
  private layout?: {
    entry: Entry;
    columns: number;
    rows: ReturnType<typeof wrap>;
  };
  composing = false;
  private index(s: Board) {
    let index = s.members.findIndex((m) => m.id === (this.id ?? s.target));
    if (index < 0) index = 0;
    if (s.members[index]) this.id = s.members[index].id;
    return index;
  }
  private cursor(member: BoardMember) {
    const key = this.id + "/" + this.panel;
    let c = this.cursors.get(key);
    if (!c || c.attempt !== member.attempt)
      c = { offset: 0, move: 0, attempt: member.attempt };
    this.cursors.delete(key);
    this.cursors.set(key, c);
    if (this.cursors.size > 80)
      this.cursors.delete(this.cursors.keys().next().value!);
    return c;
  }
  private entries(member: BoardMember, cursor: Cursor) {
    const entries =
      this.panel === "diff"
        ? member.events.filter((e) => e.kind === "diff")
        : member.events;
    // Keep exactly one selected entry when the live window advances past it.
    const pinned = cursor.selected;
    return pinned && !entries.some((e) => e.seq === pinned.seq)
      ? [pinned, ...entries]
      : entries;
  }
  follow() {
    this.cursors.delete(this.id + "/" + this.panel);
    this.layout = undefined;
  }
  key(key: string, s: Board) {
    const i = this.index(s),
      m = s.members[i];
    if (!m) return key === "escape" ? "close" : undefined;
    if (key === "tab") {
      this.composing = false;
      this.panel =
        this.panel === "team"
          ? "feed"
          : this.panel === "feed"
            ? "diff"
            : "team";
      return;
    }
    if (key === "escape") {
      if (this.composing) this.composing = false;
      else if (this.panel !== "team") this.panel = "team";
      else return "close";
      return;
    }
    const direction = key === "up" || key === "pageup" ? -1 : 1;
    if (this.panel === "team") {
      if (key === "enter") {
        if (
          m.active ||
          (m.id === "main" && s.members.every((a) => !a.active))
        ) {
          this.composing = true;
          return m.id;
        }
        this.panel = "feed";
        return;
      }
      if (key === "right") {
        this.panel = "feed";
        return;
      }
      this.id =
        s.members[
          key === "home"
            ? 0
            : key === "end"
              ? s.members.length - 1
              : Math.max(0, Math.min(s.members.length - 1, i + direction))
        ]?.id;
      return;
    }
    const c = this.cursor(m),
      events = this.entries(m, c);
    if (!events.length) return;
    const pos = events.findIndex((e) => e.seq === c.selected?.seq);
    const idx =
      pos < 0 ? (c.selected === undefined ? events.length - 1 : 0) : pos;
    if (key === "end") {
      this.follow();
      return;
    }
    if (c.expanded !== undefined && pos < 0) {
      c.expanded = undefined;
      c.offset = 0;
    }
    if (key === "enter" || key === "right" || key === "left") {
      c.selected = events[idx];
      c.offset = 0;
      c.move = 0;
      c.expanded =
        key === "left" || (key === "enter" && c.expanded === c.selected.seq)
          ? undefined
          : c.selected.seq;
    } else if (c.expanded !== undefined && key !== "home") {
      c.move += direction * (key.startsWith("page") ? 6 : 1);
    } else {
      c.selected =
        events[
          key === "home"
            ? 0
            : Math.min(
                events.length - 1,
                Math.max(0, idx + direction * (key.startsWith("page") ? 6 : 1)),
              )
        ];
      c.offset = 0;
      c.move = 0;
      c.expanded = undefined;
    }
  }
  rows(s: Board, columns: number, capacity: number, lang: "ru" | "en" = "ru") {
    const en = lang === "en";
    if (capacity <= 0) return [];
    const i = this.index(s),
      m = s.members[i],
      wide = columns >= 119 && capacity >= 22;
    const left = wide ? Math.min(56, Math.floor(columns * 0.4)) : 0;
    const right = wide ? columns - left - 3 : columns;
    const active = s.members.filter((x) => x.active).length;
    const title =
      (en ? "Team " : "Команда ") +
      active +
      "/" +
      s.members.length +
      " · " +
      (en ? "To " : "Адресат ") +
      s.target +
      " · " +
      (this.composing ? "✎" : this.panel) +
      (s.decisions?.length ? " · ?" + s.decisions.length : "") +
      " · F6";
    const hints = en
      ? "↑↓ select   Enter open   Tab team / events / diff   End follow   Esc back"
      : "↑↓ выбор   Enter открыть   Tab дерево / события / diff   End к концу   Esc назад";
    const size = Math.max(0, capacity - 2);
    const body: string[] = [];
    if (!m) body.push(en ? "No agents yet" : "Нет исполнителей");
    else {
      const tree = s.members.map((a, j) => {
        const parent = a.parent ?? (a.id === "main" ? "" : "main");
        const parents = new Set<string>();
        for (let id = parent; id && !parents.has(id) && parents.size < 8;) {
          parents.add(id);
          id = s.members.find((p) => p.id === id)?.parent ?? "";
        }
        const prefix = parent
          ? "  ".repeat(Math.max(0, parents.size - 1)) +
            (s.members[j + 1]?.parent === parent ? "├ " : "└ ")
          : "◆ ";
        return (
          (i === j ? "› " : "  ") +
          prefix +
          a.id +
          " " +
          a.role +
          " · " +
          a.state +
          (a.tool ? " " + a.tool : "") +
          " " +
          time(a.elapsedMs) +
          (a.pending ? " ✉" + a.pending : "") +
          (a.permissions?.length ? " ?" + a.permissions.length : "") +
          (a.problem ? " !" : "")
        );
      });
      const meta = [
        m.id +
          " · " +
          m.profile +
          " / " +
          (m.model ?? "?") +
          " · " +
          m.state +
          " " +
          time(m.elapsedMs),
        ...(m.pausedMs && m.activeMs !== undefined
          ? [
              (en ? "Active " : "Работа ") +
                time(m.activeMs) +
                (en ? " · Paused " : " · Пауза ") +
                time(m.pausedMs),
            ]
          : []),
        ...(m.permissions ?? []).map(
          (x) => (en ? "Approval " : "Разрешение ") + x,
        ),
        ...(m.problem ? ["! " + m.problem] : []),
        (en ? "Task " : "Задача ") + m.task,
        (m.tool ?? "—") + " · " + m.requests + " API · " + usageLabel(m),
        ...(m.input !== undefined || m.unknownUsage
          ? [
              (en ? "Cache " : "Кэш ") +
                (m.cached ?? "?") +
                (en ? " · write " : " · запись ") +
                (m.cacheWrite ?? "?") +
                (en ? " · reasoning " : " · рассуждения ") +
                (m.reasoning ?? "?"),
            ]
          : []),
        ...(m.lastPromptInput != null && m.window
          ? [
              (en ? "Last input " : "Последний ввод ") +
                m.lastPromptInput +
                " / " +
                m.window +
                " tok · " +
                Math.max(
                  0,
                  Math.floor((100 * (m.window - m.lastPromptInput)) / m.window),
                ) +
                (en ? "% left before output" : "% до ответа"),
            ]
          : []),
        (en ? "Input bound " : "Предел ввода ") + contextLabel(m),
        ...(m.summary ? [m.summary] : []),
      ];
      const start = Math.max(
        0,
        i - Math.floor((wide ? size : Math.max(1, size - meta.length)) / 2),
      );
      let detail: string[] = [];
      if (this.panel === "team") {
        if (!wide)
          detail.push(
            ...tree.slice(start, start + Math.max(1, size - meta.length)),
          );
        detail.push(...meta);
        const latest = m.events.slice(-Math.max(1, size - detail.length));
        for (const entry of latest) detail.push("· " + entry.label);
      } else {
        const c = this.cursor(m),
          entries = this.entries(m, c);
        const selected = entries.findIndex((e) => e.seq === c.selected?.seq);
        const n =
          selected < 0
            ? c.selected === undefined
              ? entries.length - 1
              : 0
            : selected;
        const event = entries[n];
        const pending = entries.length - 1 - n;
        detail.push(
          m.id +
            " · " +
            this.panel +
            "  " +
            (n + 1) +
            "/" +
            entries.length +
            (pending ? " · +" + pending : ""),
        );
        if (!event) detail.push(en ? "No activity" : "Пока нет событий");
        else if (c.expanded === event.seq) {
          if (this.layout?.entry !== event || this.layout.columns !== right)
            this.layout = {
              entry: event,
              columns: right,
              rows: wrap(event.body, right),
            };
          const rows = this.layout.rows;
          // Persist a text position, not a row number in one viewport width.
          const line = rows.findLastIndex((row) => row.start <= c.offset);
          const top = Math.min(
            Math.max(0, line + c.move),
            Math.max(0, rows.length - Math.max(1, size - 2)),
          );
          if (c.move) c.offset = rows[top].start;
          c.move = 0;
          detail.push(
            "− " + event.label,
            ...rows
              .slice(top, top + Math.max(0, size - 2))
              .map((row) => row.text),
          );
        } else {
          const offset = Math.max(0, n - size + 2);
          for (const [j, entry] of entries
            .slice(offset, offset + size - 1)
            .entries())
            detail.push((j + offset === n ? "› " : "  ") + entry.label);
        }
      }
      for (let row = 0; row < size; row++) {
        const l = wide ? fit(tree[row + start] ?? "", left) : "";
        const prefix = wide ? l + " ".repeat(left - width(l)) + " │ " : "";
        body.push(prefix + (detail[row] ?? ""));
      }
    }
    return [title, ...body, hints]
      .slice(0, capacity)
      .map((row) => fit(line(row), columns));
  }
}
