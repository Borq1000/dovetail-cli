export interface FileTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  effect: "read" | "write";
}
export type Args = Record<string, unknown>;
export type Prepared = {
  diff: string;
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
export const fileTools: FileTool[] = [
  read(
    "read_file",
    "Read UTF-8 lines (1-based inclusive) and obtain version before editing",
    { path, start, end: start },
    ["path"],
  ),
  read(
    "list_files",
    "List project files recursively. Omit path for the workspace root.",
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
    "Find lexical identifier occurrences including declarations",
    { path: directory, query },
    ["query"],
  ),
  read(
    "git_status",
    "Show changed files under workspace. No parameters. Use {}.",
  ),
  read("git_diff", "Show worktree changes relative to HEAD", { path }),
  read("git_log", "Recent commits under workspace"),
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
  write("create_file", "Create new UTF-8 file", { path, content }, [
    "path",
    "content",
  ]),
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
