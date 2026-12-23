import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  capabilityReport,
  createAdapter,
  parseProfiles,
  type ModelRequest,
} from "../src/providers/index.js";
import {
  installAdapter,
  registerInstalled,
} from "../src/providers/adapter-install.js";
import {
  decodeJson,
  parseMapping,
  readAdapterResponse,
} from "../src/providers/json-adapter.js";
import { prepare } from "../src/providers/protocol.js";

const manifest = {
  version: 1,
  protocol: "json-pulse",
  request: {
    model: "route.id",
    messages: "turns",
    maxOutputTokens: "route.limit",
  },
  response: {
    text: "answer",
    completed: "ok",
    input: "tokens.in",
    output: "tokens.out",
  },
};
const bytes = Buffer.from(JSON.stringify(manifest));
const mapping = parseMapping(bytes);
function fixture(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), "dt-mapping-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(tmp, "home"),
    file = join(tmp, "adapter.json");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(file, bytes);
  return { tmp, home, file };
}

test("F076 strict manifests reject ambiguous JSON, path collisions, hidden controls and builtin overrides", () => {
  const invalid = [
    { version: 2 },
    { protocol: "responses" },
    { protocol: "json-../bad" },
    { protocol: "json-Bad" },
    { command: "secret-canary" },
    { apiKeyEnv: "secret-canary" },
    { baseURL: "https://example.invalid" },
    { response: { ...manifest.response, text: "tokens" } },
    { response: { text: "only" } },
    ...[
      "turns",
      "route",
      "turns.value",
      "bad..key",
      "constructor.x",
      "x.__proto__",
      "prototype",
      "a.b.c.d.e.f.g.h.i",
      "a[0]",
      "${SECRET}",
    ].map((model) => ({ request: { ...manifest.request, model } })),
  ];
  for (const change of invalid)
    assert.throws(
      () =>
        parseMapping(Buffer.from(JSON.stringify({ ...manifest, ...change }))),
      /Invalid JSON adapter manifest/,
    );
  const duplicate = bytes
    .toString()
    .replace('{"version":1', '{"ver\\u0073ion":1,"version":1');
  for (const raw of [
    Buffer.from(duplicate),
    Buffer.from([0xff, ...bytes]),
    Buffer.from("secret-canary"),
  ])
    assert.throws(
      () => parseMapping(raw),
      (error) => !String(error).includes("secret-canary"),
    );
});

test("F076 exact JSON reply must confirm success, plain text and complete integer counters", () => {
  const valid = { ok: true, answer: "yes", tokens: { in: 0, out: 3 } };
  assert.deepEqual(decodeJson(mapping, valid), {
    text: "yes",
    usage: { input: 0, output: 3 },
  });
  for (const change of [
    { ok: false },
    { ok: "true" },
    { error: "ignored" },
    { tool_calls: [] },
    { answer: " " },
    { answer: "\ud800" },
    { answer: [] },
    { tokens: { in: 0 } },
    { tokens: { in: -1, out: 3 } },
    { tokens: { in: 1.5, out: 3 } },
    { tokens: { in: 0, out: "3" } },
    { tokens: { in: Number.MAX_SAFE_INTEGER + 1, out: 3 } },
  ])
    assert.throws(
      () => decodeJson(mapping, { ...valid, ...change }),
      /Invalid or incomplete/,
    );
});

test("F076 JSON wire parser refuses ambiguous, truncated and partial documents", async () => {
  const body = '{"ok":true,"answer":"yes","tokens":{"in":2,"out":3}}';
  const headers = { "Content-Type": "Application/JSON; charset=utf-8" };
  assert.deepEqual(
    await readAdapterResponse(mapping, new Response(body, { headers })),
    { text: "yes", usage: { input: 2, output: 3 } },
  );
  for (const response of [
    new Response(body),
    new Response(body, { headers, status: 206 }),
    new Response(body.slice(0, -1), { headers }),
    new Response(body.replace('"ok":true', '"ok":false,"ok":true'), {
      headers,
    }),
  ])
    await assert.rejects(readAdapterResponse(mapping, response));
});

test("F076 installer rejects oversized input and linked directories", (t) => {
  const { tmp, home, file } = fixture(t);
  writeFileSync(file, Buffer.alloc(16385));
  assert.throws(() => installAdapter(home, file), /16 KiB/);
  writeFileSync(file, bytes);
  const other = join(tmp, "other");
  mkdirSync(other, { mode: 0o700 });
  symlinkSync(
    other,
    join(home, "adapters"),
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(() => installAdapter(home, file), /unsafe adapters/);
  assert.deepEqual(readdirSync(other), []);
});

test("F076 pinned profile has no implicit tools or streams and estimates actual mapped bytes", async (t) => {
  const { tmp, home, file } = fixture(t);
  const { protocol, sha256 } = installAdapter(home, file);
  const p = {
    protocol: protocol + "@" + sha256,
    provider: protocol,
    baseURL: "http://127.0.0.1:1/reply",
    model: "m",
    capabilities: { maxOutputTokens: 19 },
  };
  const parse = (patch: object) =>
    parseProfiles({
      version: 1,
      defaultProfile: "p",
      profiles: { p: { ...p, ...patch } },
    });
  for (const patch of [
    { apiKeyEnv: "DT_KEY" },
    { params: { stop: ["stop"] } },
    { capabilities: { tools: "yes" } },
    { protocol: protocol + "@oops" },
    { model: "m\n" },
    { baseURL: "http://external.invalid/" },
  ])
    assert.throws(() => parse(patch));
  const profiles = parse({});
  registerInstalled(home, profiles);
  const adapter = createAdapter(p);
  const signal = new AbortController().signal;
  await assert.rejects(adapter.listModels(signal), /no catalogue/);
  await assert.rejects(adapter.probe(p.model, signal), /no tool probe/);
  assert.deepEqual(capabilityReport(p).policy, {
    tools: false,
    streaming: false,
    streamingTools: false,
    parallelTools: false,
    legacyDefaults: [],
  });
  const r: ModelRequest = {
    messages: [{ role: "user", content: "Привет" }],
    maxOutputTokens: 500,
  };
  assert.throws(() => prepare(p, r), /Missing or mismatched/);
  assert.deepEqual(adapter.estimate(r), {
    input:
      Buffer.byteLength(
        JSON.stringify({ route: { id: "m", limit: 19 }, turns: r.messages }),
      ) + 64,
    output: 19,
  });
  for (const extra of [
    { outputSchema: {} },
    { tools: [{ name: "x", description: "x", parameters: {} }] },
    { messages: [{ role: "tool" as const, content: "result" }] },
    {
      messages: [{ role: "assistant" as const, content: "abc", native: [{}] }],
    },
  ])
    assert.throws(() => adapter.estimate({ ...r, ...extra }), /plain text/);
  linkSync(join(home, "adapters", protocol + ".json"), join(tmp, "alias"));
  assert.throws(() => createAdapter(p), /unsafe adapter file/);
});
