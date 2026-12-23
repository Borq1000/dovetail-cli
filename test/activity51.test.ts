import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import { Dashboard } from "../src/tui/dashboard.js";

test("F031/F034 a shared ID prefix and clipped JSON do not confuse two process results", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const session = db.create("demo").id;
  const clean = (s: string) => s.replaceAll("PRIVATE", "[removed]");
  const team = new Team(db, session, undefined, clean);
  const channel = team.start(
    "qa",
    "local",
    "worker",
    "inspect",
    new AbortController().signal,
  );
  const ui = new Dashboard();
  const key = (k: string) => ui.key(k, team.board());
  const text = (columns = 80) =>
    ui.rows(team.board(), columns, 15, "en").join("\n");
  const call = (
    suffix: string,
    exitCode: number,
    content: string,
    truncated: boolean,
  ) => {
    const ref = {
      name: "run_process",
      callId: "12345678-" + suffix,
      stepId: "step-" + suffix,
      native: { hidden: "MODEL_ONLY" },
    };
    channel.event("tool.started", ref);
    channel.event("ui.command", { ...ref, content: "node PRIVATE" });
    channel.event("tool.result", {
      ...ref,
      ok: !exitCode,
      processStatus: { exitCode, truncated },
      content,
    });
  };
  call(
    "one",
    7,
    '{"code":7,"stdout":"first PRIVATE ' + "x".repeat(65000),
    false,
  );
  key("tab");
  key("enter");
  assert.match(
    text(),
    /exit 7 \[truncated\][\s\S]*12345678-one[\s\S]*first \[removed\]/,
  );
  key("pagedown");
  call("two", 0, '{"code":0,"stdout":"second","truncated":true}', true);
  assert.match(text(65), /exit 7 \[truncated\][\s\S]*12345678-one/);
  assert.doesNotMatch(text(65), /second|12345678-two/);
  key("enter");
  key("enter");
  assert.match(text(), /first \[removed\]/);
  key("end");
  key("enter");
  assert.match(text(), /exit 0 \[truncated\][\s\S]*12345678-two[\s\S]*second/);

  const events = db
    .runtimeEvents(session)
    .filter((e) => e.type === "runtime.activity");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|MODEL_ONLY/);
  for (const [i, id] of ["12345678-one", "12345678-two"].entries()) {
    const group = events.filter((e) => e.data.callId === id);
    assert.deepEqual(
      group.map((e) => e.data.type),
      ["tool.started", "ui.command", "tool.result"],
    );
    assert.equal(group[2].data.exitCode, i === 0 ? 7 : 0);
    assert.equal(group[2].data.truncated, true);
    assert.ok(group[2].data.detail.length <= 6000);
  }
  const restored = new Team(db, session);
  assert.deepEqual(
    restored.board().members[0].events,
    team.board().members[0].events,
  );
});
