import test from "node:test";
import assert from "node:assert/strict";
import { prepare } from "../src/providers/protocol.js";
import { compileContract } from "../src/providers/structured.js";
import type { Profile } from "../src/providers/types.js";
const schema = {
  type: "object",
  properties: {
    label: { type: "string", enum: ["ok", "failed"] },
    issues: { type: "array", items: { type: "integer" } },
  },
  additionalProperties: false,
  required: ["label", "issues"],
};
test("F091 structured output sends a protocol-specific schema only after positive evidence", () => {
  for (const protocol of ["responses", "chat-completions", "ollama"]) {
    const p: Profile = {
      protocol,
      model: "s",
      provider: protocol === "ollama" ? "ollama" : "custom",
      baseURL: "http://127.0.0.1:5000",
    };
    const req = {
      messages: [{ role: "user" as const, content: "summary" }],
      outputSchema: schema,
    };
    assert.throws(() => prepare(p, req), /structured/i);
    p.capabilities = { structuredOutput: "yes" };
    const body: any = prepare(p, req).body;
    assert.deepEqual(
      protocol === "responses"
        ? body.text.format.schema
        : protocol === "ollama"
          ? body.format
          : body.response_format.json_schema.schema,
      schema,
    );
    assert.equal(!!body.format, protocol === "ollama");
    assert.equal(!!body.text, protocol === "responses");
    assert.equal(!!body.response_format, protocol === "chat-completions");
  }
});
test("F091 unknown schema keywords, unbounded objects and model violations fail closed", () => {
  const check = compileContract(schema);
  assert(check('{"label":"ok","issues":[4]}'));
  for (const text of [
    "oops",
    "[]",
    '{"label":"OK","issues":[]}',
    '{"label":"ok","issues":[4.5]}',
    '{"label":"ok","issues":[],"added":true}',
  ])
    assert.equal(check(text), false);
  for (const other of [
    { ...schema, required: [] },
    { ...schema, additionalProperties: true },
    { ...schema, $ref: "remote" },
    {
      ...schema,
      properties: {
        label: { type: "string", pattern: "x" },
        issues: { type: "integer" },
      },
    },
  ])
    assert.throws(() => compileContract(other));
});
