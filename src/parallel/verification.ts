import { checkCommand } from "../core/check-command.js";
import type { Broker } from "../broker.js";
import type { Check, Goal } from "../core/index.js";
import { evaluate } from "../obligations.js";
import { fail } from "../config.js";
import type { Store } from "../store/index.js";
import { processToolNames, type ProcessSpec } from "../security/index.js";
import { revision } from "../evidence.js";
import { randomUUID } from "node:crypto";

type ProcessReplay = {
  name: (typeof processToolNames)[number];
  arguments: ProcessSpec;
};
type Replay =
  ProcessReplay | { name: "demo_test"; arguments: Record<string, never> };

// Preserve the actual argv (including spaces, cwd and timeouts). Never parse a
// display string or accept replacement commands suggested in the worker answer.
export function replays(
  store: Store,
  id: string,
  root: string,
  checks: Check[],
  demo: boolean,
): Replay[] {
  const head = revision(root);
  const required = new Map(
    checks
      .filter((c) => !c.stale && c.revision === head)
      .map((c) => [c.command, c]),
  );
  if (!required.size || [...required.values()].some((c) => c.exitCode !== 0))
    fail("Worker lacks current successful checks", 6);
  if (demo) {
    if (!required.has("demo_test") || required.size !== 1)
      fail("Missing demo check", 6);
    return [{ name: "demo_test", arguments: {} }];
  }
  const missing = new Set(required.keys());
  const specs = new Map<string, ProcessReplay>();
  const verified = new Map<string, Replay>();
  for (const { type, data } of store.events(id)) {
    if (type === "operation.approved" && data.args.spec) {
      const { name, spec } = data.args;
      if (processToolNames.includes(name))
        specs.set(data.operationId, { name, arguments: spec });
    }
    const r = data.result;
    if (
      type !== "operation.finished" ||
      !r?.ok ||
      !r.isolatedUnchanged ||
      r.check?.revision !== head
    )
      continue;
    const approved = specs.get(data.operationId);
    if (!approved || /\[(secret|redacted)\]/.test(JSON.stringify(approved)))
      fail("Missing exact test specification", 6);
    const spec = approved.arguments;
    const display = [spec.executable, ...spec.argv].join(" ");
    const command = checkCommand(spec, display);
    // Older process receipts used the display string. For either format,
    // require the full identity reconstructed from the approved arguments.
    if (
      (r.check.command !== display && r.check.command !== command) ||
      !required.has(command)
    )
      continue;
    missing.delete(command);
    // Identical argv under different tool names can carry distinct rules.
    verified.set(JSON.stringify(approved), approved);
  }
  if (missing.size || !verified.size) fail("Missing isolated verification", 6);
  return [...verified.values()];
}

export async function replay(
  broker: Broker,
  checks: Replay[],
  signal: AbortSignal,
  authorize: () => void,
  emit: (name: string, check: Check) => void,
  goals: readonly Goal[] = [],
) {
  if (!checks.length) fail("Verification missing", 6);
  // A set of individually valid receipts for different versions cannot
  // establish that the combination passed together. Bind both verification
  // stages independently to the bytes before their first process.
  const snapshot = () => {
    signal.throwIfAborted();
    authorize();
    if (!broker.config.trusted) fail("Worker permission revoked", 3);
    return revision(broker.config.root);
  };
  const expected = snapshot();
  const results: Check[] = [];
  for (const check of checks) {
    authorize();
    const result = await broker.execute(
      {
        id: randomUUID(),
        name: check.name,
        arguments: { ...check.arguments },
      },
      "build",
      signal,
      undefined,
      true,
    );
    if (snapshot() !== expected)
      fail("Workspace changed during verification", 6);
    if (
      !result.ok ||
      !result.check ||
      result.check.exitCode !== 0 ||
      (check.name !== "demo_test" && !result.isolatedUnchanged) ||
      result.check.revision !== expected
    )
      fail(
        "Verification failed or unavailable: " + result.content.slice(-1000),
        6,
      );
    const receipt = {
      ...result.check,
      command: checkCommand(check.arguments, result.check.command),
    };
    emit(check.name, receipt);
    if (snapshot() !== expected)
      fail("Workspace changed during verification", 6);
    results.push(receipt);
  }
  // Disjoint patches can still invalidate a peer's file or output criterion.
  // Only a regression's historical failure may survive a change of workspace.
  // Recheck each contract independently even when commands were deduplicated.
  for (const goal of goals) {
    const original = goal.verification;
    if (!original || original.missing.length)
      fail("Missing worker verification", 6);
    const failures = goal.doneEvidence
      .filter((check) => check.exitCode !== 0)
      .map((check) => ({ ...check, stale: true }));
    const current = evaluate(
      { ...goal, doneEvidence: [...failures, ...results] },
      expected,
      () => broker.config.root,
    );
    if (
      JSON.stringify(current.criteria) !== JSON.stringify(original.criteria) ||
      JSON.stringify(current.pending) !== JSON.stringify(original.pending)
    )
      fail("Worker requirements changed during verification", 6);
    if (current.missing.length)
      fail("Unmet worker requirements: " + current.missing.join(", "), 6);
  }
  if (goals.length && snapshot() !== expected)
    fail("Workspace changed during verification", 6);
  return results;
}
