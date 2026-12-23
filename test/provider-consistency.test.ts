import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAdapter,
  capabilityReport,
  parseProfiles,
  presets,
  type Profile,
} from "../src/providers/index.js";
import { prepare } from "../src/providers/protocol.js";

const reply = async () =>
  Response.json({
    choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 0 },
  });

test("G08 probe and ledger agree when cache creation is unclassified", async (t) => {
  t.mock.method(globalThis, "fetch", reply);
  const a = createAdapter({
    ...presets.custom,
    tariff: { currency: "USD", input: 1, output: 1, cacheWrite: 2 },
  });
  const result = await a.probe("unclassified", AbortSignal.timeout(2000));
  assert("cost" in result);
  assert.equal(result.cost, 0.0002);
  assert("costBasis" in result);
  assert.equal(result.costBasis, "conservative-estimate");
});

test("G07 probe respects disabled tools before reserving or sending", async (t) => {
  const request = t.mock.method(globalThis, "fetch", reply);
  const reserve = t.mock.fn(() => "id");
  const a = createAdapter({
    ...presets.custom,
    capabilities: { tools: "no" },
  });
  await assert.rejects(
    a.probe("text-only", AbortSignal.timeout(2000), { reserve, settle() {} }),
    /tools/,
  );
  assert.equal(request.mock.callCount(), 0);
  assert.equal(reserve.mock.callCount(), 0);
});

test("G07 catalog effort narrows static settings and rejects conflicting requests", async (t) => {
  const p: Profile = {
    ...presets.custom,
    model: "limited",
    capabilities: { effort: ["low", "high"] },
  };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      data: [
        { id: p.model, capabilities: { reasoning_effort: ["low", "max"] } },
        { id: "disabled", capabilities: { reasoning_effort: [] } },
      ],
    }),
  );
  await createAdapter(p).listModels(AbortSignal.timeout(2000));
  // A transient catalog response must not make unrelated profiles unreadable.
  const stored = parseProfiles({
    version: 1,
    defaultProfile: "other",
    profiles: { other: presets.custom, restricted: { ...p, effort: "high" } },
  });
  assert.equal(stored.profiles.restricted.effort, "high");
  assert.throws(
    () => createAdapter(stored.profiles.restricted).estimate({ messages: [] }),
    /effort/,
  );
  const result = capabilityReport(p);
  assert.deepEqual(result.effective.effort, ["low"]);
  assert.deepEqual(result.sources.effort, ["profile", "catalog"]);
  assert.throws(
    () => prepare({ ...p, effort: "high" }, { messages: [] }),
    /effort/,
  );
  assert.equal(
    (prepare({ ...p, effort: "low" }, { messages: [] }).body as any)
      .reasoning_effort,
    "low",
  );
  assert.deepEqual(
    capabilityReport({ ...p, model: "disabled" }).effective.effort,
    [],
  );
  assert.deepEqual(
    capabilityReport({ ...p, capabilities: {} }).effective.effort,
    [],
  );
});

test("G07 malformed effort lists never enter the catalog", async (t) => {
  const p: Profile = { ...presets.custom, baseURL: "http://localhost:1021" };
  for (const levels of [["a", "a"], [false], [""], ["high\ncontrol"]]) {
    const mock = t.mock.method(globalThis, "fetch", async () =>
      Response.json({
        data: [{ id: p.model, capabilities: { reasoning_effort: levels } }],
      }),
    );
    await assert.rejects(
      createAdapter(p).listModels(AbortSignal.timeout(2000)),
      /effort/,
    );
    mock.mock.restore();
  }
});
