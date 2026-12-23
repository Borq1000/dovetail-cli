import test from "node:test";
import assert from "node:assert/strict";
import { assessStrategy, forecastRequest } from "../src/runtime/strategy.js";
import type { Profile } from "../src/providers/index.js";
import { Store } from "../src/store/index.js";

const resources = {
  room: 16000,
  coordinationBytes: 4000,
  requestMicros: 8000,
  remainingMicros: 48000,
};
test("F002 auto evaluates ordering, risk and explicit delegation opt-outs in both languages", () => {
  for (const [text, strategy] of [
    ["fix typo in one.md", "single"],
    ["правки документации и серверной части", "team"],
    ["backend depends on frontend", "review"],
    ["ревью прав доступа", "review"],
    ["backend client avoid multiple agents", "single"],
    ["Review backend and frontend. Do not use sub-agents.", "single"],
    ["Review backend and frontend. Don’t spawn workers.", "single"],
    ["Проверь бэкенд и фронтенд. Не запускай субагентов.", "single"],
    ["Проверь бэкенд и фронтенд. Не используй других агентов.", "single"],
    ["Проверь бэкенд и фронтенд без субагентов", "single"],
    ["исправить параллельно a.ts б.go c.py", "team"],
    ["a.ts a.ts a.ts independently", "single"],
  ])
    assert.equal(assessStrategy(text, resources).recommended, strategy, text);
});
test("F015 forecast accounts for coordinator schema, exact budget boundary, ordered work and turn limits", () => {
  const text = "backend and frontend";
  const initial = assessStrategy(text, resources);
  assert.equal(initial.estimatedMicros, 40000);
  assert.equal(initial.requiredMicros, 48000);
  assert.equal(
    assessStrategy("security review", { ...resources, remainingMicros: 39999 })
      .reason,
    "budget",
  );
  assert.equal(
    assessStrategy("security review", { ...resources, remainingMicros: 40000 })
      .recommended,
    "review",
  );
  assert.equal(initial.room, 12000);
  assert.equal(initial.recommended, "team");
  assert.equal(
    assessStrategy(text + " sequentially", resources).estimatedMicros,
    32000,
  );
  for (const [changes, reason] of [
    [{ remainingMicros: 47999 }, "budget"],
    [{ requestMicros: null }, "unknown-cost"],
    [{ remainingMicros: null }, "unknown-cost"],
    [{ coordinationBytes: 11905 }, "context"],
    [{ maxActions: 1 }, "turn-limit"],
    [{ maxSteps: 2 }, "turn-limit"],
  ] as const) {
    const value = assessStrategy(text, { ...resources, ...changes });
    assert.equal(value.recommended, "single");
    assert.equal(value.reason, reason);
  }
  assert.equal(assessStrategy(text, { room: 16000 }).recommended, "team");
});
test("F015 auto funds the actual completion hold before offering parallel work", (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const tariff = { currency: "USD", input: 1, output: 1 };
  const usage = { input: 7500, output: 500 };
  for (const remainingMicros of [40000, 47999, 48000]) {
    const id = db.create("lead").id;
    db.append(id, "budget", {
      currency: "USD",
      maxCost: remainingMicros / 1e6,
    });
    const forecast = assessStrategy("backend and frontend", {
      ...resources,
      remainingMicros: db.budgetStatus(id)?.remainingMicros,
    });
    for (const step of ["plan", "dispatch"])
      db.settle(
        db.reserve(id, "lead", usage, tariff, undefined, { stepId: step }),
        usage,
      );
    db.reserve(id, "lead", usage, tariff, undefined, undefined, {
      completion: { key: id, start: true },
    });
    db.reserve(id, "first", usage, tariff);
    const second = () => db.reserve(id, "second", usage, tariff);
    if (remainingMicros < 48000) {
      assert.throws(second, /budget/i);
      assert.equal(forecast.recommended, "single");
    } else {
      second();
      assert.equal(db.budgetStatus(id)?.remainingMicros, 0);
      assert.equal(forecast.recommended, "team");
    }
  }
});
test("F015 strict forecast requires a matching ceiling and currency", () => {
  const provider: Profile = {
    provider: "custom",
    protocol: "chat-completions",
    model: "mini",
    baseURL: "http://127.0.0.1:1234",
    capabilities: { contextTokens: 8192, maxOutputTokens: 1024 },
  };
  assert.equal(forecastRequest(provider), null);
  provider.tariff = { currency: "USD", input: 1, output: 2, cacheWrite: 3 };
  assert.equal(forecastRequest(provider), 7168 * 3 + 1024 * 2);
  assert.equal(forecastRequest(provider, { currency: "EUR" }), null);
  const strict = { currency: "USD", strict: true };
  assert.equal(forecastRequest(provider, strict), null);
  provider.tariff.version = "1";
  provider.tariff.source = "fixture";
  provider.tariff.ceiling = {
    model: provider.model,
    protocol: provider.protocol,
    baseURL: provider.baseURL,
    maxRequestMicros: 25000,
    expiresAt: "2099-12-31T23:59:59Z",
  };
  assert.equal(forecastRequest(provider, strict), 25000);
  provider.model = "changed";
  assert.equal(forecastRequest(provider, strict), null);
});
