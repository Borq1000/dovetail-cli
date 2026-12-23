import type { Theme } from "./index.js";
import { sanitize } from "./input.js";

const keywords = new Set(
  "async await export import from default public private const let var function class interface type extends new this typeof instanceof if else while try catch finally throw for in of do switch case break continue return def elif except raise with as is and or not pass lambda func go range package struct select map defer chan nil true false True False None null undefined select insert update delete join where group order by table create alter values into limit count"
    .split(" ")
    .map((k) => k.toLowerCase()),
);
const color = (n: number, s: string) => "\x1b[" + n + "m" + s + "\x1b[0m";
function code(row: string, lang: string, light: boolean) {
  if (lang === "diff" || lang === "patch") return diff(row);
  // Scan once from left to right. No user text is emitted as a terminal command.
  const matches = /[\w$]+|["'`]|\/\/|#|--/g;
  let out = "",
    cursor = 0;
  for (let m = matches.exec(row); m; m = matches.exec(row)) {
    const token = m[0];
    out += row.slice(cursor, m.index);
    if (
      (token === "#" &&
        ["py", "python", "bash", "sh", "powershell", ""].includes(lang)) ||
      token === "//" ||
      (token === "--" && lang === "sql")
    ) {
      return out + color(light ? 35 : 90, row.slice(m.index));
    }
    if (token === '"' || token === "'" || token === "`") {
      let end = matches.lastIndex;
      while (end < row.length) {
        const c = row[end++];
        if (c === token) break;
        if (c === "\\") end++;
      }
      out += color(light ? 32 : 92, row.slice(m.index, end));
      matches.lastIndex = end;
    } else if (keywords.has(token.toLowerCase()))
      out += color(light ? 34 : 96, token);
    else if (/^[0-9]/.test(token)) out += color(light ? 35 : 95, token);
    else out += token;
    cursor = matches.lastIndex;
  }
  return out + row.slice(cursor);
}
function diff(row: string) {
  if (row.startsWith("+") || row.startsWith("✓")) return color(32, row);
  if (row.startsWith("-") || row.startsWith("×")) return color(31, row);
  if (row.startsWith("@@")) return color(36, row);
  return row;
}
export class Painter {
  private fence?: string;
  reset() {
    this.fence = undefined;
  }
  render(text: string, theme: Theme) {
    const clean = sanitize(text);
    if (theme === "plain") {
      this.reset();
      return clean;
    }
    const light = theme === "light";
    return clean
      .split("\n")
      .map((row) => {
        const fence = /^ {0,3}```([\w+-]*)\s*$/.exec(row);
        if (fence) {
          this.fence =
            this.fence === undefined ? fence[1].toLowerCase() : undefined;
          return color(36, row);
        }
        if (this.fence !== undefined) return code(row, this.fence, light);
        if (/^#{1,6} /.test(row)) return color(1, row);
        if (/^[-+✓×]|^@@/.test(row)) return diff(row);
        if (/^> /.test(row)) return color(light ? 35 : 96, row);
        return row.replace(/`[^`\n]+`|\*\*[^*]+\*\*/g, (match) =>
          color(match[0] === "*" ? 1 : light ? 34 : 96, match),
        );
      })
      .join("\n");
  }
}
