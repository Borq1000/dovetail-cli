// Diagnostic for the pinned 4e0762f baseline. No real adapter or external service.
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  rmSync,
  lstatSync,
} from "node:fs";
import { Store } from "../../dist/src/store/index.js";
import { Config } from "../../dist/src/config.js";
import { Terminal } from "../../dist/src/tui/index.js";
import { registerAdapter } from "../../dist/src/providers/index.js";
import { interactive } from "../../dist/src/interactive.js";
import { compare } from "../../dist/src/parallel/index.js";

const self = fileURLToPath(import.meta.url);
const fixtureName = "dt-isolation-";
const temp = realpathSync.native(tmpdir());
if (process.argv[2] === "abrupt") {
  assert.equal(process.env.DOVETAIL_ISOLATION_TEST, "1");
  const root = join(temp, "repo");
  assert.equal(process.cwd(), root);
  await compare({
    home: join(temp, "home"),
    root,
    signal: new AbortController().signal,
    profiles: ["one"],
    async run(tree) {
      writeFileSync(join(tree, "partial.txt"), "worker-local-change");
      process.exit(67);
    },
  });
  throw Error("Child unexpectedly returned");
}
const scratch = realpathSync.native(mkdtempSync(join(temp, fixtureName)));
const root = join(scratch, "repo"),
  home = join(scratch, "home");
const env = {
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  TEMP: scratch,
  TMP: scratch,
  TMPDIR: scratch,
  DOVETAIL_ISOLATION_TEST: "1",
};
for (const key of ["PATH", "SystemRoot", "WINDIR", "PATHEXT", "ComSpec"])
  if (process.env[key]) env[key] = process.env[key];
let db;
try {
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
  git("init", "--template=", "-q");
  writeFileSync(join(root, "source.txt"), "baseline\n");
  git("add", "source.txt");
  writeFileSync(join(root, "source.txt"), "local-owner-edit\n");
  const indexBefore = git("ls-files", "--stage");
  writeFileSync(join(root, ".env"), "synthetic=ignored");
  const c = new Config(home, root);
  c.trust(true);
  c.save("fixture", {
    provider: "custom",
    protocol: "isolation-fixture",
    model: "offline",
    baseURL: "http://127.0.0.1:1",
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 512,
    },
    tariff: { currency: "USD", input: 1, output: 1 },
  });
  db = new Store(root, home);
  const session = db.create("fixture", "build");
  const id = session.id;
  const stats = {};
  let phase = "";
  const seen = [];
  registerAdapter("isolation-fixture", () => ({
    estimate() {
      return { input: 100, output: 50 };
    },
    async *generate(req) {
      seen.push({ phase, content: JSON.stringify(req) });
      if (phase === "revoke" && !req.messages.some((m) => m.role === "tool")) {
        c.trust(false);
        yield {
          type: "tool.complete",
          call: {
            id: "read",
            name: "read_file",
            arguments: { path: "source.txt" },
          },
        };
      } else if (
        phase === "merge" &&
        !req.messages.some((m) => m.role === "tool")
      )
        yield {
          type: "tool.complete",
          call: {
            id: "add",
            name: "create_file",
            arguments: { path: "candidate.txt", content: "unverified" },
          },
        };
      else
        yield {
          type: "text.delta",
          text: phase === "review" ? "AUDIT_REVIEW_42" : "Fixture response",
        };
      yield { type: "usage", usage: { input: 100, output: 50 } };
      yield { type: "completed" };
    },
  }));
  const shown = [];
  Object.defineProperty(process.stdin, "isTTY", {
    value: true,
    configurable: true,
  });
  Object.defineProperty(process.stdout, "isTTY", {
    value: true,
    configurable: true,
  });
  Terminal.prototype.write = function (t) {
    shown.push(String(t));
  };
  Terminal.prototype.run = async function (dispatch) {
    const command = async (name, line, ...answers) => {
      phase = name;
      const before = shown.length;
      this.ask = async () => {
        assert.ok(answers.length, "unexpected prompt in " + name);
        return answers.shift();
      };
      await dispatch(line, new AbortController().signal);
      assert.equal(
        answers.length,
        0,
        "unused input in " +
          name +
          ": " +
          shown.slice(before).join(" ").slice(-200),
      );
      return shown.slice(before).join("\n");
    };
    const merged = await command(
      "merge",
      "/compare fixture,fixture generate a candidate",
      "yes",
      "1",
      "yes",
      "",
    );
    stats.publishedWorkerCodes = [...merged.matchAll(/"exitCode":(\d+)/g)].map(
      (m) => Number(m[1]),
    );
    stats.mergeAppliedDespiteWorkerFailure =
      existsSync(join(root, "candidate.txt")) &&
      stats.publishedWorkerCodes.every((code) => code !== 0);
    stats.verificationMissing = merged.includes("Verification missing");
    stats.workerResultsAfterVerificationError = db
      .events(id)
      .filter((e) => e.type === "worker.result").length;
    stats.mergeReceipt = db
      .events(id)
      .some(
        (e) => e.type === "operation.approved" && e.data.args?.name === "merge",
      );
    stats.callsByTwoAuthors = seen.filter((r) => r.phase === "merge").length;
    await command("review", "/delegate review Inspect", "yes");
    stats.reviewInStore = db
      .events(id)
      .some(
        (e) =>
          e.type === "worker.result" &&
          e.data.preview.includes("AUDIT_REVIEW_42"),
      );
    stats.reviewInContext = db.context(id).includes("AUDIT_REVIEW_42");
    db.begin(id, "synthetic-unknown", { name: "fake" });
    const ordinary = await command("main", "ordinary follow-up");
    stats.mainBlocked =
      ordinary.includes("Unknown operation") &&
      !seen.some((r) => r.phase === "main");
    await command("unresolved", "/delegate review Another review", "yes");
    stats.workerCallsWhileParentUnknown = seen.filter(
      (r) => r.phase === "unresolved",
    ).length;
    stats.pendingParentOps = db.unknown(id).length;
    db.finish(id, "synthetic-unknown", { reconciled: "synthetic" });
    await command(
      "revoke",
      "/delegate review Inspect after trust change",
      "yes",
    );
    stats.rootTrustRevoked = !c.trusted;
    stats.workerSawSourceAfterRevocation = seen.some(
      (r) => r.phase === "revoke" && r.content.includes("local-owner-edit"),
    );
    stats.parentLedgerCalls = db.usage(id).calls;
    c.trust(true);
  };
  await interactive({
    db,
    session,
    config: c,
    permission: "workspace",
    plain: true,
    limits: { maxSteps: 3, maxActions: 5, timeoutMs: 30000 },
  });
  stats.ownerBytesUnchanged =
    readFileSync(join(root, "source.txt"), "utf8") === "local-owner-edit\n";
  stats.indexUnchanged = git("ls-files", "--stage") === indexBefore;
  db.close();
  db = undefined;
  const abrupt = spawnSync(process.execPath, [self, "abrupt"], {
    env,
    cwd: root,
    windowsHide: true,
    timeout: 30000,
    encoding: "utf8",
  });
  assert.equal(abrupt.status, 67, abrupt.stderr);
  const orphan = readdirSync(scratch).find((n) =>
    n.startsWith("dovetail-compare-"),
  );
  stats.afterAbruptExit = orphan
    ? {
        seedHasDirtyCopy: existsSync(
          join(scratch, orphan, "seed", "source.txt"),
        ),
        workerHasPartialChange: existsSync(
          join(scratch, orphan, "worker-0", "partial.txt"),
        ),
        excludedDotenv: !existsSync(join(scratch, orphan, "worker-0", ".env")),
      }
    : null;
  writeFileSync(join(root, "image.bin"), Buffer.from([0, 1, 2]));
  let calls = 0;
  try {
    await compare({
      root,
      home,
      signal: new AbortController().signal,
      profiles: ["one"],
      async run() {
        calls++;
        return { paths: [], answer: "ok", code: 0, checks: [] };
      },
      async choose() {
        return -1;
      },
    });
  } catch (e) {
    stats.binaryError = String(e);
  }
  stats.workerCallsWithBinary = calls;
  console.log(JSON.stringify(stats, null, 2));
} finally {
  db?.close();
  const part = relative(temp, scratch);
  assert(
    !part.includes(sep) &&
      part.startsWith(fixtureName) &&
      dirname(scratch) === temp,
  );
  assert(
    lstatSync(scratch).isDirectory() &&
      realpathSync.native(scratch) === scratch,
  );
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
