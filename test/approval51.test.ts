import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import width from "string-width";
import { Board, MAX_BOARD_ATTEMPTS } from "../src/runtime/board.js";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";
import { approvalRows, Dashboard } from "../src/tui/dashboard.js";
import { Terminal } from "../src/tui/index.js";

test("F027 result owner stays first on narrow screens and control sequences are inert", () => {
  const queue = [
    { agent: "B".repeat(42), action: "MCP call other" },
    { agent: "A".repeat(42), action: "MCP result inspect\x1b[2J" },
  ];
  for (const columns of [28, 50, 79, 120]) {
    const rows = approvalRows(queue, queue[1].agent, columns, 15, "en");
    assert.equal(rows[0], "Approvals 2");
    assert.equal(
      rows.slice(1).join(""),
      "→ " +
        queue[1].agent +
        " MCP result inspect  " +
        queue[0].agent +
        " MCP call other",
    );
    assert.ok(rows.every((row) => width(row) <= columns));
    for (let capacity = 0; capacity < 6; capacity++) {
      const short = approvalRows(queue, queue[1].agent, columns, capacity);
      assert.ok(short.length <= capacity);
    }
  }
  assert.deepEqual(approvalRows([], undefined, 80, 20), []);
});

test("F027 plain prompt reports the new queue once without answering or discarding input", async (t) => {
  let output = "";
  const io = Object.assign(new EventEmitter(), {
    isTTY: true,
    setEncoding() {},
    setRawMode() {},
    pause() {},
    write(text: string) {
      output += text;
      return true;
    },
  });
  const requests = [{ agent: "first", action: "MCP call inspect" }];
  const ui = new Terminal({
    input: io as unknown as NodeJS.ReadStream,
    output: io as unknown as NodeJS.WriteStream,
    plain: true,
    lang: "en",
    status: () => ({ model: "demo", mode: "build", step: "wait" }),
    dashboard: () => ({ decisions: requests, target: "all", members: [] }),
  });
  t.after(() => ui.close());
  const answer = ui.ask("Allow once? [y/N]", false, {
    owner: "first",
    preview: "first action",
  });
  io.emit("data", "n");
  requests.push({ agent: "second", action: "File edit create_file" });
  ui.refresh();
  ui.refresh();
  assert.match(
    output,
    /Approvals 2\n→ first MCP call inspect\n  second File edit create_file\n\? n$/,
  );
  assert.equal(output.match(/Approvals 2/g)?.length, 1);
  assert.doesNotMatch(output, /\x1b/);
  io.emit("data", "\r");
  assert.equal(await answer, "n");
});

test("F028 only a matching blocked lease can offer a retry, respecting the board limit", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  const team = new Team(db, id);
  const board = new Board(db, id, (jobs, seq) => team.observeBoard(jobs, seq));
  board.plan([
    { key: "A", agent: "reviewer", objective: "Inspect", paths: [], after: [] },
  ]);
  const address = board.list()[0].board + "-A";
  const signal = new AbortController().signal;
  const card = (view: Team) => {
    const ui = new Dashboard();
    ui.key("right", view.board());
    return ui.rows(view.board(), 110, 30, "en").join("\n");
  };
  for (let i = 1; i <= MAX_BOARD_ATTEMPTS; i++) {
    const [lease] = board.claim(1);
    const worker = team.start(
      address,
      "demo",
      "reviewer",
      "Inspect",
      signal,
      undefined,
      undefined,
      "coordinator",
    );
    worker.finish("blocked", "Permission required: read_file");
    assert.doesNotMatch(card(team), /board retry/);
    board.report(lease, {
      ok: false,
      summary: "blocked",
      checks: [],
      paths: [],
    });
    const current = card(team);
    assert.ok(current.includes("Attempt " + worker.member.attempt));
    assert.ok(current.includes("Board attempt " + lease.attempt));
    assert.match(current, /\/approvals history/);
    assert.equal(
      current.includes("/board retry A reviewer"),
      i < MAX_BOARD_ATTEMPTS,
    );
    assert.equal(
      current.includes("Attempt limit reached"),
      i === MAX_BOARD_ATTEMPTS,
    );
    if (i < MAX_BOARD_ATTEMPTS) {
      board.retry("A", "reviewer", "new evidence");
      assert.doesNotMatch(card(team), /board retry/);
      assert.doesNotMatch(card(new Team(db, id)), /board retry/);
    }
  }
  assert.throws(() => board.retry("A", "reviewer", "again"), /attempt limit/);
  assert.match(card(new Team(db, id)), /Attempt limit reached/);
  // A read-only conversation can reuse this address after the assignment ends.
  team
    .start(address, "demo", "reviewer", "question", signal)
    .finish("failed", "conversation failed");
  assert.doesNotMatch(
    card(new Team(db, id)),
    /Board attempt|board retry|Attempt limit/,
  );
});
