import assert from "node:assert/strict";
import test from "node:test";
import {
  cachedModels,
  cacheModels,
  capabilityReport,
  catalogStatus,
  invalidateCatalog,
} from "../src/providers/capabilities.js";
import {
  catalogProfile,
  selectCatalogModel,
} from "../src/providers/catalog.js";
import { presets } from "../src/providers/config.js";

test("F077 provider shortcuts require one account, exact profile names win", () => {
  const first = { ...presets.custom };
  const peer = { ...first, model: "different" };
  assert.equal(catalogProfile({ first, peer }, "custom"), "first");
  assert.equal(catalogProfile({ first }, "ambiguous"), undefined);
  for (const second of [
    { ...peer, apiKeyEnv: "DIFFERENT_TEST_CREDENTIAL" },
    { ...peer, protocol: "responses" },
    { ...peer, baseURL: first.baseURL + "/other" },
  ]) {
    assert.throws(
      () => catalogProfile({ first, second }, "custom"),
      /Multiple accounts/,
    );
    assert.equal(catalogProfile({ first, second }, "second"), "second");
  }
});

test("F077 IDs must retain their exact representation and selection must retain its endpoint", () => {
  const source = { ...presets.custom, model: "v1" };
  const id = "Org/Model β:2";
  cacheModels(source, [{ id }]);
  for (const bad of [
    "",
    " blank",
    "blank ",
    "a\u0000b",
    "a\u202eb",
    "a\u200bb",
    "a\u2028b",
    "a".repeat(2049),
  ])
    assert.throws(() => cacheModels(source, [{ id: bad }]), /model ID/);
  assert.throws(() => selectCatalogModel(source, id.toLowerCase()), /model ID/);
  const selected = selectCatalogModel(source, id);
  source.baseURL += "/other";
  assert.equal(selected.profile.baseURL, presets.custom.baseURL);
  assert.equal(selected.profile.model, id);
  assert.throws(() => selectCatalogModel(source, id), /fresh catalog/);
  cacheModels(selected.profile, [
    { id, capabilities: { contextTokens: 3000 } },
  ]);
  assert.throws(selected.verify, /Catalog changed/);
});

test("F274 failed refresh cannot grant tools or remove prior restrictions", () => {
  const p = {
    ...presets.custom,
    baseURL: presets.custom.baseURL + "/refresh",
    capabilities: { tools: "unknown" as const, streaming: "yes" as const },
  };
  cacheModels(p, [
    {
      id: p.model,
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 19,
      },
    },
  ]);
  const before = capabilityReport(p);
  assert.equal(before.policy.tools, true);
  assert.equal(before.catalogStale, false);
  invalidateCatalog(p);
  assert.throws(
    () => cacheModels(p, [{ id: "duplicate" }, { id: "duplicate" }]),
    /ambiguous/,
  );
  assert.equal(cachedModels(p), undefined);
  assert.equal(catalogStatus(p)?.stale, true);
  const after = capabilityReport(p);
  assert.equal(after.catalogStale, true);
  assert.equal(after.policy.tools, false);
  assert.equal(after.policy.streaming, false);
  assert.equal(after.effective.contextTokens, 32768);
  assert.equal(after.outputLimit, 19);
});
