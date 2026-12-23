import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAdapter,
  presets,
  type ModelEvent,
  type ProbeHooks,
} from "../src/providers/index.js";

test("A08 only typed non-generation HTTP refusals release funds", async (t) => {
  let status = 401;
  t.mock.method(globalThis, "fetch", async () => {
    if (!status) throw Error("HTTP 401");
    if (status === 200)
      return Response.json({ error: { message: "HTTP 401" } });
    return new Response("error", { status, headers: { "retry-after": "0" } });
  });
  const a = createAdapter(presets.custom);
  for (status of [401, 403, 429, 413, 415, 422, 0, 200, 408, 500, 502, 504]) {
    const events: ModelEvent[] = [];
    for await (const e of a.generate(
      { messages: [{ role: "user", content: "x" }] },
      new AbortController().signal,
    ))
      events.push(e);
    const last = events.at(-1);
    assert(last?.type === "error");
    assert.equal(
      !!last.rejected,
      [401, 403, 429, 413, 415, 422].includes(status),
    );
    assert(!events.some((e) => e.type === "usage"));
  }
});
for (const scenario of ["accepted", "denied", "ambiguous", "insufficient"])
  test(
    "Probe per-request accounting, second request " + scenario,
    async (t) => {
      const reserved: Parameters<ProbeHooks["reserve"]>[0][] = [];
      const settled: Parameters<ProbeHooks["settle"]>[] = [];
      let count = 0;
      const hooks: ProbeHooks = {
        reserve(estimate) {
          if (scenario === "insufficient" && count === 1)
            throw Error("over budget");
          assert.equal(estimate.output, 100);
          reserved.push(estimate);
          return String(reserved.length);
        },
        settle(...args) {
          settled.push(args);
        },
      };
      t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, init: RequestInit) => {
          count++;
          assert.equal(reserved.length, count);
          assert.equal(settled.length, count - 1);
          const req = JSON.parse(String(init.body));
          assert.equal(req.max_tokens, 100);
          assert.equal(
            reserved.at(-1)?.input,
            Buffer.byteLength(String(init.body)) + 64,
          );
          if (count === 2 && scenario !== "accepted")
            return new Response("failure", {
              status: scenario === "denied" ? 403 : 503,
            });
          const m = req.messages.at(-1);
          const message =
            count === 1
              ? {
                  tool_calls: [
                    {
                      id: "one",
                      function: {
                        name: "echo_nonce",
                        arguments: JSON.stringify({
                          nonce: m.content
                            .split("with nonce ")[1]
                            .split(" ")[0],
                        }),
                      },
                    },
                  ],
                }
              : { content: m.content };
          return Response.json({
            choices: [{ message, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          });
        },
      );
      const p = {
        ...presets.custom,
        capabilities: { maxOutputTokens: 100 },
        tariff: { currency: "USD", input: 0.1, output: 0.1 },
      };
      const probe = createAdapter(p).probe(
        "test",
        new AbortController().signal,
        hooks,
      );
      if (scenario === "accepted") {
        const result = await probe;
        assert.equal(result.tools, "yes");
        assert("cost" in result);
        assert.equal(result.cost, 0.000002);
      } else
        await assert.rejects(
          probe,
          scenario === "insufficient"
            ? /over budget/
            : scenario === "denied"
              ? /403/
              : /503/,
        );
      assert.equal(count, scenario === "insufficient" ? 1 : 2);
      assert.equal(
        settled.length,
        ["ambiguous", "insufficient"].includes(scenario) ? 1 : 2,
      );
      assert.equal(settled[0][0], "1");
      assert.equal(settled[0][1].input, 2);
      assert.equal(settled[0][2].completed, true);
      if (settled.length === 2) {
        assert.equal(settled[1][0], "2");
        assert.equal(settled[1][2].completed, scenario === "accepted");
        if (scenario === "denied") {
          assert.equal(settled[1][2].rejected, true);
          assert.deepEqual(settled[1][1], { input: 0, output: 0 });
        }
      }
    },
  );
