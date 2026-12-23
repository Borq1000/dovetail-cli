import { Painter } from "./painter.js";
import { createInterface } from "node:readline";
import width from "string-width";
import {
  BufferLine,
  Decoder,
  fit,
  line,
  resolveBindings,
  sanitize,
  type Key,
} from "./input.js";
import { menu, statusLine, type Widget } from "./menu.js";
import { approvalRows, Dashboard, wrap, type Board } from "./dashboard.js";
export type Theme = "plain" | "dark" | "light";
export { commands } from "./registry.js";
export { help, suggest, reference } from "./menu.js";

export interface Status {
  model: string;
  mode: string;
  step: string;
  isolation?: string;
  context?: string;
  usage?: string;
  background?: string;
  warning?: string;
}
export interface Options {
  status: () => Status;
  widgets?: () => Widget[] | undefined;
  theme?: () => Theme;
  notifications?: () => "on" | "off" | "errors";
  dashboard?: () => Board;
  target?: () => string;
  choose?: (id: string) => void;
  recipient?: () => string;
  route?: (command: string) => string | undefined;
  tasks?: () => { id: string; objective: string }[];
  specialists?: () => { name: string }[];
  clean?: (text: string) => string;
  plain?: boolean;
  lang?: "ru" | "en";
  complete?: (query: string) => Promise<import("./mentions.js").Completion[]>;
  steer?: (text: string) => void;
  beforeSubmit?: (text: string, busy: boolean) => void;
  goalTarget?: (signal: AbortSignal) => string | undefined;
  control?: (text: string) => boolean;
  unavailable?: (name: string) => string | undefined;
  bindings?: Record<string, string>;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
}
type Dispatch = (
  line: string,
  signal: AbortSignal,
  pasted?: boolean,
) => Promise<void | boolean>;
type Prompt = {
  label: string;
  approval?: { owner: string; preview: string; reviewOnly?: boolean };
  review?: {
    offset: number;
    columns: number;
    page: number;
    lines: ReturnType<typeof wrap>;
  };
  secret: boolean;
  editor: boolean;
  resolve: (v: string) => void;
  reject: (err: Error) => void;
  saved: BufferLine;
};
const pasteOn = "\x1b[?2004h",
  restore = "\x1b[?2004l\x1b[0m\x1b[?25h";
const up = (n: number) => (n ? "\x1b[" + n + "A" : "");
const down = (n: number) => (n ? "\x1b[" + n + "B" : "");
const goalInterrupt = /^\/goal\s+(pause|stop)(?:\s+([\s\S]+))?$/;
const goalView =
  /^\/(?:background(?:\s+--(?:foreground|status))?|goal\s+status(?:\s+[\da-f-]+)?)$/;

export class Terminal {
  private input: NodeJS.ReadStream;
  private output: NodeJS.WriteStream;
  private plain: boolean;
  private interactive: boolean;
  private started = false;
  private raw = false;
  private closed = false;
  private decoder = new Decoder();
  private readonly shortcuts: ReturnType<typeof resolveBindings>;
  private timer?: NodeJS.Timeout;
  private buffer = new BufferLine();
  private frame: string[] = [];
  private below = 0;
  private lastColumn = 0;
  private history: BufferLine[] = [];
  private log: string[] = [];
  private saved?: BufferLine;
  private position = 0;
  private items: { value: string; label: string; select?: () => void }[] = [];
  private selected = 0;
  private startIndex = 0;
  private revision = 0;
  private pending?: Prompt;
  private active?: AbortController;
  private dispatch?: Dispatch;
  private done?: () => void;
  private paused = false;
  private plainPrefix = "";
  private plainApprovals = "";
  private dashboard?: Dashboard;
  private clock?: NodeJS.Timeout;
  private drafts = new Map<
    string,
    {
      buffer: BufferLine;
      saved?: BufferLine;
      history: BufferLine[];
      position: number;
    }
  >();
  private target = "main";
  private lines: string[] = [];
  private flushTimer?: NodeJS.Timeout;
  private blocked = false;
  private painter = new Painter();
  private paletteDraft?: BufferLine;
  private filling = false;
  private notices = new Map<string, string>();
  private noticeTimer?: NodeJS.Timeout;
  notify(id: string, state: string) {
    const mode = this.options.notifications?.() ?? "on";
    if (
      this.closed ||
      !this.interactive ||
      mode === "off" ||
      (mode === "errors" && state === "completed")
    )
      return;
    this.notices.set(id, state);
    this.noticeTimer ??= setTimeout(() => this.showNotices(), 120);
  }
  private showNotices() {
    clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    if (!this.notices.size || this.pending) return;
    const issues = [...this.notices].filter(
      ([, state]) => state !== "completed",
    );
    const count = this.notices.size - issues.length;
    this.notices.clear();
    const parts = [
      ...(count ? [this.tr("Завершено ", "Completed ") + count] : []),
      ...issues.slice(0, 3).map(([id, state]) => id + " · " + state),
      ...(issues.length > 3 ? ["+" + (issues.length - 3)] : []),
    ];
    this.write(parts.join("   ") + "   · F6");
  }
  private restorePalette() {
    if (!this.paletteDraft) return;
    this.buffer = this.paletteDraft;
    this.paletteDraft = undefined;
    this.filling = false;
    this.hideMenu();
  }

  private drain = () => {
    this.blocked = false;
    this.flush();
    this.refresh();
  };
  private send(text: string) {
    if (this.output.write(text) === false && !this.blocked && !this.closed) {
      this.blocked = true;
      this.output.once("drain", this.drain);
    }
  }
  private syncTarget() {
    if (this.pending) return;
    const target = this.options.target?.() ?? "main";
    if (target === this.target) return;
    this.restorePalette();
    this.decoder.discardPaste();
    if (this.buffer.text || this.saved || this.history.length)
      this.drafts.set(this.target, {
        buffer: this.buffer,
        saved: this.saved,
        history: this.history,
        position: this.position,
      });
    this.target = target;
    const draft = this.drafts.get(target);
    this.drafts.delete(target);
    this.history = draft?.history ?? [];
    this.buffer = draft?.buffer ?? new BufferLine();
    this.saved = draft?.saved;
    this.position = draft?.position ?? this.history.length;
    this.hideMenu();
  }
  private togglePanel() {
    if (this.pending || !this.options.dashboard) return;
    if (this.plain) {
      this.write(
        JSON.stringify(
          this.options.dashboard().members.map(({ events, ...m }) => m),
        ),
      );
      return;
    }
    this.hideMenu();
    if (this.dashboard) {
      this.dashboard = undefined;
      clearInterval(this.clock);
    } else {
      this.dashboard = new Dashboard();
      this.clock = setInterval(() => {
        if (!this.pending) this.refresh();
      }, 250);
      this.clock.unref();
    }
    this.refresh();
  }
  private palette() {
    if (this.pending || this.plain) return;
    if (this.paletteDraft) this.restorePalette();
    else {
      this.paletteDraft = this.buffer;
      this.buffer = new BufferLine("/");
      this.search();
    }
    this.refresh();
  }
  private styled(text: string) {
    return this.painter.render(
      text,
      this.plain ? "plain" : (this.options.theme?.() ?? "plain"),
    );
  }
  constructor(private options: Options) {
    this.shortcuts = resolveBindings(options.bindings);
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.interactive = !!(this.input.isTTY && this.output.isTTY);
    this.plain =
      !this.interactive ||
      !!options.plain ||
      process.env.NO_COLOR !== undefined ||
      process.env.TERM === "dumb";
  }
  private tr(ru: string, en: string) {
    return this.options.lang === "en" ? en : ru;
  }
  private start() {
    if (this.started) return;
    if (!this.interactive || this.closed)
      throw new Error(this.tr("Нужен терминал", "TTY required"));
    this.raw = !!this.input.isRaw;
    this.input.setRawMode(true);
    this.input.setEncoding("utf8");
    this.started = true;
    this.input.on("data", this.data).on("end", this.end);
    this.output.on("resize", this.resize);
    process
      .on("exit", this.restore)
      .on("SIGINT", this.interrupt)
      .on("SIGTERM", this.end);
    if (!this.plain) this.output.write(pasteOn);
    const { conflicts, unknown } = this.shortcuts;
    for (const [keys, message] of [
      [conflicts, this.tr("Конфликт клавиш", "Key conflict")],
      [unknown, this.tr("Неизвестная привязка", "Unknown binding")],
    ] as const) {
      if (keys.size) {
        const report = message + " · " + [...keys].join(", ");
        this.output.write(line(this.options.clean?.(report) ?? report) + "\n");
      }
    }
  }
  private restore = () => {
    if (!this.started) return;
    this.showNotices();
    this.flush();
    this.started = false;
    this.output.off("drain", this.drain);
    clearInterval(this.clock);
    clearTimeout(this.timer);
    process
      .off("exit", this.restore)
      .off("SIGINT", this.interrupt)
      .off("SIGTERM", this.end);
    this.output.off("resize", this.resize);
    this.input.off("data", this.data).off("end", this.end);
    this.input.setRawMode(this.raw);
    this.input.pause();
    if (!this.plain) {
      this.erase();
      this.output.write(restore);
    }
  };
  private end = () => this.close();
  private resize = () => {
    this.erase();
    this.refresh();
  };
  /** Clear ephemeral session data without disrupting the user's scrollback. */
  clearHistory() {
    this.paletteDraft = undefined;
    this.filling = false;
    this.painter.reset();
    this.notices.clear();
    clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    this.drafts.clear();
    this.decoder.discardPaste();
    this.target = "main";
    this.dashboard = undefined;
    clearInterval(this.clock);
    this.lines = [];
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.history = [];
    this.log = [];
    this.position = 0;
    this.saved = undefined;
    this.hideMenu();
    if (this.pending) this.pending.saved = new BufferLine();
    else this.buffer = new BufferLine();
    this.refresh();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.active?.abort();
    this.answer(true);
    this.restore();
    if (!this.active) this.done?.();
  }
  async run(dispatch: Dispatch) {
    if (this.closed) return;
    this.dispatch = dispatch;
    if (!this.interactive) {
      if (this.input.isTTY) {
        this.close();
        return;
      }
      const lines = createInterface({
        input: this.input,
        terminal: false,
        crlfDelay: Infinity,
      });
      try {
        for await (const text of lines) {
          if (this.closed) break;
          const controller = (this.active = new AbortController());
          try {
            if ((await dispatch(text, controller.signal)) === false) break;
          } finally {
            this.active = undefined;
          }
        }
      } finally {
        lines.close();
        this.close();
      }
      return;
    }
    try {
      this.start();
      return await new Promise<void>((resolve) => {
        this.done = resolve;
        this.refresh();
      });
    } finally {
      this.close();
    }
  }
  async ask(label: string, secret = false, approval?: Prompt["approval"]) {
    return this.question(label, secret, false, "", approval);
  }
  async editor(initial = "") {
    return this.question(
      this.tr(
        "Редактор · Ctrl+S сохранить · Esc отмена",
        "Editor · Ctrl+S save · Esc cancel",
      ),
      false,
      true,
      initial,
    );
  }
  private question(
    label: string,
    secret: boolean,
    editor: boolean,
    initial: string,
    approval?: Prompt["approval"],
  ) {
    if (this.pending) throw new Error("Prompt already open");
    this.flush();
    this.active?.signal.throwIfAborted();
    this.start();
    this.hideMenu();
    this.decoder.discardPaste();
    return new Promise<string>((resolve, reject) => {
      this.pending = {
        label: line(label),
        approval,
        secret,
        editor,
        resolve,
        reject,
        saved: this.buffer,
      };
      this.buffer = new BufferLine(sanitize(initial, true));
      if (this.plain)
        this.write(
          this.pending.label + (initial ? "\n" + this.buffer.text : ""),
        );
      else if (width(this.pending.label) > (this.output.columns || 80) - 6)
        this.write(this.pending.label);
      this.flush();
      this.refresh();
    });
  }
  /** Shared by the busy editor and approval dialogs. A bad target consumes
   * only the command, never the pending decision or its saved draft. */
  private interruptRun(command: string) {
    const goal = goalInterrupt.exec(command);
    if (!goal && command !== "/pause" && command !== "/stop") return;
    const controller = this.active;
    const target = controller && this.options.goalTarget?.(controller.signal);
    if (
      !controller ||
      controller.signal.aborted ||
      (goal && (!target || (goal[2] && goal[2] !== target)))
    ) {
      if (this.pending) this.buffer = new BufferLine();
      this.write(this.tr("Нет такой активной цели", "No matching active goal"));
      if (this.pending?.approval) this.write(this.pending.approval.preview);
      if (this.pending && this.plain) this.write(this.pending.label);
      return false;
    }
    const action = goal?.[1] ?? command.slice(1);
    // Queued builds persist their own disposition. Re-dispatching /pause as
    // a separate turn can mask a stop or target an unrelated session.
    this.paused = !target && action === "pause" && !this.pending;
    controller.abort(action);
    return true;
  }
  private answer(cancel = false) {
    const p = this.pending;
    if (!p) return;
    const text = this.buffer.text;
    const command = cancel || p.secret || p.editor ? undefined : text.trim();
    // Use the same target for routing and dismissal. The dispatcher accepts
    // repeated whitespace between the command, worker ID and action.
    const stop = command && /^\/agent\s+(\S+)\s+stop$/.exec(command);
    if (p.approval && !p.approval.reviewOnly && command !== undefined) {
      if (this.buffer.pasted) {
        this.write(
          this.tr("Введите ответ вручную", "Type your decision manually"),
        );
        return;
      }
      if (
        /^\/tell\s/.test(command) ||
        /^\/agent\s+\S+\s+(?:pause|resume)$/.test(command) ||
        (stop && stop[1] !== p.approval.owner)
      ) {
        try {
          if (!this.options.control?.(command))
            throw Error("Command not available");
          this.buffer = new BufferLine();
          // A receipt or a roster update can scroll the preview out of sight.
          this.write(p.approval.preview);
          if (this.plain) this.write(p.label);
        } catch (e) {
          this.write(this.tr("Не отправлено · ", "Not sent · ") + String(e));
        }
        return;
      }
    }
    if (command !== undefined && !this.buffer.pasted) {
      const interrupted = this.interruptRun(command);
      if (interrupted === false) return;
      if (interrupted) cancel = true;
      else if (command === "/trust off" || stop) {
        try {
          if (!this.options.control?.(command))
            throw Error("Command not available");
          cancel = true;
        } catch (e) {
          this.write(String(e));
          return;
        }
      } else if (
        /y один|y once|\[y\/N\]/i.test(p.label) &&
        command &&
        !(p.label.includes("deny-project ") && command === "deny-project") &&
        !(p.label.includes("edit ") && /^edit \{.*\}$/u.test(command)) &&
        !/^(?:y|yes|да|нет|no|n|workspace|edit|(?:task|session|project)(?: .*)?)$/i.test(
          command,
        )
      ) {
        this.write("Не отправлено • введите y или n. Esc отменяет вопрос.");
        return;
      }
    }
    this.pending = undefined;
    this.buffer = p.saved;
    this.showNotices();
    if (cancel) p.reject(new DOMException("Cancelled", "AbortError"));
    else p.resolve(text);
    this.refresh();
  }
  private erase() {
    if (!this.frame.length) return;
    // Clear only the owned lines. ConPTY expands ED into a full viewport of erasures.
    this.output.write(
      "\r" +
        down(this.below) +
        "\x1b[K" +
        (up(1) + "\x1b[K").repeat(this.frame.length - 1),
    );
    this.below = 0;
    this.frame = [];
  }
  write(text: string) {
    const safe = sanitize(this.options.clean?.(text) ?? text);
    this.log.push(safe.slice(-4000));
    if (this.log.length > 100) this.log.shift();
    if (
      this.interactive &&
      !this.plain &&
      this.started &&
      !this.closed &&
      !this.pending
    ) {
      this.lines.push(safe);
      if (!this.flushTimer && !this.blocked)
        this.flushTimer = setTimeout(() => this.flush(), 16);
    } else this.print(safe);
  }
  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.lines.length || (this.blocked && !this.closed && !this.pending))
      return;
    const text = this.lines.join("\n");
    this.lines = [];
    this.print(text);
  }
  private print(text: string) {
    this.erase();
    if (this.plain && this.plainPrefix) this.output.write("\n");
    this.plainPrefix = "";
    this.send(this.styled(text) + "\n");
    this.refresh();
  }
  private collapsed() {
    if (this.pending || this.buffer.expanded) return;
    const summary = this.buffer.summary(this.options.lang);
    const key = this.shortcuts.reviewKey;
    if (summary) return key ? summary + " · " + key : summary;
  }
  private reviewing() {
    return (
      !this.pending &&
      this.buffer.expanded &&
      !!this.buffer.summary(this.options.lang)
    );
  }
  refresh() {
    if (!this.started || this.closed || this.blocked) return;
    this.syncTarget();
    const columns = Math.max(1, (this.output.columns || 80) - 1);
    const p = this.pending;
    const prefix = p
      ? "? "
      : this.paletteDraft && !this.filling
        ? this.tr("Команды › ", "Commands › ")
        : this.active || this.target !== "main"
          ? this.target === "main"
            ? "… "
            : fit(this.target, Math.max(1, Math.floor(columns / 3))) + " › "
          : "› ";
    const state = this.options.status();
    const rows = Math.max(1, this.output.rows || 24);
    const requests = p ? (this.options.dashboard?.().decisions ?? []) : [];
    const reviewing = p?.review && rows >= 5;
    const approvals = approvalRows(
      requests,
      p?.approval?.owner,
      columns,
      this.plain ? Infinity : reviewing ? Math.min(2, rows - 4) : rows - 2,
      this.options.lang,
    );
    if (this.plain) {
      const current = approvals.join("\n");
      if (current && current !== this.plainApprovals) {
        this.output.write((this.plainPrefix ? "\n" : "") + current + "\n");
        this.plainPrefix = "";
      }
      this.plainApprovals = current;
      if (this.plainPrefix !== prefix) {
        this.plainPrefix = prefix;
        this.output.write(
          (p
            ? ""
            : statusLine(state, columns, this.options.widgets?.()) + "\n") +
            prefix +
            (p?.secret ? "" : (this.collapsed() ?? sanitize(this.buffer.text))),
        );
      }
      return;
    }
    const inPalette = !p && this.paletteDraft && !this.filling;
    const hint = inPalette && rows >= 4;
    const menuSize = Math.max(0, Math.min(rows - (hint ? 3 : 2), 6));
    const offset = Math.max(0, this.selected - menuSize + 1);
    const frame = this.items
      .slice(offset, offset + menuSize)
      .map((item, i) =>
        fit((i + offset === this.selected ? "› " : "  ") + item.label, columns),
      );
    if (hint)
      frame.push(
        fit(
          (this.items.length
            ? this.selected + 1 + "/" + this.items.length
            : "0") +
            this.tr(
              " · @файл #задача >агент · Enter выбрать",
              " · @file #task >agent · Enter select",
            ),
          columns,
        ),
      );
    frame.push(...approvals);
    if (reviewing && p.review && p.approval) {
      const review = p.review;
      if (review.columns !== columns) {
        review.columns = columns;
        const preview =
          this.options.clean?.(p.approval.preview) ?? p.approval.preview;
        review.lines = wrap(preview + "\n" + p.label, columns);
      }
      const count = rows - frame.length - 3;
      const start = review.lines.findLastIndex(
        (row) => row.start <= review.offset,
      );
      const top = Math.max(
        0,
        Math.min(review.lines.length - count, start + review.page * count),
      );
      review.page = 0;
      review.offset = review.lines[top].start;
      frame.push(
        fit(top + 1 + "/" + review.lines.length + " · PgUp PgDn", columns),
        ...review.lines
          .slice(top, top + count)
          .map((row) => fit(row.text, columns)),
      );
    }
    if (this.dashboard && !p && !this.paletteDraft && this.options.dashboard) {
      try {
        const board = this.options.dashboard();
        const panel = this.dashboard.rows(
          board,
          columns,
          Math.max(0, rows - frame.length - 3),
          this.options.lang,
        );
        const safe = this.options.clean?.(panel.join("\n")) ?? panel.join("\n");
        if (safe)
          frame.unshift(...safe.split("\n").map((row) => fit(row, columns)));
      } catch {
        frame.unshift(
          fit(this.tr("Панель недоступна", "Dashboard unavailable"), columns),
        );
      }
    }
    if (rows >= 2)
      frame.push(
        p
          ? p.approval && width(p.label) + 6 > columns
            ? fit(
                this.tr(
                  "! [y/N] y да · N отказ · PgUp PgDn",
                  "! [y/N] y allow · N deny · PgUp PgDn",
                ),
                columns,
              )
            : fit(p.label + (p.approval ? " · PgDn" : ""), columns)
          : statusLine(state, columns, this.options.widgets?.()),
      );
    const editor =
      p?.editor || this.reviewing() ? this.buffer.row() : undefined;
    if (editor && editor.start > 0) {
      const count = Math.min(rows - frame.length - 1, Math.floor(menuSize / 2));
      const prev: string[] = [];
      let end = editor.start - 1;
      while (end >= 0 && prev.length < count) {
        const start =
          end === 0 ? 0 : this.buffer.text.lastIndexOf("\n", end - 1) + 1;
        prev.unshift(fit("  " + this.buffer.text.slice(start, end), columns));
        end = start - 1;
      }
      frame.push(...prev);
    }
    const summary = this.collapsed();
    const display = p?.secret
      ? { text: "", cursor: 0 }
      : summary
        ? { text: summary, cursor: width(summary) }
        : (editor?.row ?? this.buffer).view(
            Math.max(1, columns - width(prefix)),
          );
    frame.push(fit(prefix + display.text, columns));
    const inputRow = frame.length;
    if (editor && editor.end >= 0) {
      const following = this.buffer.text
        .slice(editor.end + 1)
        .split("\n", Math.max(0, Math.min(rows - frame.length, 6)));
      for (const row of following) frame.push(fit("  " + row, columns));
    }
    // Diff from the last row, then put the cursor back on the active line.
    const nextColumn = Math.min(columns, 1 + width(prefix) + display.cursor);
    if (
      frame.length === this.frame.length &&
      this.lastColumn === nextColumn &&
      this.below === frame.length - inputRow &&
      frame.every((r, i) => r === this.frame[i])
    )
      return;
    this.lastColumn = nextColumn;
    if (frame.length !== this.frame.length) this.erase();
    let paint = down(this.below);
    if (!this.frame.length) paint = frame.join("\r\n");
    else
      for (const [index, row] of frame.entries()) {
        if (row === this.frame[index]) continue;
        const delta = frame.length - index - 1;
        paint += up(delta) + "\r\x1b[K" + row + down(delta);
      }
    this.frame = frame;
    this.below = frame.length - inputRow;
    this.send(
      paint +
        up(this.below) +
        "\r\x1b[" +
        Math.min(columns, 1 + width(prefix) + display.cursor) +
        "G",
    );
  }
  private hideMenu() {
    this.revision++;
    this.items = [];
    this.selected = 0;
  }
  private search() {
    this.hideMenu();
    if (this.pending || this.plain || this.buffer.pasted) return;
    const text = this.buffer.text.slice(0, this.buffer.cursor);
    if (this.paletteDraft && !this.filling) {
      const query = text.replace(/^\//, "");
      const needle = query.slice(1).trim().toLowerCase();
      const matches = (value: string) => value.toLowerCase().includes(needle);
      const clean = (value: string) =>
        line(this.options.clean?.(value) ?? value);
      try {
        if (query.startsWith("#")) {
          this.items = (this.options.tasks?.() ?? [])
            .filter((task) => matches(task.objective) || matches(task.id))
            .map((task) => ({
              label: clean("# " + task.id + " " + task.objective),
              value: "/goal status " + task.id,
            }));
          return;
        }
        if (query.startsWith(">")) {
          const members = this.options.dashboard?.().members ?? [];
          this.items = members
            .filter((agent) => matches(agent.id))
            .map((agent) => ({
              label: clean("> " + agent.id + " · " + agent.role),
              value: "/agent " + agent.id + " log",
            }));
          this.items.push(
            ...(this.options.specialists?.() ?? [])
              .filter((agent) => matches(agent.name))
              .map((agent) => ({
                label: clean("> " + agent.name + " · /roster"),
                value: "/roster get " + agent.name,
              })),
          );
          return;
        }
        if (query.startsWith("@")) {
          this.startIndex = 0;
          this.complete(query.slice(1));
          return;
        }
      } catch {
        // A revoked or unavailable source must never fall back to history.
        this.items = [];
        return;
      }
    }
    if ((this.paletteDraft && !this.filling) || /^\/[^\s/]*$/.test(text)) {
      this.startIndex = 0;
      this.items = menu(
        text,
        this.options.recipient?.() ?? this.options.status().model,
        this.options.lang,
        this.options.unavailable,
        this.options.route,
      );
    } else if (this.options.complete) {
      const match = /(?:^|\s)@([^@\s]*)$/.exec(text);
      if (!match) return;
      this.startIndex = text.length - match[1].length - 1;
      this.complete(match[1]);
    }
  }
  private complete(query: string) {
    const current = this.revision;
    this.options
      .complete?.(query)
      .then((matches) => {
        if (this.revision !== current) return;
        this.items = matches.slice(0, 100).map((s) => {
          const ref = typeof s === "string" ? s : s.ref;
          return {
            value: this.startIndex ? '@"' + ref + '"' : "@" + ref,
            label: line(ref),
            select: typeof s === "string" ? undefined : s.select,
          };
        });
        this.refresh();
      })
      .catch(() => {});
  }
  private interrupt = () => {
    this.saved = undefined;
    this.position = this.history.length;
    if (this.paletteDraft && !this.pending) {
      this.restorePalette();
      this.refresh();
      return;
    }
    if (this.active) this.active.abort();
    else if (this.dashboard && !this.pending && !this.buffer.text) {
      this.togglePanel();
      return;
    } else if (!this.pending && !this.buffer.text) {
      this.close();
      return;
    }
    if (this.pending) this.answer(true);
    else {
      this.buffer = new BufferLine();
      this.hideMenu();
      this.refresh();
    }
  };
  private data = (chunk: string) => {
    clearTimeout(this.timer);
    const pasting = this.decoder.pasting;
    const keys = this.decoder.feed(chunk);
    if (pasting && chunk === "\x03") {
      this.write(this.tr("Вставка отменена", "Paste cancelled"));
      return;
    }
    for (const key of keys) {
      if (this.closed) break;
      this.key(key);
    }
    this.timer = setTimeout(() => {
      const owner = this.buffer;
      for (const k of this.decoder.flush()) this.key(k);
      if (this.buffer !== owner) this.decoder.discardPaste();
    }, 70);
    this.timer.unref();
  };
  private key(k: Key) {
    if (k.name === "paste-discarded") {
      this.write(
        this.tr(
          "Поле ввода сменилось · вставка отменена",
          "Input changed · paste cancelled",
        ),
      );
      return;
    }
    if (k.name === "paste-overflow") {
      this.write(
        this.tr(
          "Вставка отклонена · лимит 1 MiB · Ctrl+C отменяет незакрытую вставку",
          "Paste rejected · 1 MiB limit · Ctrl+C cancels unfinished paste",
        ),
      );
      return;
    }
    const name =
      k.text === undefined
        ? (this.shortcuts.bindings.get(k.name) ?? k.name)
        : k.name;
    if (name === "ctrl+c" || name === "ctrl+d") {
      this.interrupt();
      return;
    }
    if (this.pending && ["f6", "ctrl+p"].includes(name)) return;
    if (this.pending?.approval && (name === "pageup" || name === "pagedown")) {
      if (!this.pending.review)
        this.pending.review = { offset: 0, columns: 0, page: 0, lines: [] };
      else this.pending.review.page += name === "pageup" ? -1 : 1;
      this.refresh();
      return;
    }
    if (!this.pending && this.paletteDraft) {
      if (name === "escape") {
        this.restorePalette();
        this.refresh();
        return;
      }
      if (!this.filling) {
        if (["pageup", "pagedown", "up", "down"].includes(name)) {
          const delta = name === "up" || name === "pageup" ? -1 : 1;
          const count = this.items.length;
          if (count) {
            const rows = this.output.rows || 24;
            const page = Math.max(1, Math.min(6, rows - 3));
            this.selected = name.startsWith("page")
              ? Math.max(0, Math.min(count - 1, this.selected + delta * page))
              : (this.selected + count + delta) % count;
          }
          this.refresh();
          return;
        }
        if (name === "tab" || name === "enter") {
          if (this.items.length) {
            const selected = this.items[this.selected];
            try {
              selected.select?.();
            } catch (error) {
              this.hideMenu();
              this.write(String(error));
              return;
            }
            this.buffer = new BufferLine(
              selected.value + (selected.value.startsWith("@") ? "" : " "),
            );
            this.filling = true;
            this.hideMenu();
            this.refresh();
          }
          return;
        }
        if (k.text !== undefined && k.name === "paste") return;
        if (name === "backspace" && this.buffer.text === "/") return;
      }
    }
    if (name === "f6") {
      this.restorePalette();
      this.togglePanel();
      return;
    }
    if (name === "ctrl+p") {
      this.palette();
      return;
    }
    if (
      this.dashboard &&
      !this.paletteDraft &&
      !this.pending &&
      !this.items.length &&
      this.options.dashboard
    ) {
      if (
        name === "escape" ||
        name === "tab" ||
        (!this.dashboard.composing &&
          [
            "home",
            "end",
            "pageup",
            "pagedown",
            "left",
            "right",
            "up",
            "down",
            "enter",
          ].includes(name))
      ) {
        try {
          const result = this.dashboard.key(name, this.options.dashboard());
          if (name === "escape" && result === "close") this.togglePanel();
          else if (result) this.options.choose?.(result);
        } catch (e) {
          this.dashboard.composing = false;
          this.write(String(e));
        }
        this.refresh();
        return;
      }
      if (k.text !== undefined) this.dashboard.composing = true;
    }
    if (name === "ctrl+l" && !this.plain) {
      this.output.write("\x1b[2J\x1b[H");
      this.frame = [];
    } else if (name === "escape") {
      if (this.pending?.approval && !this.pending.approval.reviewOnly) {
        // Dismissing a worker's result preview withholds it. A completed
        // external call must not become an unknown effect on Escape.
        this.buffer = new BufferLine("n");
        this.answer();
      } else if (this.pending) this.answer(true);
      else this.hideMenu();
    } else if (
      (name === "enter" && !this.pending?.editor) ||
      (name === "ctrl+s" && this.pending?.editor)
    ) {
      if (this.plain) {
        this.output.write("\n");
        this.plainPrefix = "";
      }
      if (this.pending) this.answer();
      else this.submit();
    } else if (this.items.length && name === "tab") {
      const b = this.buffer;
      const rest = b.text.slice(b.cursor);
      try {
        this.items[this.selected].select?.();
      } catch (error) {
        this.hideMenu();
        this.write(String(error));
        return;
      }
      b.replace(
        b.text.slice(0, this.startIndex) +
          this.items[this.selected].value +
          (this.items[this.selected].value.startsWith("@") ? "" : " "),
      );
      b.text += rest;
      this.hideMenu();
    } else if (
      name === "ctrl+o" &&
      !this.pending &&
      this.buffer.summary(this.options.lang)
    ) {
      this.buffer.expanded = !this.buffer.expanded;
      if (this.plain)
        this.output.write(
          "\n" + (this.collapsed() ?? sanitize(this.buffer.text)),
        );
    } else if (
      (this.pending?.editor || this.reviewing()) &&
      ["up", "down", "home", "end"].includes(name)
    ) {
      this.buffer.move(name);
    } else if (name === "up" || name === "down") {
      const d = name === "up" ? -1 : 1;
      if (this.items.length)
        this.selected =
          (this.selected + d + this.items.length) % this.items.length;
      else if (!this.pending) {
        this.hideMenu();
        this.saved ??= this.buffer;
        this.position = Math.max(
          0,
          Math.min(this.history.length, this.position + d),
        );
        this.buffer =
          this.position === this.history.length
            ? this.saved
            : this.history[this.position].copy();
        if (this.plain)
          this.output.write(
            "\n" + (this.collapsed() ?? sanitize(this.buffer.text)),
          );
      }
    } else {
      const insert = ["alt+enter", "ctrl+j", "enter"].includes(name)
        ? "\n"
        : k.text;
      if (insert !== undefined) {
        this.buffer.insert(insert, k.name === "paste");
        if (this.plain && !this.pending?.secret)
          this.output.write(this.collapsed() ?? sanitize(insert));
      } else {
        if (this.pending?.editor && name === "tab") {
          this.buffer.insert("\t");
        } else this.buffer.edit(name);
        if (this.plain && !this.pending?.secret)
          this.output.write("\n" + sanitize(this.buffer.text));
      }
      this.search();
    }
    this.refresh();
  }
  private submit() {
    const draft = this.buffer;
    const text = draft.value();
    // The last worker may return between typing and Enter. Goal controls
    // address the current run independently of the selected mail recipient.
    if (
      this.target !== (this.options.target?.() ?? "main") &&
      !(
        this.active &&
        (goalInterrupt.test(text.trim()) ||
          (goalView.test(text.trim()) &&
            this.options.goalTarget?.(this.active.signal)))
      )
    ) {
      this.syncTarget();
      this.write(
        this.tr(
          "Адресат сменился. Черновик сохранён.",
          "Recipient changed. Draft saved.",
        ),
      );
      return;
    }
    this.hideMenu();
    const fromPalette = !!this.paletteDraft;
    if (fromPalette) this.restorePalette();
    else this.buffer = new BufferLine();
    this.saved = undefined;
    this.position = this.history.length;
    if (!text.trim()) return;
    if (text.trim() === "/dashboard" && this.options.dashboard) {
      this.togglePanel();
      return;
    }
    if (text.trim() === "/palette" && !this.plain) {
      this.palette();
      return;
    }
    if (text.trim() === "/follow" && this.dashboard) {
      this.dashboard.follow();
      this.refresh();
      return;
    }
    try {
      this.options.beforeSubmit?.(text, !!this.active);
    } catch (error) {
      // Do not echo a rejected submission into the log or recall history.
      this.write(this.tr("Не отправлено · ", "Not sent · ") + String(error));
      return;
    }
    if (
      !/^\s*\/(?:connect|mcp\s+(?:--project\s+)?(?:add|edit|auth))\b/.test(
        draft.text,
      )
    ) {
      this.history.push(
        draft.copy(this.options.clean?.(draft.text) ?? draft.text),
      );
      if (this.history.length > 100) this.history.shift();
      if (!this.plain)
        this.write("› " + (draft.summary(this.options.lang) ?? text));
    }
    this.position = this.history.length;
    if (text.trim() === "/log") {
      this.flush();
      this.print(this.log.slice(-20).join("\n"));
      return;
    }
    if (this.active) {
      try {
        if (this.interruptRun(text.trim()) !== undefined) return;
        if (this.options.steer && !/^\s*\/(?!\/)/.test(text))
          this.options.steer(draft.text);
        else if (this.options.control?.(text.trim())) return;
        else {
          if (!fromPalette) this.buffer = draft;
          this.write(
            this.tr("Занят · /log /pause /stop", "Busy · /log /pause /stop"),
          );
        }
      } catch (error) {
        if (!fromPalette) this.buffer = draft;
        this.write(this.tr("Не отправлено · ", "Not sent · ") + String(error));
      }
      return;
    }
    if (this.dispatch) void this.execute(text, draft.pasted);
  }
  private async execute(text: string, pasted = false) {
    const controller = (this.active = new AbortController());
    try {
      if ((await this.dispatch!(text, controller.signal, pasted)) === false)
        this.close();
    } catch (error) {
      this.write(
        controller.signal.aborted
          ? this.tr("Остановлено · /diff", "Stopped · /diff")
          : String(error),
      );
    } finally {
      this.active = undefined;
      this.painter.reset();
      if (this.closed) this.done?.();
      else if (this.paused) {
        this.paused = false;
        void this.execute("/pause");
      } else this.refresh();
    }
  }
}
