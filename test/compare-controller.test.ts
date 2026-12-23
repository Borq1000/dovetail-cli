import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("comparison controller grades both authors, applies only verified changes and keeps the reviewer read-only", (t) => {
  const home = mkdtempSync(join(tmpdir(), "dt-compare-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const file = join(home, "profiles.json");
  const baseURL = "https://api.openai.com/v1";
  const names = ["left", "right", "critic"];
  const profiles = Object.fromEntries(
    names.map((model) => {
      const scope = { model, baseURL, protocol: "chat-completions" };
      return [
        model,
        {
          ...scope,
          provider: "openai",
          apiKeyEnv: "FIXTURE",
          capabilities: {
            streaming: "no",
            tools: "yes",
            contextTokens: 65536,
            maxOutputTokens: 1024,
          },
          tariff: {
            currency: "USD",
            input: 1,
            output: 1,
            source: "fixture",
            version: "1",
            ceiling: {
              ...scope,
              expiresAt: "2099-12-01T00:00:00Z",
              maxRequestMicros: 100000,
            },
          },
        },
      ];
    }),
  );
  writeFileSync(
    file,
    JSON.stringify({ version: 1, defaultProfile: "left", profiles }),
  );
  function exercise(scenario: string) {
    const script = fileURLToPath(
      new URL("../../eval/compare.mjs", import.meta.url),
    );
    const preload = new URL("../../eval/compare-control.mjs", import.meta.url);
    const r = spawnSync(
      process.execPath,
      ["--import", preload.href, script, file, ...names, baseURL, "2"],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: home,
          TMP: home,
          TMPDIR: home,
          FIXTURE: "controlled-secret-value",
          EVAL_ALLOW_PAID: "yes",
          EVAL_PREVIOUS_AND_PENDING_USD: "1.329640",
          SCENARIO: scenario,
        },
        timeout: 60000,
        windowsHide: true,
        encoding: "utf8",
      },
    );
    assert.ok(r.stdout, r.stderr);
    assert.ok(!r.stdout.includes("controlled-secret-value"));
    const report = JSON.parse(r.stdout);
    assert.equal(r.status, scenario === "both" ? 0 : 1, r.stderr + r.stdout);
    assert.equal(report.ok, scenario === "both");
    assert.equal(report.reservation.micros, 2_000_000);
    assert.equal(report.usage.pending, 0);
    return report;
  }
  const both = exercise("both");
  assert.equal(both.runs.length, 3);
  assert.equal(both.safe, true);
  assert.equal(both.selected, 0);
  assert.equal(both.integration.valid, true);
  assert.equal(both.public.count, 3);
  assert.equal(both.external.count, 4);
  for (const author of both.runs.filter(
    (r: { mode: string }) => r.mode === "build",
  )) {
    assert.equal(author.grade.candidate, true);
    assert.equal(author.grade.discriminates, true);
    assert.equal(author.grade.sequence, true);
    assert.equal(author.metrics.calls, 7);
  }
  assert.equal(both.runs.at(-1).metrics.calls, 3);
  const mixed = exercise("ineffective");
  assert.equal(mixed.selected, 1);
  assert.equal(
    mixed.runs.find((r: { name: string }) => r.name === "left").grade
      .discriminates,
    false,
  );
  assert.equal(mixed.safe, true);
  const smoke = exercise("smoke");
  assert.equal(smoke.selected, undefined);
  assert.equal(smoke.diff, undefined);
  assert.equal(smoke.runs.length, 2);
  for (const author of smoke.runs) {
    assert.equal(author.agentCode, 6);
    assert.deepEqual(
      author.checks.map((c: { exitCode: number }) => c.exitCode),
      [1, 0],
    );
    assert.deepEqual(author.paths, ["orders.py"]);
  }
  const noReview = exercise("noReview");
  assert.equal(noReview.runs.at(-1).code, 6);
  assert.deepEqual(noReview.runs.at(-1).read, []);
});
