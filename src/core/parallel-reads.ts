// Shared by the scheduler and the JSONL validator. Paths are available only
// at dispatch, where the scheduler also checks for aliases of the same file.
const names = new Set([
  "read_file",
  "list_directory",
  "list_files",
  "glob",
  "grep",
  "search_text",
]);

export function parallelRead(name: string) {
  return names.has(name);
}
