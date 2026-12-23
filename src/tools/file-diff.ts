// The general-purpose diff parser tolerates unknown metadata and trailing
// prose. A missing or misinterpreted header here could remove a file, so
// consume the complete input and only support an explicit text dialect.
type Line = { op: string; text: string; eol: string };
type Hunk = { from: number; to: number; lines: Line[] };
export type FileDiff = {
  path: string;
  operation: "create" | "edit" | "delete" | "move";
  to?: string;
  hunks: Hunk[];
};

function invalid(): never {
  throw Error(
    "Invalid or unsupported file diff. Use exact --- a/ and +++ b/ headers and counted text hunks",
  );
}

function filename(header: string, side: "a" | "b") {
  if (header === "/dev/null") return null;
  if (!header.startsWith(side + "/")) invalid();
  const path = header.slice(2);
  if (
    path.length > 2048 ||
    /[\x00-\x1f\\"]/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    invalid();
  return path;
}

export function parseFileDiff(input: string): FileDiff[] {
  const raw = input.split("\n");
  if (raw.at(-1) === "") raw.pop();
  const files: FileDiff[] = [];
  let i = 0;
  const peek = () => raw[i]?.replace(/\r$/, "") ?? "";
  const take = (prefix: string) => {
    const line = peek();
    if (!line.startsWith(prefix)) invalid();
    i++;
    return line.slice(prefix.length);
  };
  while (i < raw.length) {
    if (files.length >= 50) throw Error("Expected 1–50 file sections");
    if (peek() === "=".repeat(67)) i++;
    const git = peek().startsWith("diff --git ")
      ? take("diff --git ")
      : undefined;
    let mode: "create" | "delete" | undefined;
    let rename: { from: string; to: string; unchanged: boolean } | undefined;
    if (git !== undefined) {
      if (peek() === "new file mode 100644") {
        mode = "create";
        i++;
      } else if (peek() === "deleted file mode 100644") {
        mode = "delete";
        i++;
      } else if (/^similarity index (?:[0-9]{1,2}|100)%$/.test(peek())) {
        const unchanged = peek() === "similarity index 100%";
        i++;
        rename = {
          from: take("rename from "),
          to: take("rename to "),
          unchanged,
        };
      }
      if (/^index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: 100644)?$/.test(peek()))
        i++;
    }
    const before = filename(
      rename?.unchanged ? "a/" + rename.from : take("--- "),
      "a",
    );
    const after = filename(
      rename?.unchanged ? "b/" + rename.to : take("+++ "),
      "b",
    );
    const path = before ?? after;
    if (!path) invalid();
    const operation = !before
      ? "create"
      : !after
        ? "delete"
        : before === after
          ? "edit"
          : "move";
    if (
      (mode && mode !== operation) ||
      (rename &&
        (operation !== "move" ||
          before !== rename.from ||
          after !== rename.to)) ||
      (git !== undefined && git !== "a/" + path + " b/" + (after ?? path))
    )
      invalid();
    const hunks: Hunk[] = [];
    while (peek().startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(
        peek(),
      );
      if (!m || rename?.unchanged) invalid();
      i++;
      let oldCount = Number(m[2] ?? 1),
        newCount = Number(m[4] ?? 1);
      const from = Number(m[1]) - Number(oldCount > 0);
      const to = Number(m[3]) - Number(newCount > 0);
      if (
        ![from, to, oldCount, newCount].every(Number.isSafeInteger) ||
        from < 0 ||
        to < 0 ||
        (!oldCount &&
          !newCount &&
          (from ||
            to ||
            hunks.length ||
            (operation !== "create" && operation !== "delete")))
      )
        invalid();
      const lines: Line[] = [];
      while (oldCount || newCount) {
        const line = peek();
        const op = line[0];
        if (op !== "-" && op !== "+" && op !== " ") invalid();
        if (op !== "+" && --oldCount < 0) invalid();
        if (op !== "-" && --newCount < 0) invalid();
        if (
          (operation === "create" && op !== "+") ||
          (operation === "delete" && op !== "-")
        )
          invalid();
        let eol = raw[i++].endsWith("\r") ? "\r\n" : "\n";
        if (peek() === "\\ No newline at end of file") {
          eol = "";
          i++;
        }
        lines.push({ op, text: line.slice(1), eol });
      }
      hunks.push({ from, to, lines });
    }
    if (!hunks.length && !rename?.unchanged) invalid();
    files.push({ path, operation, to: after ?? undefined, hunks });
  }
  return files;
}

export function applyFileDiff(text: string, patch: FileDiff) {
  if (patch.operation === "move" && !patch.hunks.length) return text;
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = text.slice(bom.length);
  const lines = source ? source.split(/(?<=\n)/) : [];
  const eol = source.match(/\r?\n/)?.[0];
  const output: string[] = [];
  let cursor = 0;
  for (const hunk of patch.hunks) {
    if (
      hunk.from < cursor ||
      hunk.from > lines.length ||
      hunk.to !== output.length + hunk.from - cursor
    )
      throw Error("Conflict: expected exact unified hunk coordinates");
    while (cursor < hunk.from) output.push(lines[cursor++]);
    for (const line of hunk.lines) {
      if (line.op === "+") {
        const inserted =
          !output.length && bom ? line.text.replace(/^\uFEFF/, "") : line.text;
        output.push(inserted + (line.eol && (eol ?? line.eol)));
        continue;
      }
      // read_file omits the UTF-8 BOM, while a generated diff may include it.
      const first = cursor === 0;
      const actual = lines[cursor++];
      const body = actual?.replace(/\r?\n$/, "");
      if (
        actual === undefined ||
        actual.endsWith("\n") !== !!line.eol ||
        (body !== line.text && !(first && bom && bom + body === line.text))
      )
        throw Error(
          "Conflict: expected exact unified hunk content and terminal newline",
        );
      if (line.op === " ") output.push(actual);
    }
  }
  while (cursor < lines.length) output.push(lines[cursor++]);
  if (patch.operation === "delete") {
    if (output.length) throw Error("Deletion requires a complete preimage");
    return "";
  }
  if (output.some((line, n) => n + 1 < output.length && !line.endsWith("\n")))
    invalid();
  return bom + output.join("");
}
