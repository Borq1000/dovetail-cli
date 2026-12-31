export interface FileTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  effect: "read" | "write";
}
export type Args = Record<string, unknown>;
export type Prepared = {
  diff: string;
  askOnce?: boolean;
  binding?: string;
  paths: string[];
  protected: boolean;
  apply: () => string;
};

const path = {
  type: "string",
  minLength: 1,
  maxLength: 2048,
  description: "Relative workspace path",
};
const directory = {
  ...path,
  minLength: 0,
  description: "Relative directory. Empty or omitted means project root",
};
const hash = {
  type: "string",
  pattern: "^[a-f0-9]{64}$",
  description: "SHA256 from read_file, defaults to last read",
};
const start = { type: "integer", minimum: 1 },
  query = { type: "string", minLength: 1, maxLength: 512 };
const content = { type: "string", maxLength: 1048576 };
function obj(properties: Args, required: string[] = []) {
  return { type: "object", properties, required, additionalProperties: false };
}
function read(
  name: string,
  description: string,
  properties: Args = {},
  required: string[] = [],
): FileTool {
  return {
    name,
    description,
    parameters: obj(properties, required),
    effect: "read",
  };
}
function write(
  name: string,
  description: string,
  properties: Args,
  required: string[],
): FileTool {
  return { ...read(name, description, properties, required), effect: "write" };
}
const edit = { path, hash, old: { ...content, minLength: 1 }, new: content };
const required = ["path", "old", "new"];
const pagination = {
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
};
const position = { line: start, column: start };
export const projectQueries = {
  code_search: "search",
  semantic_search: "semantic",
  definition: "definition",
  read_document: "document",
  symbols: "symbol",
  references: "references",
} as const;
export const fileTools: FileTool[] = [
  read(
    "read_file",
    "Read UTF-8 before editing. Omit start/end for small files. Prefer coherent ranges over consecutive single-line calls (1-based inclusive). LF content with bom and lineEndings metadata. Files over 1 MiB need start and end, read-only up to 16 MiB.",
    { path, start, end: start },
    ["path"],
  ),
  read(
    "list_directory",
    "List direct safe children including empty directories. Use {} at root. Optional fields: path, offset (integer >= 0), limit (integer 1-100).",
    { path: directory, ...pagination },
  ),
  read(
    "grep",
    "Search regular expression with context lines, bounded worker.",
    {
      path: directory,
      query,
      context: { type: "integer", minimum: 0, maximum: 5 },
      ignoreCase: { type: "boolean" },
    },
    ["query"],
  ),
  read("code_search", "Search indexed code", { path: directory, query }, [
    "query",
  ]),
  read(
    "semantic_search",
    "Rank source matches by relevance",
    { path: directory, query },
    ["query"],
  ),
  read(
    "definition",
    "Resolve symbol at line and column, one based.",
    { path, query, ...position },
    ["path", "line", "column"],
  ),
  read(
    "read_document",
    "Extract document text. ZIP, TAR, TGZ and CPIO list entries by default. CSV/TSV and XLSX accept inclusive range A2:D7 or rows 2:7 (header row 1). XLSX accepts a sheet name. Cached values only.",
    {
      path,
      query,
      line: start,
      sheet: { ...query, maxLength: 128 },
      range: { ...query, maxLength: 128 },
      member: {
        ...query,
        maxLength: 511,
        description:
          "Exact case-sensitive archive path to read in memory, e.g. docs/notes.txt. No recursive archives.",
      },
    },
    ["path"],
  ),
  read(
    "list_files",
    "List project files recursively. Use {} at the root. Only path is accepted. For pagination use list_directory.",
    { path: directory },
  ),
  read(
    "glob",
    "Find files matching a workspace-relative glob",
    { pattern: query },
    ["pattern"],
  ),
  read(
    "search_text",
    "Find literal text and line numbers",
    { path: directory, query },
    ["query"],
  ),
  read("symbols", "Find declarations by name fragment", {
    path: directory,
    query,
  }),
  read(
    "references",
    "Find identifier references. For precise results include path, line and column (one based).",
    { path: directory, query, ...position },
    ["query"],
  ),
  read(
    "git_status",
    "Workspace status. Renames as delete/add, submodule pointers only. Use {}.",
  ),
  read(
    "git_diff",
    "Compare HEAD to worktree including untracked text (head, default), HEAD to index (staged) or index to worktree (unstaged). Offset counts files.",
    {
      path,
      source: { type: "string", enum: ["head", "staged", "unstaged"] },
      ...pagination,
    },
  ),
  read("git_log", "Recent commits under workspace"),
  read(
    "git_log_page",
    "Workspace history. Follow next offset even on pages with only hidden changes.",
    pagination,
  ),
  read(
    "git_status_page",
    "Page through visible status rows. Renames as delete/add, submodule pointers only.",
    pagination,
  ),
  read(
    "git_show",
    "Commit details and changed paths",
    { commit: { type: "string", pattern: "^(HEAD|[0-9a-fA-F]{4,64})$" } },
    ["commit"],
  ),
  write(
    "replace_text",
    "After read_file in a previous turn, change one exact unique visible unredacted old substring to a DIFFERENT new value. Omit hash to use the last read version.",
    edit,
    required,
  ),
  write(
    "replace_lines",
    "Replace complete lines (inclusive) shown by read_file in a previous turn. Read again if folded, truncated or redacted. Omit hash by default. Supply replacement lines without a trailing newline.",
    { path, hash, start, end: start, content: { ...content, minLength: 1 } },
    ["path", "start", "end", "content"],
  ),
  write(
    "apply_patch",
    "Apply ordered unique replacements within visible unredacted text returned by read_file in a previous turn. Keep all changes within one file per call. Multi-file batches require additional user approval.",
    {
      changes: {
        type: "array",
        items: obj(edit, required),
        minItems: 1,
        maxItems: 50,
      },
    },
    ["changes"],
  ),
  write("create_directory", "Create an unused directory", { path }, ["path"]),
  write("remove_directory", "Remove an empty directory only", { path }, [
    "path",
  ]),
  write(
    "copy_file",
    "Copy unredacted UTF-8 locally to an unused path without returning the content. No read_file needed. A previous read or supplied hash must still match.",
    { path, to: path, hash },
    ["path", "to"],
  ),
  write(
    "write_file",
    "Rewrite a fully read UTF-8 file. Exact bytes including BOM and newlines.",
    { path, content, hash },
    ["path", "content"],
  ),
  write(
    "apply_unified_diff",
    "Apply exact unified hunks to a fully read file. No creates, rename or deletion. Multi-file or large diffs require additional user approval. For a small exact edit prefer replace_text or replace_lines.",
    { patch: content },
    ["patch"],
  ),
  write(
    "apply_file_diff",
    "One reviewed transaction for 1–50 paths. Use --- a/path and +++ b/path, exact @@ hunks, /dev/null for creation or full deletion, differing paths for moves. Fully read all sources in previous turns. No overwrite of destinations. Always requires one-time approval.",
    { patch: { ...content, minLength: 1, maxLength: 120000 } },
    ["patch"],
  ),
  write(
    "create_file",
    "Create a new UTF-8 file. A diff over 250 lines including its header requires protected approval, which may be unavailable to a worker.",
    { path, content },
    ["path", "content"],
  ),
  write(
    "move_file",
    "Move a previously read file to an unused path",
    { path, to: path, hash },
    ["path", "to"],
  ),
  write("delete_file", "Remove a previously read file", { path, hash }, [
    "path",
  ]),
];
