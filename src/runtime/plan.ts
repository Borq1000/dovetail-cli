import { existsSync } from "node:fs";
import { join } from "node:path";
import { fail, hash } from "../config.js";
import type { Outcome } from "../core/index.js";
import { revision } from "../evidence.js";
import type { Event, Store } from "../store/index.js";
import { gitBytes } from "../tools/git.js";

// Use the verification tree, plus the branch, tip and staged entries when
// planning at a Git root. An empty commit or git add can change the plan
// without changing a single working file.
function planRevision(root: string) {
  const tree = revision(root);
  if (!existsSync(join(root, ".git"))) return tree;
  const git = (...args: string[]) => gitBytes(root, args).toString("base64");
  return hash(
    JSON.stringify([
      tree,
      git("rev-parse", "--revs-only", "HEAD"),
      git("branch", "--show-current"),
      // Include skip-worktree and assume-unchanged. Both can hide local
      // edits from the planner's Git status without changing staged bytes.
      git("ls-files", "--stage", "-v", "-z", "--", "."),
    ]),
  );
}

export type Proposal = {
  agent: string;
  profile: string;
  answer: string;
};

/** Never publish a partial stream or the text accompanying a tool call. */
export function proposal(
  out: Outcome,
  agent: string,
  profile: string,
): Proposal | undefined {
  const last = out.messages.at(-1);
  if (
    out.code === 0 &&
    out.status === "completed" &&
    last?.role === "assistant" &&
    !last.calls?.length &&
    last.content.trim() &&
    !out.paths.length
  )
    return { agent, profile, answer: last.content };
}

type Options = {
  db: Store;
  id: string;
  turn: string;
  signal: AbortSignal;
  trust: () => string;
  show: (text: unknown) => void;
  tr?: (ru: string, en: string) => string;
};

function assertCurrent(
  o: Options,
  snapshot: { revision: string; trust: string },
) {
  o.signal.throwIfAborted();
  const trusted = () => o.trust() === snapshot.trust;
  if (!trusted() || planRevision(o.db.root) !== snapshot.revision || !trusted())
    fail("Stale plan. Run /plan TASK again or /plan --discard", 3);
}

export function beginPlan(o: Options, objective: string) {
  const { db, id, turn, show } = o;
  // Persist the supersession before dispatch. Interruptions and failed
  // revisions must not silently fall back to yesterday's proposal.
  const started = db.append(id, "plan.started", { objective }, turn);
  const trust = o.trust();
  let revision: string;
  try {
    revision = planRevision(db.root);
  } catch (error) {
    // Keep ordinary read-only analysis available on a large checkout or
    // without Git. The incomplete attempt still blocks an implicit build.
    show("Plan revision unavailable • " + String(error));
    return () => show("Analysis only • /plan TASK • /plan --discard");
  }
  const snapshot = { trust, revision };
  return (final?: Proposal) => {
    if (!final) return show("No final plan • /plan TASK • /plan --discard");
    assertCurrent(o, snapshot);
    if (db.pendingPlan(id)?.seq !== started.seq)
      fail("Planning attempt superseded", 3);
    const version = db.append(
      id,
      "plan.proposed",
      {
        ...snapshot,
        objective,
        ...final,
        untrusted: true,
      },
      turn,
    ).seq;
    show(
      "Plan #" +
        version +
        " • /plan --show " +
        version +
        " • /plan --approve " +
        version,
    );
  };
}

export function preview(plan: Event) {
  const { agent, profile, objective, answer, revision } = plan.data;
  const quote = (s: string) =>
    s
      .split(/\r\n?|\n|\u2028|\u2029/)
      .map((line) => "│ " + line)
      .join("\n");
  return [
    "Plan #" + plan.seq + " • " + plan.time,
    quote(objective),
    ...(plan.type === "plan.proposed"
      ? [agent + " • " + profile + " • " + revision, quote(answer)]
      : ["Incomplete • /plan TASK • /plan --discard"]),
  ].join("\n");
}

export async function reviewPlan(
  o: Options,
  approve: (text: string) => Promise<boolean>,
  action: "build" | "discard",
  version?: string,
) {
  const { db, id, turn, show } = o;
  const plan = db.pendingPlan(id);
  if (!plan) {
    if (version || action === "discard") fail("No pending plan");
    return db.update(id, { mode: "build" });
  }
  if (version && String(plan.seq) !== version)
    fail("Superseded plan • /plan --show", 3);
  const discard = action === "discard";
  if (!discard) {
    if (plan.type !== "plan.proposed")
      fail("Incomplete plan • /plan TASK • /plan --discard", 3);
    assertCurrent(o, plan.data);
  }
  const tr = o.tr ?? ((_ru: string, en: string) => en);
  const question = discard
    ? tr(
        "Отменить план без перехода к реализации?",
        "Discard this plan without entering build?",
      )
    : tr(
        "Согласовать план и перейти в build? Права инструментов сохранятся.",
        "Approve this plan and switch to build? Tool permissions remain unchanged.",
      );
  if (!(await approve(preview(plan) + "\n" + question))) {
    db.append(id, "plan.declined", { version: plan.seq, action }, turn);
    show("Plan unchanged • /plan --show");
    return;
  }
  o.signal.throwIfAborted();
  if (discard) {
    if (db.pendingPlan(id)?.seq !== plan.seq) fail("Plan changed", 3);
    db.append(id, "plan.discarded", { version: plan.seq }, turn);
    show("Plan discarded");
    return;
  }
  assertCurrent(o, plan.data);
  return db.update(id, { mode: "build" }, { plan, turn });
}
