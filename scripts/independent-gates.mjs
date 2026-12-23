// Replays focused regression suites and the real two-worker ConPTY scenario.
// The eleven old diagnostic probes intentionally assert several old defects.
// Their contents are checked against the baseline. Their failures do not count as passes.
import { run } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true });
const probes = readdirSync("docs/audit")
  .filter((f) => /-probe\.(?:mjs|py)$/.test(f))
  .sort();
assert.equal(probes.length, 11);
const normalize = (s) => s.replaceAll("\r\n", "\n");
for (const name of probes) {
  const path = "docs/audit/" + name;
  assert.equal(
    normalize(readFileSync(path, "utf8")) ===
      normalize(git("show", "91d0886:" + path)),
    true,
    "Changed baseline probe " + name,
  );
}

const mandatory = {
  G01: [
    "History upgrade backs up the final committed legacy write",
    "History opener rejects a newer version",
    "History restart rolls back an interrupted migration",
    "SDK concurrent first use from six projects",
    "SDK launches per-project isolated JSONL sessions",
    "F228 /export after restart",
    "F228 a concurrent writer",
    "F228 a same-size modification",
    "G01/G06 re-trusting a replacement",
    "G01 G06 CLI does not expose a prior project",
    "G01 already-open handles",
    "G01 revalidate grant at undo/redo",
    "G01/G09 workers honor revocation",
  ],
  G02: [
    "F044 two authors, integration and root replay under accept-edits",
    "F045 two authors, integration and root replay under auto",
    "F044 protected worker deletion revoke",
    "F045 protected worker deletion revoke",
    "F045 auto levels",
    "F048 custom author transfers only a tested scoped edit",
    "F048 custom author retry rechecks role",
    "F047 settings reject impossible specialist names",
    ...["approve","decline","replace-settings","unlisted-tool"].map(
      result => "F047 custom team from lead planning to scoped review • " + result,
    ),
    "F047 custom board intersects account, files, tools and process rules • approved",
    "F047 custom board intersects account, files, tools and process rules • revoked",
    "F048 restricted authors isolate reads and writes • separate",
    "F048 restricted authors isolate reads and writes • rotate",
    "F070 exact denial survives reopening",
    "F070 concurrent denial beats pending approval",
    "F043 ask mode keeps both writers",
    "F064 /roots in interactive build with exact permission in the issuing project • main",
    "F064 /roots in interactive build with exact permission in the issuing project • alpha",
    "F065 trust rotation after operation start blocks the approved worker",
    "F065 trust rotation after operation start blocks the approved parent",
    "F073 peer revocation after journal write blocks /undo",
    "F073 peer revocation after journal write blocks /redo",
    "F073 peer revocation after journal write blocks /recover",
    "F073 peer revocation after journal write blocks /checkpoint restore base",
    "F074 restart links operation IDs and grants",
    "F059 interactive board routes scoped search through live parent • revoke",
    "F144 required gate blocks before write",
    "F148 same call ID on parallel specialists",
    "F043 deny a worker deletion",
    "F043 ask permits one worker deletion",
    "F043 revoking and restoring trust",
    "F043 ask without a TTY",
    "F043 a lost reply after worker dispatch",
    "F043 F062 delegated MCP consent",
    "F046 unattended workspace blocks",
    "F046 host execution needs",
    "F057 CLI reports a process rule mismatch",
    "F043 refusal in the parent stops delegated MCP",
    "F042 versioned planning",
    "F042 broker rejects writes",
    "F042 consent cannot cross attempts",
    "F052 a stale Git spelling",
    "F052 distinct Git index entries",
    "F052 an untracked case rename",
    "F052 mixed selection preserves",
    "F052 competing spellings",
    "F007 concurrent build roles",
    "F007 a worker's passing sandbox test",
    "F007 reassignment fences",
    "F007 F014 rejected delivery across a role change",
    "F055 inherited private",
    "F057 worker replay preserves",
    "F058 real Docker installs from main and explicit worker tool requests",
    "F058 a matching digest with the wrong installed version fails",
    "F058 deny precedes reads and consent",
    "F057 revoked pre-launch",
    "F056 Git-enabled worker",
    "F051 /delegate build",
    "F051 custom protected denial",
    "F048 CLI restricts independent reviewer snapshots",
    "F048 scoped read-only batches skip unrelated bytes",
    "main F072 a restored policy cannot revive pending file consent",
    "worker F072 a restored policy cannot revive pending file consent",
    "F063/F302 parent cancel stops both Docker processes",
    "F063/F302 parent revoke stops both Docker processes",
    "F063/F302 worker cancel stops both Docker processes",
    "F063/F302 worker revoke stops both Docker processes",
    "F048 each restricted worker",
    "F048 bounded read scopes",
    "F048 revocation during dispatch",
    "N02 custom policy keeps",
    "G02 custom denies indirect",
    "G02 same disposable Docker fixture",
    "G02 an ask read",
  ],
  G03: [
    "F143 F305 real CLI event",
    "F305 first hook delivery releases",
    "F154 a later failed /test on identical bytes",
    "F154 the journal rejects a cached approval",
    "F154 a failed operation vetoes approval",
    "F241 hard exit during second worker: resume the same goal and board under fresh authority (sequential)",
    "F241 hard exit during second worker: resume the same goal and board under fresh authority (parallel)",
    "F154 exec verifies an actual file",
    "F154 a green unrelated test",
    "F154 journal failure",
    "F235 F236 CLI crash and resume during rollback",
    "F235 kill between tool and snapshot",
    "F237 compare a failure",
    "F235 F236 CLI crash and resume during alternating",
    "F235 F236 CLI crash and resume during failure",
    "F235 F236 CLI crash and resume during fresh",
    "F245 F247 goal control during background",
    "G03 an inconclusive rerun",
    "G03 a reconciled operation",
    "F245 F247 interruption follows",
    "F247 F251 goal controls typed before the last worker returns",
    "F225 F141 reconciled raw handoff",
    "G03 an edited incidental artifact",
    "G03 plan honors specialist criteria",
    "G03 review honors specialist criteria",
    "G03 ask honors specialist criteria",
    "G03 witnesses and artifacts",
    "G03 / I06 replay rechecks",
    "strategy success follows live queue receipts",
    "task queue priority, FIFO ties",
    "Live harness contract only",
    "G03 unrelated smoke never creates",
    "G03 unconnected smoke output",
    "G03 compound product goal stays pending",
    "G03 accepting an exact artifact",
    "G03 manual approval",
  ],
  G04: [
    "F027 plain prompt reports the new queue",
    "F028 only a matching blocked lease",
    "F031/F034 a shared ID prefix",
    "F033 diff panel links",
    "F035 restored proposal keeps",
    "F037 failed persistence at the pause boundary",
    "F038 a lost resume commit",
    "F023 F024 recover a lost usage checkpoint",
    "F005 F083 two authors keep distinct routes",
    "N02 coordinator allocation blocks one worker before dispatch: timeout",
    "N02 coordinator allocation blocks one worker before dispatch: tokens",
    "N02 coordinator allocation blocks one worker before dispatch: money",
    "F012 CLI with restricted read-only hierarchy and local HTTP model: policy",
    "F150 a denied CLI delegation",
    "F150 failed journal insert",
    "F150 F151 concurrent CLI workers",
    "F151 a hard exit",
    "F014 selective stop",
    "F006 F138 F142 named",
    "F016 F017 F029 roster order",
    "F029 an unseen replacement",
    "F149 live denial",
    "F149 the interactive steer",
    "F008 loopback coordinator",
    "N06 mail superseding an approved worker",
    "G04 account rotation fences",
    "N11 journal write failure",
    "G04 durable mailbox survives",
    "G04 newer instructions have priority across pending approval • write",
    "G04 newer instructions have priority across pending approval • transmit",
    "G04 superseding a coordinator",
  ],
  G05: [
    "F001 F234 F238 resume keeps a verified test edit",
    "F010 F011 CLI retries only the disconnected author",
    "F010 replayed coordinator calls",
    "F011 a peer cannot replay a question",
    "F011 a broadcast replay",
    "F011 recovery fences",
    "F011 a stale team",
    "F225 abrupt CLI exit",
    "N04 lost acknowledgement fences",
    "G05 unknown effect survives",
    "G05 workspace effects survive",
    "G05 a pending effect in any project session",
  ],
  G06: [
    "F210 F211 F214 v7 references",
    "F210 F211 F214 local project notes",
    "F211 F213 issue resolution",
    "F208 F025 F026 loopback",
    "F235 controller fingerprints",
    "F210 enabling autostatus",
    "F211 F212 F213 track",
    "F214 resume shows",
    "F239 team /goal survives",
    "F195 F196 F198 six compact",
    "F196 two sessions approving",
    "F198 a rejected alternative",
    "F202 six CLI compactions",
    "F202 mandatory sources",
    "N05 pinned memory",
    "A15 slash compact",
    "G06 N05 six compactions",
    "G06 a too-large auto compact",
    "G01/G06 re-trusting a replacement",
  ],
  G07: [
    "F077 F274 exact catalog selection",
    "F094 F126 F185 F297 ordered cropped pair",
    "F092 F096 main and routed reviewers negotiate separately",
    "F092 malformed or ambiguous calls",
    "F096 explicit unknowns",
    "F075 F078 /connect",
    "F086 persisted Ollama and Z.ai booleans",
    "F087 configured response ceiling",
    "F087 a catalogue change after reservation",
    "F084 F085 F087 F088 F089 F096 F141",
    "F093 two real search workers overlap",
    "F093 serial HTTP contract rejects",
    "F093 conflicting creates and their approval prompts",
    "F096 429 cannot replay",
    "G07 discovered capabilities affect",
    "G07 effort and sampling",
    "G07 G08 CLI strict refusal",
  ],
  G08: [
    "G08 enforce actual dispatch budget on assignment",
    "G08 enforce actual dispatch budget on ancestor-money",
    "F257 F259 paused team",
    "F258 two concurrent agents",
    "F272 /budget one dollar",
    "F256 linked deletion",
    "F260 two roots",
    "F262 F263 measured",
    "F264 F270 interrupted settlement",
    "F094 cancellation at final image",
    "F094 cancelling an image after HTTP",
    "F264 F266 catalogue",
    "F265 per-model refusal",
    "I02 a loopback model replacing",
    "F015 forecast accounts",
    "F015 strict forecast requires",
    "N08 smaller recipient",
    "G08 settlement must keep overage",
    "G08 enforce actual dispatch budget",
    "I05 G08 a persisted strict ceiling",
    "G08 partial provider totals",
  ],
  G09: [
    "F172 status pages match",
    "F173 diff reports its source",
    "F173 literal pathspecs",
    "F174 full IDs and subjects",
    "F009 compare in a dirty linked checkout • branch",
    "F009 compare in a dirty linked checkout • commit",
    "F009 compare in a dirty linked checkout • edit",
    "F009 compare in a dirty linked checkout • revoke",
    "F009 compare in a dirty linked checkout • accept",
    "F057 /compare replays identical test and build commands",
    "F003 a coordinator returns",
    "N07 provider process dies, retain the successful patch",
    "N07 provider process dies, retain the successful review",
    "I06 two real writers",
    "G09 candidate failures",
    "F013 Enter after incompatible selection",
    "F013 disjoint changes in a dirty file",
    "F013 overlapping alternatives require a decision",
    "F013 checks that pass per author can fail together",
    "F013 an exclude rule added after verification",
    "G01/G09 workers honor revocation",
    "F046 G09 A22/A18 blocked host tests",
    "I06 checkout revision must remain the same through replay receipt 1",
    "I06 checkout revision must remain the same through replay receipt 2",
  ],
  G10: [
    "F200 G10 CLI folds",
    "F200 F071 folded results",
    "G10 replace_text binds",
    "G10 apply_patch binds",
    "G10 local reads, forged hashes",
    "G10 ordered patch tracks",
  ],
  G11: [
    "F099 F101 malformed catalogue blocks dispatch",
    "F102 reviewed and withheld long results reach the model",
    "F116 fresh process can reopen",
    "F116 additional Windows directory ACE",
    "F116 Windows refuses to persist",
    "F131 same-origin projects",
    "F131 F132 a synthetic login",
    "F132 expiry revokes a pending release",
    "F132 tool removal revokes a pending release",
    "F115 lost revocation reply clears local access",
    ...["stdio", "sdk", "modern"].flatMap((kind) => [
      `F061 F108 ${kind} requires endpoint and filtered schema consent per role`,
      `F104 ${kind} drop after effect prevents replay in a new process`,
      `F104 ${kind} hold after effect prevents replay in a new process`,
    ]),
    "F070 project refusal at the delegated MCP queue boundary",
    "F070 project refusal at the delegated MCP result boundary",
    "F106 stale add conflicts",
    "F117 removing a legacy override",
    "F117–F119 transient project override",
    "F119 idle delegated stdio stops",
    "F106 a second CLI cannot lose",
    "F106 project config survives process exit",
    "F117–F119 CLI restores project override",
    "F118 reconnect during schema transmission",
    "F098 HTTP refusal",
    "F100 resource-only pages",
    "F103 local review receives",
    "F109 disconnect cancels pending modern HTTP connect",
    "F109 disconnect cancels pending modern HTTP read",
    "F115 another login invalidates",
    "F115 logout during another session",
    "F107 idle stdio tree",
    "F107 Windows checks permission again",
    "F109 Windows job closes detached",
    "F109 Windows cancels Job setup",
    "F109 Windows reports a failed executable launch",
    "F109 Windows preserves immediate server output",
    "F060 two delegated roles get separate plans",
    "F060 the live DOM stays unchanged",
    "F060 fail if a page replaces the entered value",
    "F060 an app cannot redirect",
    "F111 F109 two namespaces",
    "F114 deny, credential rotation",
    "F116 refuse inline credentials",
    "F122 F128 relay",
    "F124 read-only grants",
    "F125 browser deadline",
    "F125 exported PNG matches",
    "F125 replacement home",
    "N10 two-file repair",
    "N09 SDK resource-only",
    "F132 isolated Chrome retains",
    "G11 MCP typed results",
    "G11 unknown browser RPC endpoint",
    "G11 model contract runs inspect",
    "G11 loopback relay strips",
    "G04 G11 superseded approval during MCP rediscovery",
  ],
};
const suites = [
  "risk",
  "revpolicy53",
  "team54",
  "patch52",
  "approval51",
  "activity51",
  "pause51",
  "catalog52",
  "diff52",
  "lsp52",
  "mentions52",
  "paste52",
  "workflow52",
  "sdk",
  "store-start",
  "store-migration",
  "model-options",
  "project-denials",
  "revoke48",
  "hooks48",
  "permission-audit",
  "references",
  "scoped-approval",
  "network",
  "parallel48",
  "plan44",
  "completion44",
  "access",
  "dashboard",
  "browser-diagnostics",
  "browser-scope",
  "team-cost",
  "provider-switch",
  "worker-isolation",
  "mcp",
  "mcp-binding",
  "mcp-recovery",
  "mcp-lifecycle",
  "mcp-auth",
  "dashboard-tree",
  "export",
  "context-indicator",
  "provider-timing",
  "cost-scope",
  "process-rules",
  "dependencies-v2",
  "conflict49",
  "mcp49",
  "board-delivery",
  "mail-delivery",
  "mcp-credentials50",
  "browser-profiles50",
  "model50",
  "goal50",
  "child49",
  "git-operations",
  "git-reads",
  "file-rules",
  "browser-screenshot",
  "http-accounting",
  "hook-ingress",
  "strategy",
  "goal-control",
  "worker-report",
  "selective",
  "core",
  "metrics",
  "queue",
  "registry-v2",
  "integration-criteria",
  "activity",
  "browser-profile",
  "continuity-policy",
  "mcp-n09",
  "profile-race",
  "terminal-load",
  "authority",
  "browser-loop",
  "completion-budget",
  "continuity",
  "developer-tools",
  "gates-priority",
  "integration-revision",
  "mailbox",
  "mcp-v2",
  "obligations",
  "parallel",
  "project-identity",
  "provider-consistency",
  "provider-contracts",
  "retention-v2",
  "retry-budget",
  "strict-cost",
  "team-review",
  "vision",
]
  .map((f) => f + ".test")
  .concat(
    [
      "identity",
      "references",
      "network",
      "policy",
      "author-models",
      "team-restart",
      "connect",
      "plan44",
      "completion44",
      "experiments",
      "mcp-config",
      "mcp-scope",
      "f009",
      "provider-switch",
      "agent-cost",
      "goal-stall",
      "cost-goals",
      "export",
      "hook-workers",
      "handoff",
      "project",
      "recovered-handoff",
      "budget-fork",
      "worker-isolation",
      "crash-resume",
      "goal-pressure",
      "file-rules",
      "context-pressure",
      "worker-report",
      "memory-coverage",
      "live",
      "scoped-worker",
      "scoped-author51",
      "revauthors51",
      "mcpinterop51",
      "catalog52",
      "workflow52",
      "custom50",
      "customreview50",
      "mail-restart",
      "model50",
      "goal50",
      "merge-recovery",
      "integration-v2",
      "agent-open",
      "cost-qa",
      "usage53",
      "hierarchy",
      "memory-handoff",
      "orchestration",
      "provider-contracts",
      "worker-protection",
      "workers",
    ].map((f) => f + ".e2e"),
  );
const report = {
  version: 1,
  head: git("rev-parse", "HEAD").trim(),
  node: process.version,
  platform: process.platform,
  baselineProbesUnchanged: probes,
  started: new Date().toISOString(),
  failures: [],
  blocked: [],
  tests: [],
  gates: {},
};
for (const name of [
  "DOVETAIL_WORKER_TEST_IMAGE",
  "DOVETAIL_TEST_PYTHON_IMAGE",
  "DOVETAIL_CHROME_MCP",
]) {
  if (!process.env[name]) report.blocked.push(name);
}
if (process.platform !== "win32")
  report.blocked.push("Windows ConPTY required");
if (process.env.DOVETAIL_SANDBOX_IMAGE || process.env.DOVETAIL_SANDBOX_RUNTIME)
  report.blocked.push(
    "Unset global sandbox image and runtime for negative controls",
  );
if (report.blocked.length) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(2);
}
const before = Date.now();
execFileSync(
  process.execPath,
  ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"],
  { windowsHide: true, stdio: ["ignore", "inherit", "inherit"] },
);
const files = suites.map((n) => join(root, "dist/test", n + ".js"));
for (const file of files) assert(statSync(file).isFile(), file);
for await (const event of run({ files, concurrency: 1, timeout: 180000 })) {
  const { data } = event;
  if (event.type === "test:fail") {
    const cause = data.details.error.cause ?? data.details.error;
    // Keep a useful assertion location without embedding the account or checkout path.
    const location = String(cause.stack).match(/[/\\]test[/\\]([\w.-]+\.js:\d+:\d+)/)?.[1];
    report.failures.push({
      location, durationMs: data.details.duration_ms,
      name: data.name,
      error: String(cause).slice(0, 480),
    });
  }
  if (event.type === "test:pass") {
    if (data.skip || data.todo) report.blocked.push(data.name);
    else report.tests.push(data.name);
  }
}
for (const [id, prefixes] of Object.entries(mandatory)) {
  report.gates[id] = prefixes.filter(
    (p) => !report.tests.some((n) => n.startsWith(p)),
  );
}
try {
  const output = execFileSync(
    "python",
    ["-X", "utf8", "scripts/team-conpty.py"],
    {
      timeout: 180000,
      windowsHide: true,
      encoding: "utf8",
      env: { ...process.env, DOVETAIL_TEST_DASHBOARD: "1" },
    },
  );
  const detail = JSON.parse(output.trim().split(/\r?\n/).at(-1));
  report.conpty = detail;
  assert.deepEqual(detail.profilesStarted, ["left", "right"]);
  assert.equal(detail.requests, 4);
  assert.equal(detail.steeringInRequests, 2);
  assert.equal(detail.steeringInHistory, 1);
  assert.equal(detail.parentWorkerResults, 1);
  assert.equal(detail.resultsContainingSample, 0);
  assert(detail.liveInspector && detail.previewBoth);
} catch (error) {
  report.failures.push({
    name: "G04 ConPTY",
    error: String(error).slice(0, 480),
  });
  report.gates.G04.push("ConPTY");
}
try {
  const stdout = execFileSync(
    "python",
    ["-X", "utf8", "test/goal_control_conpty.py"],
    { timeout: 180000, windowsHide: true, encoding: "utf8" },
  );
  report.goalControl = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  assert.deepEqual(report.goalControl.states, [
    "queued", "active", "paused", "active", "cancelled",
  ]);
  assert.equal(report.goalControl.restarts, 2);
  assert.equal(report.goalControl.requests, 1);
} catch (error) {
  report.failures.push({
    name: "G03 goal ConPTY",
    error: String(error).slice(0, 480),
  });
  report.gates.G03.push("goal ConPTY");
}
report.mail = {};
for (const variant of ["default", "both", "supersede"]) {
  try {
    const stdout = execFileSync(
      "python",
      [
        "-X",
        "utf8",
        "test/mail_conpty.py",
        ...(variant === "default" ? [] : ["--" + variant]),
      ],
      { timeout: 180000, windowsHide: true, encoding: "utf8" },
    );
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(result.recovered, true);
    assert.equal(result.decisions, variant === "default" ? 7 : 8);
    assert.equal(result.calls.length, variant === "default" ? 1 : 2);
    assert.equal(
      result.receipts.filter((r) => r === "accepted").length,
      variant === "supersede" ? 2 : 1,
    );
    report.mail[variant] = result;
  } catch (error) {
    report.failures.push({
      name: "N06 " + variant,
      error: String(error).slice(0, 480),
    });
    report.gates.G04.push("N06 " + variant);
  }
}
report.terminalChecks = {};
for (const [gate, suite, markers] of [
  ["G04", "team54", ["PASS F040 ConPTY"]],
  ["G04", "approval51", ["PASS F027", "PASS F028"]],
  ["G04", "activity51", ["PASS F031", "PASS F032 two live processes", "PASS F034", "PASS F032 rejected"]],
  ["G04", "pause51", ["PASS F037/F038"]],
  ["G04", "diff52", ["PASS F033", "PASS F035"]],
  ["G04", "mention52", ["PASS F280", "5 HTTP requests"]],
  ["G04", "paste52", ["PASS ConPTY", "264016 bytes"]],
  ["G07", "vision", ["PASS ConPTY /image"]],
]) {
  const name = suite + " ConPTY";
  try {
    const output = execFileSync(
      "python", ["-B", "-X", "utf8", "test/" + suite + "_conpty.py"],
      { timeout: 180000, windowsHide: true, encoding: "utf8" },
    );
    for (const marker of markers) assert(output.includes(marker), "Missing " + marker);
    report.terminalChecks[suite] = markers;
  } catch (error) {
    report.failures.push({name, error: String(error).slice(0,480)});
    report.gates[gate].push(name);
  }
}
report.elapsedMs = Date.now() - before;
report.passed = report.tests.length;
report.ok =
  !report.failures.length &&
  !report.blocked.length &&
  Object.values(report.gates).every((x) => !x.length);
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;
