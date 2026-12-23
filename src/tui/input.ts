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
const begin = "\x1b[200~",
  end = "\x1b[201~";

// One event per paste, even if the terminal splits a delimiter over reads.
export class Decoder {
  private pending = "";
  private paste = false;
  feed(chunk: string): Key[] {
    if (
      chunk === "\x03" ||
      (!this.paste && !chunk.includes("\x1b") && chunk.includes("\x03"))
    ) {
      this.pending = "";
      this.paste = false;
      return [{ name: "ctrl+c" }];
    }
    if (
      !this.paste &&
      !this.pending &&
      !chunk.includes("\x1b") &&
      /[\r\n]/.test(chunk) &&
      chunk.replace(/\r\n?/g, "\n").length > 1
    )
      return [{ name: "paste", text: sanitize(chunk, true) }];
    this.pending += chunk;
    const keys: Key[] = [];
    while (this.pending) {
      const s = this.pending;
      if (this.paste) {
        const i = s.indexOf(end);
        if (i < 0) break;
        keys.push({ name: "paste", text: sanitize(s.slice(0, i), true) });
        this.pending = s.slice(i + end.length);
        this.paste = false;
      } else if (s.startsWith(begin)) {
        this.paste = true;
        this.pending = s.slice(begin.length);
      } else if (s[0] === "\x1b") {
        const sequence = /^\x1b(\[[0-?]*[ -/]*[@-~]|O.|[^O[])/s.exec(s);
        if (!sequence) break;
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
  constructor(initial = "") {
    this.replace(initial);
  }
  replace(text: string) {
    this.pasted = false;
    this.text = text;
    this.cursor = text.length;
  }
  insert(text: string, paste = false) {
    this.pasted ||=
      paste && !/^\s*\/\S+\s/.test(this.text.slice(0, this.cursor));
    this.text =
      this.text.slice(0, this.cursor) + text + this.text.slice(this.cursor);
    this.cursor += text.length;
  }
  edit(key: string) {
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
        break;
      case "ctrl+u":
        this.replace("");
        break;
      case "backspace":
        this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
        this.cursor = prev;
        break;
    }
    if (!this.text) this.pasted = false;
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
      const desired = width(line(row.text.slice(0, row.cursor)));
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
    return this.pasted && this.text.trimStart().startsWith("/")
      ? "/" + this.text.trimStart()
      : this.text;
  }
  view(max: number) {
    const segments = segmenter.segment(this.text);
    let left = "",
      used = 0,
      i = this.cursor;
    while (i > 0) {
      const part = segments.containing(i - 1)!;
      const s = line(part.segment);
      if (used + width(s) > max - 1) break;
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
