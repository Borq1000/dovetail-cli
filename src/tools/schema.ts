export interface FileTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  effect: "read" | "write";
}
export type Args = Record<string, unknown>;
export type Prepared = {
  diff: string;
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
  read("list_files", "List files recursively under path", { path }),
  read(
    "glob",
    "Find files matching a workspace-relative glob",
    { pattern: query },
    ["pattern"],
  ),
  read("search_text", "Find literal text and line numbers", { path, query }, [
    "query",
  ]),
  read("symbols", "Find declarations by name fragment", { path, query }),
  read(
    "references",
    "Find lexical identifier occurrences including declarations",
    { path, query },
    ["query"],
  ),
  read("git_status", "Show changed files under workspace"),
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
    "Replace one unique literal after read_file",
    edit,
    required,
  ),
  write(
    "apply_patch",
    "Batch unique literal replacements in order after reading all files",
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
