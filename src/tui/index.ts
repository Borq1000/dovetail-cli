import { createInterface } from "node:readline";
import width from "string-width";
import { BufferLine, Decoder, fit, line, sanitize, type Key } from "./input.js";
import { menu, statusLine } from "./menu.js";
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
  recipient?: () => string;
  clean?: (text: string) => string;
  plain?: boolean;
  lang?: "ru" | "en";
  complete?: (query: string) => Promise<string[]>;
  steer?: (text: string) => void;
  control?: (text: string) => boolean;
  unavailable?: (name: string) => string | undefined;
  bindings?: Record<string, string>;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
}
type Dispatch = (line: string, signal: AbortSignal) => Promise<void | boolean>;
type Prompt = {
  label: string;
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

export class Terminal {
  private input: NodeJS.ReadStream;
  private output: NodeJS.WriteStream;
  private plain: boolean;
  private interactive: boolean;
  private started = false;
  private raw = false;
  private closed = false;
  private decoder = new Decoder();
  private timer?: NodeJS.Timeout;
  private buffer = new BufferLine();
  private frame: string[] = [];
  private below = 0;
  private lastColumn = 0;
  private history: string[] = [];
  private log: string[] = [];
  private saved?: BufferLine;
  private position = 0;
  private items: { value: string; label: string }[] = [];
  private selected = 0;
  private startIndex = 0;
  private revision = 0;
  private pending?: Prompt;
  private active?: AbortController;
  private dispatch?: Dispatch;
  private done?: () => void;
  private paused = false;
  private plainPrefix = "";
  constructor(private options: Options) {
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
  }
  private restore = () => {
    if (!this.started) return;
    this.started = false;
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
  async ask(label: string, secret = false) {
    return this.question(label, secret, false, "");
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
  ) {
    if (this.pending) throw new Error("Prompt already open");
    this.active?.signal.throwIfAborted();
    this.start();
    this.hideMenu();
    return new Promise<string>((resolve, reject) => {
      this.pending = {
        label: line(label),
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
      this.refresh();
    });
  }
  private answer(cancel = false) {
    const p = this.pending;
    if (!p) return;
    const text = this.buffer.text;
    if (!cancel && !p.secret && !p.editor && !this.buffer.pasted) {
      const command = text.trim();
      if (
        /^\/(trust off|agent .+ stop|stop|pause|goal stop|goal pause)$/.test(
          command,
        )
      ) {
        try {
          if (
            command.endsWith("pause") ||
            (command.endsWith("stop") && !command.startsWith("/agent "))
          ) {
            this.active?.abort(command.split(/[/ ]/).at(-1));
          } else if (!this.options.control?.(command))
            throw Error("Command not available");
          cancel = true;
        } catch (e) {
          this.write(String(e));
          return;
        }
      } else if (
        /y один|\[y\/N\]/i.test(p.label) &&
        command &&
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
    this.print(safe);
  }
  private print(text: string) {
    this.erase();
    if (this.plain && this.plainPrefix) this.output.write("\n");
    this.plainPrefix = "";
    this.output.write(text + "\n");
    this.refresh();
  }
  refresh() {
    if (!this.started || this.closed) return;
    const columns = Math.max(1, (this.output.columns || 80) - 1);
    const p = this.pending;
    const prefix = p ? "? " : this.active ? "… " : "› ";
    const state = this.options.status();
    if (this.plain) {
      if (this.plainPrefix !== prefix) {
        this.plainPrefix = prefix;
        this.output.write(
          (p ? "" : statusLine(state, columns) + "\n") +
            prefix +
            (p?.secret ? "" : sanitize(this.buffer.text)),
        );
      }
      return;
    }
    const rows = Math.max(1, this.output.rows || 24);
    const menuSize = Math.max(0, Math.min(rows - 2, 6));
    const offset = Math.max(0, this.selected - menuSize + 1);
    const frame = this.items
      .slice(offset, offset + menuSize)
      .map((item, i) =>
        fit((i + offset === this.selected ? "› " : "  ") + item.label, columns),
      );
    if (rows >= 2)
      frame.push(p ? fit(p.label, columns) : statusLine(state, columns));
    const editor = p?.editor ? this.buffer.row() : undefined;
    if (editor && editor.start > 0) {
      const prev = this.buffer.text.slice(0, editor.start - 1).split("\n");
      for (const row of prev.slice(
        Math.max(0, prev.length - Math.floor(menuSize / 2)),
      ))
        frame.push(fit("  " + row, columns));
    }
    const display = p?.secret
      ? { text: "", cursor: 0 }
      : (editor?.row ?? this.buffer).view(Math.max(1, columns - width(prefix)));
    frame.push(fit(prefix + display.text, columns));
    const inputRow = frame.length;
    if (editor && editor.end >= 0) {
      const following = this.buffer.text
        .slice(editor.end + 1)
        .split("\n", Math.min(rows - frame.length, 6));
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
    this.output.write(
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
    if (/^\/[^\s/]*$/.test(text)) {
      this.startIndex = 0;
      this.items = menu(
        text,
        this.options.recipient?.() ?? this.options.status().model,
        this.options.lang,
        this.options.unavailable,
      );
    } else if (this.options.complete) {
      const match = /(?:^|\s)@([^@\s]*)$/.exec(text);
      if (!match) return;
      const current = this.revision;
      this.startIndex = text.length - match[1].length - 1;
      this.options
        .complete(match[1])
        .then((matches) => {
          if (this.revision !== current) return;
          this.items = matches.slice(0, 100).map((s) => ({
            value: "@" + s,
            label: line(s),
          }));
          this.refresh();
        })
        .catch(() => {});
    }
  }
  private interrupt = () => {
    this.saved = undefined;
    this.position = this.history.length;
    if (this.active) this.active.abort();
    else if (!this.pending && !this.buffer.text) {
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
    const keys = this.decoder.feed(chunk);
    for (const key of keys) {
      if (this.closed) break;
      this.key(key);
    }
    this.timer = setTimeout(() => {
      for (const k of this.decoder.flush()) this.key(k);
    }, 70);
    this.timer.unref();
  };
  private key(k: Key) {
    const name =
      k.text === undefined
        ? (this.options.bindings?.[k.name] ?? k.name)
        : k.name;
    if (name === "ctrl+c" || name === "ctrl+d") {
      this.interrupt();
      return;
    }
    if (name === "ctrl+l" && !this.plain) {
      this.output.write("\x1b[2J\x1b[H");
      this.frame = [];
    } else if (name === "escape") {
      if (this.pending) this.answer(true);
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
      b.replace(
        b.text.slice(0, this.startIndex) +
          this.items[this.selected].value +
          (this.items[this.selected].value.startsWith("@") ? "" : " "),
      );
      b.text += rest;
      this.hideMenu();
    } else if (
      this.pending?.editor &&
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
            : new BufferLine(this.history[this.position]);
        if (this.plain) this.output.write("\n" + sanitize(this.buffer.text));
      }
    } else {
      const insert = ["alt+enter", "ctrl+j", "enter"].includes(name)
        ? "\n"
        : k.text;
      if (insert !== undefined) {
        this.buffer.insert(insert, k.name === "paste");
        if (this.plain && !this.pending?.secret)
          this.output.write(sanitize(insert));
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
    const text = this.buffer.value();
    this.hideMenu();
    this.buffer = new BufferLine();
    this.saved = undefined;
    if (!text.trim()) return;
    if (!/^\s*\/connect\b/.test(text)) {
      this.history.push(this.options.clean?.(text) ?? text);
      if (this.history.length > 100) this.history.shift();
      if (!this.plain) this.write("› " + text);
    }
    this.position = this.history.length;
    if (text.trim() === "/log") {
      this.print(this.log.slice(-20).join("\n"));
      return;
    }
    if (this.active) {
      const command = text.trim().replace(/^\/goal (pause|stop)$/, "/$1");
      try {
        if (["/pause", "/stop"].includes(command)) {
          this.paused = command === "/pause";
          this.active.abort(command.slice(1));
        } else if (this.options.steer && !/^\s*\/(?!\/)/.test(text))
          this.options.steer(text);
        else if (this.options.control?.(text.trim())) return;
        else {
          this.buffer = new BufferLine(text);
          this.write(
            this.tr("Занят · /log /pause /stop", "Busy · /log /pause /stop"),
          );
        }
      } catch (error) {
        this.buffer = new BufferLine(text);
        this.write("Не отправлено · " + String(error));
      }
      return;
    }
    if (this.dispatch) void this.execute(text);
  }
  private async execute(text: string) {
    const controller = (this.active = new AbortController());
    try {
      if ((await this.dispatch!(text, controller.signal)) === false)
        this.close();
    } catch (error) {
      this.write(
        controller.signal.aborted
          ? this.tr("Остановлено · /diff", "Stopped · /diff")
          : String(error),
      );
    } finally {
      this.active = undefined;
      if (this.closed) this.done?.();
      else if (this.paused) {
        this.paused = false;
        void this.execute("/pause");
      } else this.refresh();
    }
  }
}
