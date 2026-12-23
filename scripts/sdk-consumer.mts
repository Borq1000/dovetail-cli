// Copied to an empty npm project. Only public, installed declarations may resolve.
import {
  BudgetError,
  DovetailClient,
  EXEC_PROTOCOL_VERSION,
  type ExecEvent,
  type ExecOptions,
  type ExecResult,
  type ResumeOptions,
} from "dovetail-code/sdk";

declare const process: { argv: string[] };
const [, , home, root] = process.argv;
const version: 1 = EXEC_PROTOCOL_VERSION;
const client = new DovetailClient({ home, projects: { demo: root } });
const events: ExecEvent[] = [];
const task: ExecOptions = {
  project: "demo",
  task: "Fix discounts",
  mode: "build",
  permissions: "workspace",
  onEvent(event) {
    if (event.v !== version || event.seq !== events.length + 1)
      throw Error("Unexpected JSONL protocol or sequence");
    events.push(event);
  },
};
const paused: ExecResult = await client.exec({ ...task, limits: { steps: 2 } });
if (paused.status !== "paused" || events.at(-1)?.type !== "run.finished")
  throw Error("Missing step limit");
events.length = 0;
const resume: ResumeOptions = {
  ...task,
  sessionId: paused.sessionId,
  turnId: paused.turnId,
};
const resumed: ExecResult = await client.resume(resume);
if (
  resumed.sessionId !== paused.sessionId ||
  resumed.turnId === paused.turnId ||
  resumed.status !== "completed" ||
  events[0]?.data.resumedFrom !== paused.turnId ||
  events.at(-1)?.type !== "run.finished"
)
  throw Error("Incorrect SDK continuation");
let cancelled = false;
let exhausted = false;
try {
  await client.runTeam({
    parallelism: 1,
    maxMicros: 1,
    timeoutMs: 10000,
    jobs: [
      { id: "demo", project: "demo", task: "inspect", verify: () => true },
    ],
  });
} catch (error) {
  if (!(error instanceof BudgetError) || error.code !== 4) throw error;
  exhausted = true;
}
try {
  await client.exec({ ...task, signal: AbortSignal.abort() });
} catch (error) {
  if (
    error instanceof BudgetError ||
    !(error instanceof Error) ||
    error.name !== "AbortError"
  )
    throw error;
  cancelled = true;
}
console.log(
  JSON.stringify({
    version,
    paused: paused.code,
    resumed: resumed.code,
    cancelled,
    exhausted,
  }),
);
