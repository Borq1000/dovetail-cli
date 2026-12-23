import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { safePath, readChecked, type ProcessSpec } from "./security/index.js";
import { join } from "node:path";

const excluded = new Set([
  "node_modules",
  ".git",
  ".venv",
  "__pycache__",
  ".pytest_cache",
]);
export function excludedFromRevision(name: string) {
  return excluded.has(process.platform === "win32" ? name.toLowerCase() : name);
}

/** Content witness for the accessible source tree. Refuse incomplete enumeration. */
export function revision(root: string) {
  const hash = createHash("sha256");
  let remaining = 128 * 1024 * 1024,
    count = 0;
  function walk(dir: string) {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      if (excludedFromRevision(item.name)) continue;
      if (++count > 30000) throw Error("Verification file limit");
      let path: string;
      try {
        path = safePath(root, join(dir, item.name));
      } catch {
        continue;
      }
      if (item.isDirectory()) walk(path);
      else if (item.isFile()) {
        const data = readChecked(path, remaining);
        remaining -= data.length;
        hash.update(JSON.stringify([path, data.length])).update(data);
      }
    }
  }
  walk(root);
  return hash.digest("hex");
}
export function suite(spec: ProcessSpec, output: string, success: boolean) {
  const command = [spec.executable, ...spec.argv].join(" ");
  if (
    !/^(?:npm(?:\.cmd)? (?:test|run test)|pnpm test|yarn test|node --test|pytest|python(?:3)? -m (?:pytest|unittest)|go test|cargo test|vitest run)(?: |$)/.test(
      command,
    )
  )
    return false;
  if (
    spec.argv.some((x) =>
      /^(?:-h|--help|--version|--collect-only|--co|--list|--dry-run|--no-run|--eval|--import|--require|-e|-r)(?:=|$)/.test(
        x,
      ),
    )
  )
    return false;
  if (!success) return true;
  return /\bRan [1-9]\d* tests?\b|\b[1-9]\d* passed\b|(?:^|\n)[#ℹ ]*pass [1-9]\d*\b|(?:^|\n)ok\s+\S+\s+\d+(?:\.\d+)?s\b(?!.*\[no tests to run\])|Tests:\s+.*[1-9]\d* passed|Tests\s+[1-9]\d* passed/.test(
    output,
  );
}
