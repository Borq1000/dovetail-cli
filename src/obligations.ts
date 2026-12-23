import { excludedFromRevision } from "./evidence.js";
import { relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { readChecked, safePath } from "./security/index.js";
import type { Goal, Check } from "./core/index.js";

type ArtifactKind =
  "append" | "file" | "sha256" | "contains" | "maxBytes" | "exists";
type Criterion =
  | { kind: ArtifactKind; path: string; expected: string }
  | {
      kind: "command" | "regression" | "output";
      command: string;
      expected: string;
    }
  | { kind: "human" | "review"; expected: string };

export type Evaluation = {
  policy?: 2;
  revision: string;
  criteria: Criterion[];
  missing: string[];
  pending: string[];
  passed: number[];
  // A digest proves which bytes were observed without retaining the file body.
  artifacts: { path: string; sha256: string; bytes: number }[];
};

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Evidence may only refer to readable files included in the revision. */
export function readArtifact(root: () => string, path: string) {
  if (path.split(/[\\/]/).includes("..")) throw Error("Invalid artifact path");
  const base = root();
  const absolute = safePath(base, path);
  if (relative(base, absolute).split(sep).some(excludedFromRevision))
    throw Error("Artifact excluded from revision");
  const data = readChecked(absolute, 4 * 1024 * 1024);
  return { data, digest: sha(data) };
}

function criterion(input: string): Criterion {
  const value = input.trim();
  const field = value.indexOf(":");
  const kind = field < 0 ? "" : value.slice(0, field);
  const arg = value.slice(field + 1).trim();
  if (!value || !arg) throw Error("Empty criterion");
  if (kind === "human" || kind === "review") return { kind, expected: arg };
  if (kind === "regression")
    return { kind, command: arg, expected: "fail then pass" };
  if (kind === "exists") return { kind, path: arg, expected: "exists" };
  if (
    kind === "append" ||
    kind === "file" ||
    kind === "sha256" ||
    kind === "contains" ||
    kind === "maxBytes" ||
    kind === "output"
  ) {
    const equal = arg.indexOf("=");
    if (equal <= 0) throw Error("Expected " + kind + ":name=value");
    const name = arg.slice(0, equal).trim();
    let expected = arg.slice(equal + 1);
    if (expected.startsWith('"')) {
      const literal = JSON.parse(expected);
      if (typeof literal !== "string") throw Error("Expected JSON string");
      expected = literal;
    }
    if (!name || (!expected && kind !== "file"))
      throw Error("Missing criterion value");
    if (kind === "append" && !/^[1-9][0-9]{0,6}:[a-f0-9]{64}$/.test(expected))
      throw Error("Expected append:path=byteCount:sha256");
    if (kind === "sha256" && !/^[0-9a-f]{64}$/.test(expected))
      throw Error("Expected lowercase SHA256");
    if (
      kind === "maxBytes" &&
      (!/^\d+$/.test(expected) || !Number.isSafeInteger(Number(expected)))
    )
      throw Error("Expected byte limit");
    if (kind === "output") return { kind, command: name, expected };
    return { kind, path: name, expected };
  }
  if (value === "*")
    return {
      kind: "human",
      expected: "Confirm objective (wildcard test is insufficient)",
    };
  return { kind: "command", command: value, expected: "exit 0" };
}

type Contract = Pick<Goal, "objective" | "acceptanceChecks" | "constraints"> &
  Partial<Pick<Goal, "artifacts">>;

/** Only narrow, unambiguous forms can supply a machine-checkable contract.
 * Free text, review and constraints require a separate user decision. */
export function criteria(goal: Contract, machineContract = false): Criterion[] {
  const list = goal.acceptanceChecks.map(criterion);
  const artifact = goal.objective
    .trim()
    .match(
      /^(?:create|write|создай(?:те)?|запиши(?:те)?)\s+(?:(?:the )?file |файл )?[`"']?([\p{L}\p{N}_.\/-]+\.[\p{L}\p{N}_-]+)[`"']?(?:\s+(?:containing the exact text|с точным текстом)\s+("[^"\n]*"|[\p{L}\p{N}_-]+))?/iu,
    );
  // A named test, arbitrary output, or a pre-existing unrelated file cannot
  // establish a free-form requirement. Require a concrete deliverable of
  // this attempt and a verification procedure for a general objective.
  const procedure = list.some((c) => "command" in c);
  let subjective =
    !machineContract ||
    !procedure ||
    !list.some(
      (c) =>
        "path" in c &&
        goal.artifacts?.includes(c.path) &&
        (c.kind === "file" ||
          c.kind === "sha256" ||
          (c.kind === "contains" && procedure) ||
          (c.kind === "append" &&
            list.some((item) => item.kind === "regression") &&
            goal.artifacts.some(
              (path) => path !== c.path && !/(?:test|spec)/i.test(path),
            ))),
    );
  if (artifact) {
    const [, path, value] = artifact;
    const exact = value && artifact[0] === goal.objective.trim();
    if (exact && value)
      list.push({
        kind: "file",
        path,
        expected: value.startsWith('"') ? value.slice(1, -1) : value,
      });
    else list.push({ kind: "exists", path, expected: "exists" });
    subjective =
      !exact &&
      !(
        artifact[0] === goal.objective.trim() &&
        list.some(
          (c) =>
            "path" in c &&
            c.path === path &&
            ["file", "sha256", "contains"].includes(c.kind),
        )
      );
  }
  if (
    subjective &&
    !list.some(
      (c) =>
        (c.kind === "human" || c.kind === "review") &&
        c.expected === goal.objective,
    )
  )
    list.push({ kind: "human", expected: goal.objective });
  for (const text of goal.constraints)
    list.push({ kind: "human", expected: "Constraint: " + text });
  return list;
}

// An inconclusive command can invalidate a pass, but cannot repair a
// failure on these same bytes. Only a later run of that suite can do so.
export function latestChecks(checks: Check[], revision: string) {
  return new Map(
    checks.filter((c) => c.revision === revision).map((c) => [c.command, c]),
  );
}

function commandPassed(
  c: Extract<Criterion, { command: string }>,
  checks: Check[],
  revision: string,
  latest: Map<string, Check>,
) {
  const check = latest.get(c.command);
  return (
    !!check?.revision &&
    !check.stale &&
    !check.blockingOnly &&
    check.exitCode === 0 &&
    (c.kind !== "output" ||
      (typeof check.summary === "string" &&
        check.summary.includes(c.expected))) &&
    (c.kind !== "regression" || regressionPassed(checks, c.command, revision))
  );
}

/** Queue and project views must invalidate the same recorded completion. */
export function currentReceipt(
  receipt: { evaluation: Evaluation; checks: Check[] } | undefined,
  current: string | undefined,
) {
  if (
    !current ||
    receipt?.evaluation?.revision !== current ||
    receipt.evaluation.policy !== 2 ||
    !Array.isArray(receipt.checks) ||
    !Array.isArray(receipt.evaluation.criteria) ||
    !receipt.evaluation.criteria.length ||
    !Array.isArray(receipt.evaluation.missing) ||
    receipt.evaluation.missing.length
  )
    return false;
  const latest = latestChecks(receipt.checks, current);
  return (
    receipt.evaluation.criteria.every(
      (c) =>
        !("command" in c) || commandPassed(c, receipt.checks, current, latest),
    ) &&
    // Older receipts could mask a failed suite with a stale marker.
    [...latest.values()].every((check) => check.exitCode === 0)
  );
}

// Evidence is in execution order. A failure from a later checkout cannot
// retroactively turn an earlier pass into proof of a fix.
export function regressionPassed(
  checks: Check[],
  command: string,
  revision: string,
) {
  const last = checks.findLast((check) => check.command === command);
  return (
    !!last &&
    !last.stale &&
    !last.blockingOnly &&
    last.revision === revision &&
    last.exitCode === 0 &&
    checks.some(
      (check) =>
        check.command === command &&
        !check.blockingOnly &&
        Number.isSafeInteger(check.exitCode) &&
        check.exitCode !== 0 &&
        check.revision &&
        check.revision !== revision,
    )
  );
}

// A profile transfer or a change to the checks can discard old proofs, but
// must not erase a failing suite. Keep only the negative result per revision
// without consulting the workspace (reads can be disabled during a handoff).
export function blockingChecks(checks: Check[]): Check[] {
  const failed = new Map<string, Check>();
  for (const { command, revision, exitCode } of checks) {
    const key = JSON.stringify([command, revision]);
    if (exitCode === 0) failed.delete(key);
    else if (revision)
      failed.set(key, {
        command,
        revision,
        exitCode,
        summary: "",
        stale: true,
        blockingOnly: true,
      });
  }
  return [...failed.values()];
}

export function evaluate(
  goal: Contract & { doneEvidence: Check[] },
  revision: string,
  root: () => string,
  machineContract = false,
): Evaluation {
  const criteriaList = criteria(goal, machineContract);
  const result: Evaluation = {
    policy: 2,
    revision,
    criteria: criteriaList,
    missing: [],
    pending: [],
    passed: [],
    artifacts: [],
  };
  const latest = latestChecks(goal.doneEvidence, revision);
  for (const c of latest.values())
    if (c.exitCode !== 0 || !c.command || /^(?:human|review):/.test(c.command))
      result.missing.push("Failed check: " + c.command);
  for (const [index, c] of criteriaList.entries()) {
    if ("path" in c) {
      try {
        const { data, digest } = readArtifact(root, c.path);
        if (c.kind === "append") {
          const [count, hash] = c.expected.split(":");
          if (
            !goal.artifacts?.includes(c.path) ||
            sha(data.subarray(0, +count)) !== hash ||
            data.length <= +count ||
            !data
              .subarray(+count)
              .toString("utf8")
              .split(/\r?\n/)
              .some((line) => line.trim() && !/^\s*(#|\/\/|\/\*|\*)/.test(line))
          )
            throw Error();
        }
        if (
          (c.kind === "file" && !data.equals(Buffer.from(c.expected))) ||
          (c.kind === "contains" && !data.includes(Buffer.from(c.expected))) ||
          (c.kind === "sha256" && digest !== c.expected) ||
          (c.kind === "maxBytes" && data.length > Number(c.expected))
        )
          throw Error();
        result.artifacts.push({
          path: c.path,
          sha256: digest,
          bytes: data.length,
        });
      } catch {
        result.missing.push(
          "Missing, inaccessible or incorrect " + c.kind + ": " + c.path,
        );
        continue;
      }
    } else if ("command" in c) {
      if (!commandPassed(c, goal.doneEvidence, revision, latest)) {
        result.missing.push(
          c.kind + ": " + c.command + " (" + c.expected + ")",
        );
        continue;
      }
    } else {
      result.pending.push(c.kind + ": " + c.expected);
      continue;
    }
    result.passed.push(index);
  }
  return result;
}
