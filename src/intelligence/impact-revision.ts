import { lstatSync } from "node:fs";
import { readChecked, safePath } from "../security/path.js";
import { sha } from "../tools/files.js";

// Private worker evidence, never part of a model message or persisted report.
// null pins absence (deletion, or a higher-priority CODEOWNERS not present).
// A path-only scope row, e.g. a directory, has no source hash.
export type ImpactRevision = { path: string; hash?: string | null }[];

export function verifyImpact(root: string, revision: ImpactRevision) {
  try {
    for (const { path, hash } of revision) {
      const resolved = safePath(root, path);
      if (typeof hash !== "string") {
        const present = !!lstatSync(resolved, { throwIfNoEntry: false });
        if (present !== (hash !== null)) throw Error();
      } else if (sha(readChecked(resolved, 192 * 1024)) !== hash) throw Error();
    }
  } catch {
    throw Error(
      "Impact context changed or access revoked. Refresh the plan or review.",
    );
  }
}
