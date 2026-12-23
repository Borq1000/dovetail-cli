import width from "string-width";
import { stripVTControlCharacters } from "node:util";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function sanitize(text: string, preserveTabs = false) {
  return stripVTControlCharacters(text.replace(/\r\n?/g, "\n")).replace(
    /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    (ch) => (ch === "\t" ? (preserveTabs ? ch : "    ") : ""),
  );
}
export function line(text: string) {
  return sanitize(text).replace(/\n/g, " ↵ ");
}
export function fit(text: string, max: number) {
  let used = 0,
    out = "";
  for (const { segment } of segmenter.segment(line(text))) {
    used += width(segment);
    if (used > max) break;
    out += segment;
  }
  return out;
}

export type Key = { name: string; text?: string };
const escapes: Record<string, string> = {
  "[17~": "f6",
  "[5~": "pageup",
  "[6~": "pagedown",
  "[A": "up",
  "[B": "down",
  "[C": "right",
  "[D": "left",
  "[H": "home",
  "[F": "end",
  OH: "home",
  OF: "end",
  OA: "up",
  OB: "down",
  OC: "right",
  OD: "left",
  "[1~": "home",
  "[4~": "end",
  "[3~": "delete",
  "\r": "alt+enter",
  "\n": "alt+enter",
  "[13;3u": "alt+enter",
  "[27;3;13~": "alt+enter",
};
const controls: Record<string, string> = {
  "\r": "enter",
  "\n": "ctrl+j",
  "\t": "tab",
  "\x7f": "backspace",
  "\x08": "backspace",
};

// Raw TTY input has a single code for each of these key pairs. Additional
// shortcuts for the same action (e.g. Ctrl+G for Alt+Enter) are valid.
const aliases = new Map([
  ["ctrl+i", "tab"],
  ["ctrl+m", "enter"],
  ["ctrl+h", "backspace"],
]);
const actions = new Set([
  ...Object.values(escapes),
  ...Object.values(controls),
  "escape",
  "ctrl+a",
  "ctrl+c",
  "ctrl+d",
  "ctrl+e",
  "ctrl+l",
  "ctrl+o",
  "ctrl+p",
  "ctrl+s",
  "ctrl+u",
]);
export function resolveBindings(settings: Record<string, string> = {}) {
  const bindings = new Map<string, string>();
  const conflicts = new Set<string>();
  const unknown = new Set<string>();
  const canonical = (key: string) => aliases.get(key) ?? key;
  for (const [source, action] of Object.entries(settings)) {
    const key = canonical(source.trim().toLowerCase());
    const value = canonical(action.trim().toLowerCase());
    if (
      (!actions.has(key) && !/^ctrl\+[a-z]$/.test(key)) ||
      !actions.has(value)
    ) {
      unknown.add(key);
    } else if (
      conflicts.has(key) ||
      (bindings.has(key) && bindings.get(key) !== value)
    ) {
      bindings.delete(key);
      conflicts.add(key);
    } else bindings.set(key, value);
  }
  const reachable = new Set(bindings.values());
  for (const key of bindings.keys()) {
    if (actions.has(key) && !reachable.has(key)) conflicts.add(key);
  }
  const review = bindings.has("ctrl+o")
    ? [...bindings].find(([, action]) => action === "ctrl+o")?.[0]
    : "ctrl+o";
  const reviewKey = review?.toUpperCase().replace(/^CTRL\+/, "Ctrl+");
  return { bindings, conflicts, unknown, reviewKey };
}

const begin = "\x1b[200~",
  end = "\x1b[201~";
const pasteLimit = 1024 * 1024;

// One event per paste, even if the terminal splits a delimiter over reads.
export class Decoder {
  private pending = "";
  private afterEscape = false;
  private paste?: { text: string; bytes: number };
  private discard?: "limit" | "changed";
  get pasting() {
    return (
      !!this.paste ||
      (this.pending.length > 1 && begin.startsWith(this.pending))
    );
  }
  // A change of input owner must not deliver the tail to the new prompt.
  discardPaste() {
    if (this.pasting || this.pending === "\x1b" || this.afterEscape)
      this.discard ??= "changed";
    if (this.paste) this.paste.text = "";
  }
  feed(chunk: string): Key[] {
    // A standalone Esc may already have dismissed a menu. Still recognize
    // the rest of a delayed paste opener before interpreting any payload.
    if (this.afterEscape) {
      if (
        chunk.startsWith("[") &&
        (begin.startsWith("\x1b" + chunk) || chunk.startsWith(begin.slice(1)))
      )
        this.pending = "\x1b";
      else this.discard = undefined;
    }
    this.afterEscape = false;
    if (
      chunk === "\x03" ||
      (!this.pasting &&
        !this.pending &&
        !chunk.includes("\x1b") &&
        chunk.includes("\x03"))
    ) {
      this.pending = "";
      this.paste = undefined;
      this.discard = undefined;
      return [{ name: "ctrl+c" }];
    }
    if (
      !this.paste &&
      !this.pending &&
      !chunk.includes("\x1b") &&
      /[\r\n]/.test(chunk) &&
      chunk.replace(/\r\n?/g, "\n").length > 1
    )
      return Buffer.byteLength(chunk) > pasteLimit
        ? [{ name: "paste-overflow" }]
        : [{ name: "paste", text: sanitize(chunk, true) }];
    this.pending += chunk;
    const keys: Key[] = [];
    while (this.pending) {
      const s = this.pending;
      if (this.paste) {
        const i = s.indexOf(end);
        // Search each read once. Carry only a possible prefix of the closing
        // delimiter or a high surrogate split before UTF-8 byte accounting.
        let length = i < 0 ? s.length : i;
        if (i < 0) {
          for (let n = Math.min(end.length - 1, length); n > 0; n--) {
            if (s.endsWith(end.slice(0, n))) {
              length -= n;
              break;
            }
          }
          if (length === s.length && /[\ud800-\udbff]$/.test(s)) length--;
        }
        const paste = this.paste;
        if (!this.discard && length) {
          const part = s.slice(0, length);
          paste.bytes += Buffer.byteLength(part);
          if (paste.bytes > pasteLimit) {
            this.discard = "limit";
            paste.text = "";
            keys.push({ name: "paste-overflow" });
          } else paste.text += part;
        }
        if (i < 0) {
          this.pending = s.slice(length);
          break;
        }
        this.paste = undefined;
        // The next paste may already have started in the same read.
        this.pending = s.slice(i + end.length);
        if (this.discard) {
          if (this.discard === "changed")
            keys.push({ name: "paste-discarded" });
          this.discard = undefined;
          continue;
        }
        keys.push({ name: "paste", text: sanitize(paste.text, true) });
      } else if (s.startsWith(begin)) {
        this.paste = { text: "", bytes: 0 };
        this.pending = s.slice(begin.length);
      } else if (s[0] === "\x1b") {
        const sequence = /^\x1b(\[[0-?]*[ -/]*[@-~]|O.|[^O[])/s.exec(s);
        if (!sequence) break;
        this.discard = undefined;
        this.pending = s.slice(sequence[0].length);
        const name = escapes[sequence[1]];
        if (name) keys.push({ name });
      } else if (s.charCodeAt(0) < 32 || s[0] === "\x7f") {
        keys.push({
          name:
            controls[s[0]] ??
            "ctrl+" + String.fromCharCode(s.charCodeAt(0) + 96),
        });
        this.pending = s.slice(s.startsWith("\r\n") ? 2 : 1);
      } else {
        const part = /^[^\x00-\x1f\x7f]+/.exec(s)![0];
        this.pending = s.slice(part.length);
        keys.push({ name: "text", text: sanitize(part) });
      }
    }
    return keys;
  }
  flush(): Key[] {
    if (this.pending.startsWith("\x1b") && !this.paste) {
      if (this.pending.length > 1 && begin.startsWith(this.pending)) return [];
      this.afterEscape = this.pending === "\x1b";
      if (!this.afterEscape) this.discard = undefined;
      this.pending = "";
      return [{ name: "escape" }];
    }
    return [];
  }
}

export class BufferLine {
  cursor = 0;
  text = "";
  pasted = false;
  expanded = false;
  private command?: string;
  private preferredColumn?: number;
  private metrics?: { bytes: number; rows: number };
  constructor(initial = "") {
    this.replace(initial);
  }
  toString() {
    return this.text;
  }
  // Store the visible, redacted draft, keeping the slash escape exclusively
  // at the dispatch boundary. A recalled paste remains a paste after edits.
  copy(text = this.text) {
    const b = new BufferLine(text);
    b.pasted = this.pasted;
    if (this.command && text.startsWith(this.command)) b.command = this.command;
    return b;
  }
  replace(text: string) {
    this.pasted = false;
    this.command = undefined;
    this.expanded = false;
    this.metrics = undefined;
    this.preferredColumn = undefined;
    this.text = text;
    this.cursor = text.length;
  }
  private edited() {
    this.metrics = undefined;
    this.preferredColumn = undefined;
    if (!this.text) return this.replace("");
    if (this.command && !this.text.startsWith(this.command))
      this.command = undefined;
    // Inserting a joiner or deleting a separator can merge two graphemes.
    if (this.cursor > 0 && this.cursor < this.text.length) {
      const active = segmenter.segment(this.text).containing(this.cursor)!;
      if (active.index < this.cursor)
        this.cursor = active.index + active.segment.length;
    }
  }
  insert(text: string, paste = false) {
    if (paste && !this.pasted) {
      // Permit a command only if the user already typed it and a separator.
      this.command = /^\s*\/\S+\s/.exec(this.text.slice(0, this.cursor))?.[0];
      this.pasted = true;
    }
    if (this.pasted) this.expanded = !paste;
    this.text =
      this.text.slice(0, this.cursor) + text + this.text.slice(this.cursor);
    this.cursor += text.length;
    this.edited();
  }
  edit(key: string) {
    this.preferredColumn = undefined;
    if (
      this.pasted &&
      [
        "home",
        "end",
        "ctrl+a",
        "ctrl+e",
        "left",
        "right",
        "delete",
        "backspace",
      ].includes(key)
    )
      this.expanded = true;
    const parts = segmenter.segment(this.text);
    const prev = parts.containing(this.cursor - 1)?.index ?? 0;
    const active = parts.containing(this.cursor);
    const next = active ? active.index + active.segment.length : this.cursor;
    switch (key) {
      case "home":
      case "ctrl+a":
        this.cursor = 0;
        break;
      case "end":
      case "ctrl+e":
        this.cursor = this.text.length;
        break;
      case "left":
        this.cursor = prev;
        break;
      case "right":
        this.cursor = next;
        break;
      case "delete":
        this.text = this.text.slice(0, this.cursor) + this.text.slice(next);
        this.edited();
        break;
      case "ctrl+u":
        this.replace("");
        break;
      case "backspace":
        this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
        this.cursor = prev;
        this.edited();
        break;
    }
  }
  row() {
    const start = this.text.slice(0, this.cursor).lastIndexOf("\n") + 1;
    const end = this.text.indexOf("\n", this.cursor);
    const row = new BufferLine(
      this.text.slice(start, end < 0 ? undefined : end),
    );
    row.cursor = this.cursor - start;
    return { start, row, end };
  }
  move(key: string) {
    const { start, row, end } = this.row();
    if (key === "home" || key === "end") this.preferredColumn = undefined;
    if (key === "home") {
      this.cursor = start;
      return;
    }
    if (key === "end") {
      this.cursor = start + row.text.length;
      return;
    }
    if ((key === "up" && start > 0) || (key === "down" && end >= 0)) {
      this.cursor = key === "up" ? start - 1 : end + 1;
      const target = this.row();
      const desired = (this.preferredColumn ??= width(
        line(row.text.slice(0, row.cursor)),
      ));
      let columns = 0;
      this.cursor = target.start;
      for (const { segment } of segmenter.segment(target.row.text)) {
        columns += width(line(segment));
        if (columns > desired) break;
        this.cursor += segment.length;
      }
    }
  }
  value() {
    return this.pasted && !this.command && this.text.trimStart().startsWith("/")
      ? "/" + this.text.trimStart()
      : this.text;
  }
  summary(lang: "en" | "ru" = "ru") {
    if (!this.pasted) return;
    if (!this.metrics) {
      let rows = 1;
      for (
        let i = this.text.indexOf("\n");
        i >= 0;
        i = this.text.indexOf("\n", i + 1)
      )
        rows++;
      this.metrics = { bytes: Buffer.byteLength(this.text), rows };
    }
    const { bytes, rows } = this.metrics;
    if (bytes < 4096 && rows < 8) return;
    const label = lang === "en" ? "Paste" : "Вставка";
    const units = lang === "en" ? "lines" : "стр.";
    const tokens = lang === "en" ? "tokens" : "ток.";
    return (
      (this.command ?? "") +
      "[" +
      label +
      " " +
      bytes +
      " B · " +
      rows +
      " " +
      units +
      " · ~" +
      bytes +
      " " +
      tokens +
      "]"
    );
  }
  view(max: number) {
    const segments = segmenter.segment(this.text);
    const active = segments.containing(this.cursor);
    const reserved = active ? Math.max(1, width(line(active.segment))) : 1;
    let left = "",
      used = 0,
      i = this.cursor;
    while (i > 0) {
      const part = segments.containing(i - 1)!;
      const s = line(part.segment);
      if (used + width(s) > max - reserved) break;
      used += width(s);
      left = s + left;
      i = part.index;
    }
    return {
      text: left + fit(this.text.slice(this.cursor), max - used),
      cursor: used,
    };
  }
}
