import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store/index.js";
import { Team } from "../src/runtime/team.js";
import { Dashboard } from "../src/tui/dashboard.js";

test("F033 diff panel links each preview to its own tool outcome across replay", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const session = db.create("demo").id;
  const team = new Team(db, session, undefined, (s) =>
    s.replaceAll("PRIVATE", "[removed]"),
  );
  const channel = team.start(
    "writer",
    "local",
    "worker",
    "write",
    new AbortController().signal,
  );
  for (const [suffix, ok] of [
    ["first", false],
    ["second", true],
  ] as const) {
    const ref = { callId: "12345678-" + suffix, name: "create_file" };
    channel.event("tool.started", ref);
    channel.event("ui.diff", {
      ...ref,
      content: "+ " + suffix + " PRIVATE",
      paths: [suffix + ".ts"],
    });
    channel.event("tool.result", {
      ...ref,
      ok,
      content: ok ? "created" : "denied",
    });
  }
  channel.event("tool.result", {
    name: "read_file",
    callId: "12345678-other",
    ok: true,
  });
  const replay = new Team(db, session);
  assert.deepEqual(
    replay.board().members[0].events,
    team.board().members[0].events,
  );
  for (const view of [team, replay]) {
    const ui = new Dashboard();
    const key = (k: string) => ui.key(k, view.board());
    const text = () => ui.rows(view.board(), 95, 14, "en").join("\n");
    key("tab");
    key("tab");
    assert.match(
      text(),
      /first\.ts[\s\S]*× tool.result create_file[\s\S]*second\.ts[\s\S]*✓ tool.result create_file/,
    );
    assert.doesNotMatch(text(), /read_file|PRIVATE/);
    key("home");
    key("enter");
    assert.match(text(), /# 12345678-first[\s\S]*\+ first \[removed\]/);
    key("enter");
    key("down");
    key("enter");
    assert.match(text(), /# 12345678-first[\s\S]*denied/);
  }
});

test("F035 restored proposal keeps the batch ID, redacts the patch, and refuses stale attribution", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const session = db.create("demo").id;
  const team = new Team(db, session, undefined, (s) =>
    s.replaceAll("PRIVATE", "[removed]"),
  );
  const start = () =>
    team.start(
      "writer",
      "local",
      "worker",
      "edit",
      new AbortController().signal,
    );
  const author = start();
  team.reviewPatch(author.member, "early", 1, "too early", "in progress");
  author.finish("blocked");
  team.reviewPatch(
    author.member,
    "batch-01",
    2,
    "Draft only [2] · Conflict · PRIVATE",
    "Conflict: sum.cjs\n+ PRIVATE " + "x".repeat(6100),
  );
  const retry = start();
  retry.finish("completed");
  team.reviewPatch(author.member, "late", 1, "obsolete", "old proposal");
  const reviews = db
    .runtimeEvents(session)
    .filter((e) => e.type === "runtime.activity");
  assert.equal(reviews.length, 1);
  const [record] = reviews;
  assert.equal(record.turnId, author.member.attempt);
  assert.equal(record.data.candidate, 2);
  assert.equal(record.data.batch, "batch-01");
  assert.equal(record.data.truncated, true);
  assert.ok(record.data.detail.length <= 6000);
  assert.match(
    record.data.detail,
    /Conflict: sum\.cjs\n\+ \[removed\].*\n\[truncated\]$/,
  );
  assert.doesNotMatch(JSON.stringify(reviews), /PRIVATE/);
  const replay = new Team(db, session);
  assert.deepEqual(
    replay.board().members[0].events,
    team.board().members[0].events,
  );
  const ui = new Dashboard();
  for (const key of ["tab", "tab", "enter"]) ui.key(key, replay.board());
  const frame = ui.rows(replay.board(), 80, 14, "en").join("\n");
  assert.match(
    frame,
    /Draft only \[2\] · Conflict[\s\S]*# batch-01[\s\S]*Conflict: sum\.cjs/,
  );
});
