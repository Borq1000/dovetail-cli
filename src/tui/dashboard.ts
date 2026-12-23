import width from "string-width";
import { fit, line, sanitize } from "./input.js";
import {
  requestContext,
  type ContextMetrics,
} from "../runtime/context-metrics.js";

export type Entry = {
  seq: number;
  label: string;
  body: string;
  kind: string;
  reference?: string;
};
export type BoardMember = ContextMetrics & {
  id: string;
  attempt?: string;
  step?: number;
  boardAttempt?: string;
  retry?: { key: string; exhausted: boolean };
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
  cached?: number | null;
  cacheWrite?: number | null;
  reasoning?: number | null;
  output?: number;
  costMicros?: number;
  currency?: string;
  holds?: { amount: number | null; currency?: string }[];
  unknownUsage?: boolean;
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
type TreeRow = {
  member: BoardMember;
  parent?: string;
  depth: number;
  last: boolean;
  branch: boolean;
};

// Activity changes reorder Board.members. Use the same preorder for drawing
// and for keys, including when a manual batch has no main channel.
function treeRows(members: BoardMember[], collapsed: Set<string>) {
  const sorted = [...members].sort((a, b) =>
    a.id === b.id
      ? 0
      : a.id === "main" || (b.id !== "main" && a.id < b.id)
        ? -1
        : 1,
  );
  const ids = new Set(sorted.map((m) => m.id));
  const children = new Map<string, BoardMember[]>();
  const roots: BoardMember[] = [];
  for (const m of sorted) {
    const parent = m.parent ?? "main";
    if (m.id === "main" || parent === m.id || !ids.has(parent)) roots.push(m);
    else {
      const group = children.get(parent) ?? [];
      group.push(m);
      children.set(parent, group);
    }
  }
  const out: TreeRow[] = [];
  const visited = new Set<string>();
  // Walk malformed cyclic components once after the roots. Visit folded
  // descendants too so they cannot reappear as synthetic roots.
  for (const root of [...roots, ...sorted]) {
    if (visited.has(root.id)) continue;
    const stack: {
      member: BoardMember;
      parent?: string;
      depth: number;
      last: boolean;
      hidden: boolean;
    }[] = [{ member: root, depth: 0, last: true, hidden: false }];
    while (stack.length) {
      const { member, parent, depth, last, hidden } = stack.pop()!;
      if (visited.has(member.id)) continue;
      visited.add(member.id);
      const group = (children.get(member.id) ?? []).filter(
        (child) => !visited.has(child.id),
      );
      if (!hidden)
        out.push({ member, parent, depth, last, branch: group.length > 0 });
      for (let j = group.length - 1; j >= 0; j--)
        stack.push({
          member: group[j],
          parent: member.id,
          depth: depth + 1,
          last: j === group.length - 1,
          hidden: hidden || collapsed.has(member.id),
        });
    }
  }
  return out;
}

function time(ms: number) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function wrap(text: string, columns: number, max = 6001) {
  const out: { text: string; start: number }[] = [];
  let start = 0,
    used = 0;
  const clean = sanitize(text);
  for (const { segment, index } of graphemes.segment(clean)) {
    const cells = width(segment);
    if (segment === "\n" || (used > 0 && used + cells > columns)) {
      out.push({ text: clean.slice(start, index), start });
      start = index + Number(segment === "\n");
      used = 0;
      if (out.length >= max) return [...out, { text: "[truncated]", start }];
    }
    if (segment !== "\n") used += cells;
  }
  out.push({ text: clean.slice(start), start });
  return out;
}

// Keep the owner receiving the answer first, even if an in-flight result
// review has overtaken queued requests. Only tool names belong in the list.
export function approvalRows(
  requests: NonNullable<Board["decisions"]>,
  owner: string | undefined,
  columns: number,
  capacity: number,
  lang: "ru" | "en" = "ru",
) {
  if (!requests.length || capacity < 1) return [];
  const heading =
    (lang === "en" ? "Approvals " : "Разрешения ") + requests.length;
  const current = requests.find((x) => x.agent === (owner ?? "main"));
  const queue = current
    ? [current, ...requests.filter((x) => x !== current)]
    : requests;
  const lines = queue.map(
    (item) =>
      (item === current ? "→ " : "  ") +
      line(item.agent) +
      " " +
      line(item.action),
  );
  if (capacity === 1) return [fit(heading + " · " + lines[0], columns)];
  const rows = [fit(heading, columns)];
  for (const text of lines) {
    for (const row of wrap(text, columns)) {
      if (rows.length >= capacity) return rows;
      rows.push(fit(row.text, columns));
    }
  }
  return rows;
}

function problemDetails(member: BoardMember, en: boolean) {
  const rows: string[] = [];
  if (member.attempt)
    rows.push((en ? "Attempt " : "Попытка ") + member.attempt);
  if (member.boardAttempt)
    rows.push(
      (en ? "Board attempt " : "Попытка задания ") + member.boardAttempt,
    );
  const inspect = ["/agent " + member.id + " log"];
  if (
    member.problem?.startsWith("Permission required:") ||
    member.problem?.startsWith("Denied by project rule ")
  )
    inspect.unshift("/approvals history");
  if (/^(?:Error: )?HTTP \d{3} /.test(member.problem ?? ""))
    inspect.unshift("/stats http");
  if (member.holds?.length) inspect.unshift("/cost");
  if (member.pending) inspect.unshift("/mail");
  rows.push((en ? "Check " : "Проверить ") + inspect.join(" · "));
  if (member.retry)
    rows.push(
      member.retry.exhausted
        ? en
          ? "Attempt limit reached · /board"
          : "Попытки исчерпаны · /board"
        : `/board retry ${member.retry.key} ${member.role} ` +
            (en
              ? "<feedback> · then /board run"
              : "<уточнение> · затем /board run"),
    );
  return rows;
}

function money(micros: number, currency?: string) {
  if (!Number.isSafeInteger(micros) || micros < 0) return "?";
  const digits = String(micros).padStart(7, "0");
  return (
    "≈" + digits.slice(0, -6) + "." + digits.slice(-6) + " " + (currency ?? "")
  );
}
export function usageLabel(
  m: Pick<
    BoardMember,
    "input" | "output" | "costMicros" | "currency" | "unknownUsage"
  >,
) {
  const missing = m.unknownUsage ? " + ?" : "";
  const tokens =
    m.input === undefined ? "?" : m.input + "↑ " + m.output + "↓" + missing;
  const cost =
    m.costMicros === undefined
      ? "?"
      : money(m.costMicros, m.currency) + missing;
  return tokens + " · " + cost;
}
export function contextLabel(m: ContextMetrics, short = false) {
  if (m.size === undefined) return "?";
  const c = requestContext(m);
  if (!c) return m.size + " B";
  const estimate = m.lastPromptInput == null ? "~" : "";
  const percent = estimate + c.usedPercent + "%";
  const left =
    c.compactInBytes === undefined
      ? "?"
      : (c.compactEstimated ? "~" : "") + c.compactInBytes;
  if (short) return percent + " " + left + "B→C";
  return (
    percent +
    " · " +
    estimate +
    c.usedTokens +
    " / " +
    c.windowTokens +
    " tok · " +
    left +
    " B → compact"
  );
}
export class Dashboard {
  private id?: string;
  private rendered?: Pick<BoardMember, "id" | "attempt">;
  private panel: "team" | "feed" | "diff" | "card" = "team";
  private collapsed = new Set<string>();
  private page = 6;
  private cursors = new Map<string, Cursor>();
  private layout?: {
    entry: Entry | string;
    columns: number;
    rows: ReturnType<typeof wrap>;
  };
  composing = false;
  private selection(s: Board) {
    const tree = treeRows(s.members, this.collapsed);
    let index = tree.findIndex(
      (row) => row.member.id === (this.id ?? s.target),
    );
    if (index < 0) index = 0;
    this.id = tree[index]?.member.id;
    return { tree, i: index, m: tree[index]?.member };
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
    const previous = this.id;
    const { tree, i, m } = this.selection(s);
    if (!m) return key === "escape" ? "close" : undefined;
    // A worker may have disappeared or restarted since the last paint.
    // Require a fresh Enter on the new identity before addressing it.
    if (
      key === "enter" &&
      ((previous && previous !== m.id) ||
        (this.rendered?.id === m.id && this.rendered.attempt !== m.attempt))
    )
      return;
    if (key === "tab") {
      this.composing = false;
      this.panel =
        this.panel === "team" || this.panel === "card"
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
        if (!this.collapsed.delete(m.id)) this.panel = "card";
        return;
      }
      if (key === "left") {
        if (tree[i].branch && !this.collapsed.has(m.id))
          this.collapsed.add(m.id);
        else this.id = tree[i].parent ?? m.id;
        return;
      }
      const delta = direction * (key.startsWith("page") ? this.page : 1);
      this.id =
        tree[
          key === "home"
            ? 0
            : key === "end"
              ? tree.length - 1
              : Math.max(0, Math.min(tree.length - 1, i + delta))
        ]?.member.id;
      return;
    }
    const c = this.cursor(m);
    if (this.panel === "card") {
      if (key === "left" || key === "enter") this.panel = "team";
      else if (key === "home" || key === "end") {
        c.offset = key === "home" ? 0 : Infinity;
        c.move = 0;
      } else if (key !== "right")
        c.move += direction * (key.startsWith("page") ? this.page : 1);
      return;
    }
    const events = this.entries(m, c);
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
      c.move += direction * (key.startsWith("page") ? this.page : 1);
    } else {
      c.selected =
        events[
          key === "home"
            ? 0
            : Math.min(
                events.length - 1,
                Math.max(
                  0,
                  idx + direction * (key.startsWith("page") ? this.page : 1),
                ),
              )
        ];
      c.offset = 0;
      c.move = 0;
      c.expanded = undefined;
    }
  }
  // Persist the source text position across width and height changes.
  private viewport(
    entry: Entry | string,
    columns: number,
    size: number,
    c: Cursor,
  ) {
    if (this.layout?.entry !== entry || this.layout.columns !== columns)
      this.layout = {
        entry,
        columns,
        rows: wrap(typeof entry === "string" ? entry : entry.body, columns),
      };
    const rows = this.layout.rows;
    const at = rows.findLastIndex((row) => row.start <= c.offset);
    const bottom = Math.max(0, rows.length - Math.max(1, size));
    const top = Math.max(0, Math.min(bottom, Math.min(bottom, at) + c.move));
    if (c.move) c.offset = rows[top].start;
    c.move = 0;
    return {
      top,
      total: rows.length,
      visible: rows.slice(top, top + Math.max(0, size)).map((row) => row.text),
    };
  }
  rows(s: Board, columns: number, capacity: number, lang: "ru" | "en" = "ru") {
    const en = lang === "en";
    if (capacity <= 0) return [];
    const { tree: order, i, m } = this.selection(s);
    this.rendered = m ? { id: m.id, attempt: m.attempt } : undefined;
    const wide = columns >= 119 && capacity >= 22;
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
      " · F6" +
      (this.panel === "team" && order.length > 1
        ? " · " + (i + 1) + "/" + order.length
        : "");
    const hints =
      this.panel === "team"
        ? en
          ? "↑↓ select  ← fold  → expand/card  Enter address  Tab events  Esc back"
          : "↑↓ выбор  ← свернуть  → ветка/карточка  Enter адресат  Tab события  Esc назад"
        : this.panel === "card"
          ? en
            ? "↑↓ PgUp PgDn Home End scroll  ← back  Tab events"
            : "↑↓ PgUp PgDn Home End прокрутка  ← назад  Tab события"
          : en
            ? "↑↓ select  Enter open  Tab switch  End follow  Esc back"
            : "↑↓ выбор  Enter открыть  Tab смена  End к концу  Esc назад";
    const size = Math.max(0, capacity - 2);
    const body: string[] = [];
    if (!m) body.push(en ? "No agents yet" : "Нет исполнителей");
    else {
      const render = (
        { member: a, depth, branch, last }: TreeRow,
        j: number,
      ) => {
        const indent = Math.min(8, Math.floor((left || columns) / 8));
        const prefix =
          "  ".repeat(Math.min(indent, Math.max(0, depth - 1))) +
          (branch && this.collapsed.has(a.id)
            ? "▸ "
            : !depth
              ? "◆ "
              : last
                ? "└ "
                : "├ ");
        return (
          (i === j ? "› " : "  ") +
          prefix +
          a.id +
          " " +
          (a.active ? "● " : "○ ") +
          a.state +
          (a.tool ? " " + a.tool : "") +
          (a.problem ? " !" : "") +
          " " +
          time(a.elapsedMs) +
          (a.pending ? " ✉" + a.pending : "") +
          (a.permissions?.length ? " ?" + a.permissions.length : "") +
          " · " +
          a.role
        );
      };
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
        ...(this.panel === "card" && m.step !== undefined
          ? [(en ? "Step " : "Шаг ") + m.step]
          : []),
        ...(m.parent
          ? [
              (en ? "Parent " : "Родитель ") +
                m.parent +
                (en ? " · Role " : " · Роль ") +
                m.role,
            ]
          : []),
        ...(m.activeMs !== undefined
          ? [
              (en ? "Active " : "Работа ") +
                time(m.activeMs) +
                (en ? " · Paused " : " · Пауза ") +
                time(m.pausedMs ?? 0),
            ]
          : []),
        ...(m.permissions ?? []).map(
          (x) => (en ? "Approval " : "Разрешение ") + x,
        ),
        ...(m.problem ? ["! " + line(m.problem)] : []),
        ...(m.problem && this.panel === "card" ? problemDetails(m, en) : []),
        (en ? "Task " : "Задача ") + m.task,
        (m.tool ?? "—") + " · " + m.requests + " API · " + usageLabel(m),
        ...(m.holds ?? []).map(
          ({ amount, currency }) =>
            (en ? "Held " : "Резерв ") +
            (amount === null ? "?" : money(amount, currency)),
        ),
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
        (en ? "Window " : "Окно ") + contextLabel(m),
        ...(this.panel === "card" && m.threshold !== undefined
          ? [(en ? "Compact at " : "Порог сжатия ") + m.threshold + " B"]
          : []),
        ...(m.folded
          ? [(en ? "Folded results " : "Сжато результатов ") + m.folded]
          : []),
        ...(m.summary ? [m.summary] : []),
      ];
      const count = wide
        ? size
        : Math.max(1, size - meta.length, Math.floor(size / 3));
      const start = Math.max(
        0,
        Math.min(order.length - count, i - Math.floor(count / 2)),
      );
      const tree = order
        .slice(start, start + count)
        .map((row, j) => render(row, j + start));
      let detail: string[] = [];
      if (this.panel === "team") {
        this.page = Math.max(1, count - 1);
        if (!wide) detail.push(...tree);
        detail.push(...meta);
        const latest = m.events.slice(-Math.max(1, size - detail.length));
        for (const entry of latest) detail.push("· " + entry.label);
      } else if (this.panel === "card") {
        this.page = Math.max(1, size - 2);
        const card = this.viewport(
          meta.join("\n"),
          right,
          size - 1,
          this.cursor(m),
        );
        detail.push(
          m.id + " · " + (card.top + 1) + "/" + card.total,
          ...card.visible,
        );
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
        // Retain six-row feed navigation when it fits. On short screens
        // keep one row of overlap unless only a single row is visible.
        this.page = Math.max(1, Math.min(6, size - 2));
        if (!event) detail.push(en ? "No activity" : "Пока нет событий");
        else if (c.expanded === event.seq) {
          const reference =
            event.reference && size > 3 ? ["# " + event.reference] : [];
          this.page = Math.max(1, Math.min(6, size - 3 - reference.length));
          detail.push(
            "− " + event.label,
            ...reference,
            ...this.viewport(event, right, size - 2 - reference.length, c)
              .visible,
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
        const l = wide ? fit(tree[row] ?? "", left) : "";
        const prefix = wide ? l + " ".repeat(left - width(l)) + " │ " : "";
        body.push(prefix + (detail[row] ?? ""));
      }
    }
    return [title, ...body, hints]
      .slice(0, capacity)
      .map((row) => fit(line(row), columns));
  }
}
