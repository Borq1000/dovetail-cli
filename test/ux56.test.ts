import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import width from "string-width";
import { Terminal, type Options } from "../src/tui/index.js";
import { Dashboard, type Board } from "../src/tui/dashboard.js";
import { statusLine, widgets } from "../src/tui/menu.js";

const state = {
  model: "very long name",
  mode: "build",
  step: "executing 7",
  warning: "read only",
  isolation: "no sandbox",
  usage: "1000↑ 30↓",
  context: "~12% 123456B→C",
  background: "2 workers",
};
test("F284 warnings survive every widget at small widths", () => {
  for (const n of [10, 16, 24, 32, 40, 59, 70, 160]) {
    for (const order of [undefined, [...widgets].reverse()]) {
      const row = statusLine(state, n, order);
      assert.ok(row.includes("read only") && width(row) <= n, row);
    }
  }
});

const board: Board = {
  target: "main",
  members: [
    {
      id: "main",
      active: true,
      state: "running",
      profile: "demo",
      role: "author",
      task: "check",
      elapsedMs: 1500,
      requests: 1,
      pending: 0,
      events: Array.from({ length: 20 }, (_, seq) => ({
        kind: "tool",
        label: "event_" + seq,
        seq,
        body: Array.from({ length: 20 }, (_, i) => "BODY_" + i).join("\n"),
      })),
    },
  ],
};
test("F284 PgDn does not skip feed entries or expanded rows in small viewports", () => {
  const panel = new Dashboard();
  panel.key("tab", board);
  panel.key("home", board);
  const rows = () => panel.rows(board, 32, 5, "en").join("\n");
  assert.match(rows(), /› event_0/);
  panel.key("pagedown", board);
  assert.match(rows(), /› event_[12]\n/);
  panel.key("enter", board);
  assert.match(rows(), /BODY_0/);
  panel.key("pagedown", board);
  assert.match(rows(), /BODY_1\n/);
});

function ioTest(
  t: import("node:test").TestContext,
  opts: Partial<Options> = {},
) {
  const old = { ...process.env };
  delete process.env.NO_COLOR;
  process.env.TERM = "xterm";
  let text = "";
  const io = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 44,
    rows: 7,
    setRawMode() {},
    setEncoding() {},
    pause() {},
    write(s: string) {
      text += s;
      return true;
    },
  });
  const submitted: string[] = [];
  const ui = new Terminal({
    lang: "en",
    input: io as any,
    output: io as any,
    status: () => state,
    ...opts,
  });
  void ui.run(async (value) => {
    submitted.push(value.trim());
  });
  t.after(() => {
    ui.close();
    for (const k of ["NO_COLOR", "TERM"]) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  });
  return {
    ui,
    submitted,
    send: (s: string) => io.emit("data", s),
    take: () => {
      const out = text;
      text = "";
      return out;
    },
  };
}

test("F276 palette searches files, agents and commands, protects cursor and ignores stale completions", async (t) => {
  let done!: (items: string[]) => void;
  const { send, take, submitted } = ioTest(t, {
    dashboard: () => board,
    complete: async (q) =>
      q === "late"
        ? new Promise<string[]>((resolve) => (done = resolve))
        : ["alpha.md", "bravo.md"],
  });
  send("draft💡");
  send("\x1b[D");
  send("\x10");
  send("@late");
  send("\x1b");
  await wait(110);
  take();
  done(["STALE.md"]);
  await wait(5);
  assert.doesNotMatch(take(), /STALE/);
  send("\x10");
  send("@md");
  await wait(5);
  assert.match(take(), /bravo.md/);
  send("\x1b[B");
  send("\r");
  assert.deepEqual(submitted, []);
  send("\r");
  await wait(5);
  send("\x10");
  send(">main");
  send("\r");
  assert.deepEqual(submitted, ["@bravo.md"]);
  send("\r");
  await wait(5);
  send("!");
  send("\r");
  assert.deepEqual(submitted, ["@bravo.md", "/agent main log", "draft!💡"]);
});

test("F275 F277 approval stays actionable through output and pages without submitting", async (t) => {
  const { ui, send, take } = ioTest(t, {
    dashboard: () => ({
      ...board,
      decisions: [{ agent: "main", action: "send" }],
    }),
  });
  const reply = ui.ask("y once " + "LONG ".repeat(20) + " N deny", false, {
    owner: "main",
    preview: Array.from({ length: 11 }, (_, i) => "TO_" + i).join("\n"),
  });
  void reply.catch(() => {});
  take();
  ui.write("stream update");
  const frame = take();
  assert.match(frame, /→ main send/);
  assert.match(frame, /PgDn/);
  assert.match(frame, /N deny/);
  send("\x1b[6~");
  assert.match(take(), /TO_0/);
  for (let i = 0; i < 15; i++) send("\x1b[6~");
  assert.match(take(), /TO_10/);
  send("n");
  send("\r");
  assert.equal(await reply, "n");
});
