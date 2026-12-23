import { isDeepStrictEqual } from "node:util";
import { type Config, fail, hash } from "./config.js";
import type { Store } from "./store/index.js";
import { memoryRecipient } from "./store/memory.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Recheck the team grant in the child after process startup and stdin. */
export function executionGrant(
  config: Config,
  profile: string,
  generation: string,
) {
  const p = config.profile(profile);
  return hash(
    JSON.stringify([
      generation,
      config.processVersion,
      memoryRecipient(profile, p, generation),
      p,
    ]),
  );
}

/** Resume a single headless attempt. Never infer the project, most recent
 * session, recipient or previous grants on behalf of the caller. */
export function restoreExec(
  db: Store,
  sessionId: string,
  turnId: string,
  input: {
    profile: string;
    mode: string;
    policy: string;
    task: string;
    checks: string[];
    constraints: string[];
  },
) {
  if (!uuid.test(sessionId) || !uuid.test(turnId))
    fail("Expected full session and turn IDs");
  const session = db.resume(sessionId);
  if (
    session.readOnly ||
    session.archived ||
    session.parent ||
    session.profile !== input.profile ||
    session.mode !== input.mode
  )
    fail("Cannot resume this session with the requested policy", 3);
  const events = db.events(session.id);
  const end = events.at(-1);
  const start = events.findLast((e) => e.type === "run.started");
  if (
    end?.type !== "run.finished" ||
    end.turnId !== turnId ||
    !["cancelled", "paused"].includes(end.data.status) ||
    start?.turnId !== turnId ||
    start.data.policy !== input.policy ||
    events.findLast((e) => e.type === "goal.updated")?.turnId !== turnId
  )
    fail(
      "Stale turn or changed execution policy. Inspect session before continuing",
      3,
    );
  const goal = db.currentGoal(session.id);
  if (
    !goal ||
    goal.queueId ||
    goal.mode !== input.mode ||
    goal.objective !== input.task ||
    !isDeepStrictEqual(goal.acceptanceChecks, input.checks) ||
    !isDeepStrictEqual(goal.constraints, input.constraints)
  )
    fail("Continuation must match the original task and criteria", 3);
  db.assertResolved();
  return { session, goal };
}
