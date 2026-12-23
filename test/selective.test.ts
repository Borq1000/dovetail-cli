import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Config } from "../src/config.js";
import { Store, updateSummary, validateCoverage } from "../src/store/index.js";
import { parseCompact } from "../src/store/focus.js";

test("F202 six CLI compactions and restarts retain selected lines through approved handoff", (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-focus-")));
  const home = join(dir, "state"),
    root = join(dir, "project");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const config = new Config(home, root);
  config.trust(true);
  config.save("local", {
    protocol: "chat-completions",
    provider: "custom",
    model: "fixture",
    baseURL: "http://127.0.0.1:1",
    capabilities: { contextTokens: 65536 },
  });
  const shim = join(dir, "input.mjs");
  writeFileSync(
    shim,
    `
    import assert from "node:assert/strict";
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    for (const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,"isTTY",{value:true});
    const answers=JSON.parse(process.env.ANSWERS);
    Terminal.prototype.ask=async label=>{assert.ok(answers.length,label);return answers.shift()};
    Terminal.prototype.write=(text)=>process.stdout.write(String(text));
    Terminal.prototype.run=async dispatch=>{
      for (const cmd of JSON.parse(process.env.COMMANDS)) await dispatch(cmd,new AbortController().signal);
      assert.deepEqual(answers,[]);
    };
  `,
  );
  const cli = (commands: string[], answers: string[] = []) =>
    execFileSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(shim).href,
        fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "resume",
        "--last",
        "--plain",
        "--root",
        root,
      ],
      {
        cwd: root,
        timeout: 60000,
        encoding: "utf8",
        env: {
          ...process.env,
          DOVETAIL_HOME: home,
          COMMANDS: JSON.stringify(commands),
          ANSWERS: JSON.stringify(answers),
        },
      },
    );
  const facts = [
    "Первую строку считать заголовком",
    "Разделитель — точка с запятой",
    "Кодировка UTF-8 без BOM",
    "Пустая ячейка означает null",
    "Кавычки внутри поля удваиваются",
    "Последняя строка может не иметь переноса",
  ];
  let db = new Store(root, home);
  const { id } = db.create("demo", "ask");
  const goal = {
    objective: "Импорт CSV",
    constraints: ["Never publish"],
    acceptanceChecks: ["npm test"],
    doneEvidence: [],
    artifacts: [],
  };
  db.append(id, "goal.updated", goal);
  db.append(id, "message.user", { content: "Keep original data" });
  db.append(id, "decision", {
    choice: "Local parser",
    alternative: "External service",
  });
  db.append(id, "tool.result", {
    name: "push",
    denied: true,
    ok: false,
    content: "Permission required: push",
  });
  db.knowledge.add(id, "project", "LOCAL_ONLY");
  const key = db.reserve(
    id,
    "demo",
    { input: 3, output: 2 },
    { input: 2, output: 4, currency: "USD" },
  );
  db.settle(key, { input: 3, output: 2 });
  const costs = db.usage(id);
  const seqs: number[] = [];
  try {
    for (const [i, fact] of facts.entries()) {
      const { seq } = db.append(id, "tool.result", {
        name: "read_file",
        ok: true,
        content: JSON.stringify({
          path: "rules.txt",
          start: 20,
          content: "NOT_SELECTED\nCSV " + fact + "\r\n" + "noise".repeat(900),
        }),
      });
      seqs.push(seq);
      const other = db.append(id, "tool.result", {
        name: "search_text",
        ok: true,
        content: "CSV EXCLUDED",
      });
      db.close();
      const output = cli([
        "/compact --sources CSV",
        `/compact --keep ${seq}:2,${other.seq} --exclude ${other.seq} --focus CSV`,
      ]);
      db = new Store(root, home);
      assert.ok(output.includes(fact), output.slice(-800));
      db.resume(id);
      const summary = db.summary(id)!;
      assert.ok(summary, output.slice(-800));
      for (const saved of facts.slice(0, i + 1))
        assert.ok(summary.text.includes(saved));
      assert.doesNotMatch(summary.text, /EXCLUDED|NOT_SELECTED|LOCAL_ONLY/);
      assert.match(summary.text, /Never publish/);
      assert.match(summary.text, /Keep original data/);
      assert.match(summary.text, /External service/);
      for (const n of seqs) assert.ok(summary.sources.includes(n));
      assert.deepEqual(db.usage(id), costs);
    }
    db.append(id, "message.user", { content: "No changes to schema" });
    db.close();
    cli(["/model local"], ["summary", "yes"]);
    db = new Store(root, home);
    assert.equal(db.resume(id).profile, "local");
    const transferred = db.context(id);
    for (const fact of facts) assert.ok(transferred.includes(fact));
    assert.doesNotMatch(transferred, /EXCLUDED|NOT_SELECTED|LOCAL_ONLY/);
    assert.match(transferred, /No changes to schema/);
    assert.deepEqual(db.usage(id), costs);
    assert.deepEqual(db.compactSources(id).matches, []);
    assert.throws(
      () => db.compact(id, "", { keep: String(seqs[0]) }),
      /protected source/,
    );
    assert.equal(db.context(id), transferred);
    // Both approved summaries and empty transfers start a fresh scope.
    assert.deepEqual(db.visibleMessages(id), []);
    const original = db.append(id, "message.user", { content: "LOCAL_SECRET" });
    db.close();
    cli(["/model demo"], ["empty", "yes"]);
    db = new Store(root, home);
    assert.equal(db.resume(id).profile, "demo");
    assert.equal(db.context(id), "");
    const current = db.append(id, "message.user", { content: "CURRENT_ONLY" });
    db.close();
    const invalid = cli(["/model local"], ["select " + original.seq]);
    db = new Store(root, home);
    assert.match(invalid, /Unknown message IDs/);
    assert.doesNotMatch(invalid, /LOCAL_SECRET|Keep original data/);
    assert.equal(db.resume(id).profile, "demo");
    db.close();
    cli(["/model local"], ["select " + current.seq, "yes"]);
    db = new Store(root, home);
    assert.equal(db.resume(id).profile, "local");
    assert.equal(db.context(id), "context.reset CURRENT_ONLY");
    config.trust(false);
    db.close();
    const refusal = cli(["/compact --sources"]);
    db = new Store(root, home);
    assert.match(refusal, /Error: .*trust on/i);
  } finally {
    db.close();
  }
});

test("F202 bounded ranges, historical selection, explicit removal and automatic compact", (t) => {
  const db = new Store(".", ":memory:", (s) =>
    s.replaceAll("PRIVATE", "[masked]"),
  );
  t.after(() => db.close());
  const { id } = db.create("demo");
  db.append(id, "message.user", { content: "Keep this instruction" });
  const add = (content: string) =>
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content,
      native: "NATIVE_ONLY",
    }).seq;
  const older = add("Important PRIVATE\nSecond line\n" + "noise".repeat(2500));
  db.compact(id);
  const a = add("REMOVE_ME"),
    b = add("excluded"),
    c = add("third");
  const huge = add("x".repeat(20000) + "needle");
  const { focus, selection } = parseCompact(
    `--keep ${a}-${c},${older}:1-2,${a} --exclude ${b} --focus Prior work`,
  );
  const result = db.compact(id, focus, selection);
  assert.deepEqual(
    result.focusNotes?.map((n) => n.text),
    ["Important [masked]\nSecond line", "REMOVE_ME", "third"],
  );
  assert.doesNotMatch(result.text, /PRIVATE|NATIVE_ONLY|excluded/);
  assert.equal(db.compactSources(id, "needle").matches[0].source, huge + ":1");
  assert.match(db.compactSources(id, "needle").matches[0].text, /needle/);
  const after = db.compact(id, "", { exclude: String(a) });
  assert.doesNotMatch(after.text, /REMOVE_ME/);
  assert.equal(after.version, result.version + 1);
  assert.ok(after.sources.includes(a));
  assert.equal(
    db.events(id).find((e) => e.seq === a)?.data.content,
    "REMOVE_ME",
  );
  add("y".repeat(10000));
  const fit = db.fit(id, 2048);
  assert.equal(fit.compacted, true);
  assert.equal(db.summary(id)?.focus, "Prior work");
  assert.deepEqual(db.summary(id)?.focusNotes, after.focusNotes);
  assert.equal(db.fit(id, 32).overflow, true);
  const handoff = db.handoff(id)!;
  assert.deepEqual(handoff.focusNotes, after.focusNotes);
  assert.doesNotMatch(handoff.text, /excluded|REMOVE_ME/);
  db.transfer(id, "other", "");
  assert.equal(db.context(id), "");
  assert.deepEqual(db.compactSources(id).matches, []);
});

test("F202 removing the last selected line and automatic compaction preserve the independent topic", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  db.append(id, "message.user", { content: "Import data" });
  const decision = db.append(id, "decision", { choice: "CSV" });
  const read = () =>
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "REMOVE_THIS\n" + "x".repeat(8000),
    });
  const source = read().seq;
  const first = db.compact(id, "CSV", { keep: source + ":1" });
  assert.deepEqual(first.highlights, [decision.seq]);
  // An unsuccessful change to the selection must not leave the synthetic
  // context.focus event or replace a previously published summary.
  const events = db.events(id);
  assert.throws(
    () => db.compact(id, "y".repeat(4096), { exclude: String(source) }),
    /not reduce/,
  );
  assert.deepEqual(db.events(id), events);
  assert.deepEqual(db.summary(id), first);
  const next = db.compact(id, "", { exclude: String(source) });
  assert.doesNotMatch(next.text, /REMOVE_THIS/);
  assert.equal(next.focus, first.focus);
  assert.deepEqual(next.highlights, first.highlights);
  read();
  assert.equal(db.fit(id, 2048).compacted, true);
  assert.equal(db.summary(id)?.focus, first.focus);
  assert.deepEqual(db.handoff(id)?.highlights, first.highlights);
});

test("F202 mandatory sources, failed checks and private records cannot be removed or selected", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo");
  const protectedIDs = [
    db.append(id, "goal.updated", {
      objective: "Fix",
      constraints: ["No publish"],
    }),
    db.append(id, "message.user", { content: "retain user" }),
    db.append(id, "message.assistant", { content: "retain proposal" }),
    db.append(id, "decision", { choice: "retain decision" }),
    db.append(id, "tool.result", {
      ok: false,
      denied: true,
      name: "push",
      content: "Permission required",
    }),
    db.append(id, "tool.result", {
      ok: true,
      paths: ["a.txt"],
      content: "changed",
    }),
    db.append(id, "tool.result", {
      name: "test",
      operatorRevised: true,
      ok: false,
      check: { command: "npm test", exitCode: 1, summary: "FAIL" },
      content: "failure",
    }),
    db.append(id, "runtime.activity", { detail: "PRIVATE_ACTIVITY" }),
    db.append(id, "task.queue", { objective: "PRIVATE_TASK", state: "queued" }),
    db.append(id, "operation.finished", {
      operationId: "prev",
      result: { ok: true, content: "PRIVATE_RECEIPT" },
    }),
  ].map((e) => String(e.seq));
  const source = db.append(id, "tool.result", {
    ok: true,
    name: "search_text",
    content: "one\n" + "x".repeat(20000),
  }).seq;
  const first = db.compact(id, "", { keep: source + ":1" });
  assert.doesNotMatch(first.text, /PRIVATE/);
  assert.match(first.text, /FAIL/);
  assert.deepEqual(first.denials, { "5": "push" });
  assert.match(
    first.operatorRevisions?.[7] ?? "",
    /test .*original action was not executed/,
  );
  const events = [
    db.append(id, "state.changed", { state: "paused", reason: "later" }),
    db.append(id, "tool.result", {
      name: "search_text",
      ok: true,
      content: "y".repeat(6000),
    }),
  ];
  for (const token of [
    ...protectedIDs,
    "9999",
    "0",
    "2-1",
    "1-100",
    "9007199254740993",
    "1,",
    "-1",
    "__proto__",
  ])
    for (const action of ["keep", "exclude"])
      assert.throws(
        () => db.compact(id, "", { [action]: token }),
        /protected|--keep/,
      );
  assert.throws(() => db.compact(id, "", { keep: source + ":3" }), /outside/);
  assert.throws(() => db.compact(id, "", { keep: String(source) }), /16 KiB/);
  assert.throws(() => parseCompact("--remove 4"), /--keep/);
  assert.throws(() => parseCompact("--keep 1 --keep 3"), /--keep/);
  assert.throws(() => parseCompact("CSV --exclude 5"), /--keep/);
  assert.throws(
    () => parseCompact("--keep 5 --focus CSV --exclude 5"),
    /--keep/,
  );
  assert.deepEqual(db.summary(id), first);
  const second = db.compact(id);
  assert.deepEqual(second.denials, first.denials);
  assert.deepEqual(second.operatorRevisions, first.operatorRevisions);
  assert.match(second.text, /retain user/);
  assert.match(second.text, /retain proposal/);
  assert.match(second.text, /retain decision/);
  for (const lost of [
    { focusNotes: [] },
    { denials: {} },
    { operatorRevisions: {} },
  ]) {
    const tampered = { ...second, ...lost };
    updateSummary(tampered);
    assert.throws(
      () => validateCoverage(tampered, events, first),
      /pinned observation/,
    );
  }
});
