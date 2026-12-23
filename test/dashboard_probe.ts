// Launched by dashboard_conpty.py in an empty workspace. The terminal, team
// channels, mailbox and journal are real. No provider is configured.
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";
import assert from "node:assert/strict";

const db = new Store(".", ":memory:");
const session = db.create("demo").id;
const team = new Team(db, session);
const signal = new AbortController().signal;
function start(id: string, profile: string, task: string, parent?: string) {
  const channel = team.start(id, profile, "tester", task, signal, parent);
  channel.event("ui.model", { model: "model-" + id });
  return channel;
}
const main = start("main", "local", "Coordinate");
const beta = start(
  "beta",
  "right",
  "Check right " + "details ".repeat(200) + "\nTAIL_RIGHT",
);
const alpha = start(
  "alpha",
  "left",
  "Check left " + "details ".repeat(200) + "\nTAIL_LEFT",
);
const child = start("consult", "expert", "Nested review", "alpha");
for (let i = 0; i < 32; i++)
  start("w" + String(i).padStart(2, "0"), "local", "Review " + i);
alpha.event("tool.started", { name: "shell" });
beta.event("tool.started", { name: "read_file" });
alpha.event("state.changed", { state: "awaiting_approval" });
let finish!: () => void;
const done = new Promise<void>((resolve) => {
  finish = resolve;
});
const ui = new Terminal({
  status: () => ({ model: "probe", mode: "build", step: "wait" }),
  lang: "en",
  dashboard: () => team.board(),
  target: () => team.focus,
  choose: (id) => {
    team.focus = id;
  },
  steer: (text) => {
    team.send(team.focus, text);
    if (text === "FOR_BETA") {
      child.finish("completed");
      alpha.event("state.changed", { state: "executing" });
      alpha.event("tool.result", {
        name: "shell",
        ok: false,
        content: "denied",
      });
      alpha.finish("blocked");
      beta.pause();
      void beta.ready();
    }
    if (text === "FOR_MAIN") {
      beta.resume();
      finish();
    }
  },
});
try {
  await ui.run(async () => {
    await done;
    return false;
  });
  assert.equal(main.take(), "FOR_MAIN");
  assert.equal(beta.take(), "FOR_BETA");
  for (const channel of [main, beta]) {
    channel.dispatch();
    channel.settle(true);
  }
  assert.equal(team.inbox().length, 0);
  const saved = db
    .runtimeEvents(session)
    .filter((e) => e.type === "runtime.mail")
    .flatMap((e) => e.data.items);
  assert.deepEqual(
    saved.map((item) => [item.to, item.text]),
    [
      ["beta", "FOR_BETA"],
      ["main", "FOR_MAIN"],
    ],
  );
  const restored = new Team(db, session).list();
  const worker = restored.find((m) => m.id === "beta")!;
  assert.equal(worker.state, "interrupted");
  assert.equal(worker.tool, undefined);
  assert.ok(worker.pausedMs >= 1000);
  assert.equal(worker.activeMs + worker.pausedMs, worker.elapsedMs);
  assert.equal(restored.find((m) => m.id === "alpha")!.state, "blocked");
  assert.equal(restored.find((m) => m.id === "consult")!.parent, "alpha");
  console.log("ROUTING_AND_REPLAY_OK");
} finally {
  db.close();
}
