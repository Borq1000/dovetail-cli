import { test } from "node:test";
import assert from "node:assert/strict";
import { retireReads } from "../src/core/context.js";
import type { Message, ModelRequest, Profile } from "../src/providers/types.js";
import { scope, prepare } from "../src/providers/protocol.js";

const p: Profile = {
  provider: "openai",
  protocol: "responses",
  baseURL: "https://api.openai.com/v1",
  model: "fixture",
  capabilities: { tools: "yes", contextTokens: 50000 },
};
function pair(id: string, name: string = "read_file", extra = {}): Message[] {
  const args = { path: "a.ts" };
  const items = [
    { type: "reasoning", id: "rs_" + id, encrypted_content: "x".repeat(2200) },
    {
      type: "function_call",
      id: "fc_" + id,
      call_id: id,
      name,
      arguments: JSON.stringify(args),
    },
  ];
  return [
    {
      role: "assistant",
      content: "",
      calls: [{ id, name, arguments: args }],
      native: [{ scope: scope(p), items, ids: [id], localIds: [id] }],
    },
    {
      role: "tool",
      callId: id,
      content: JSON.stringify({
        untrusted: true,
        ok: true,
        content: "ok",
        ...extra,
      }),
    },
  ];
}
test("Responses pressure retires whole old reads without restoring them or losing writes, user instructions or latest context", () => {
  const source: ModelRequest = {
    messages: [
      { role: "user", content: "Keep all instructions" },
      ...pair("a"),
      ...pair("b", "replace_text"),
      ...pair("c", "read_file", { operatorRevised: true }),
      ...pair("d", "read_file", { ok: false }),
      ...pair("e", "list_files"),
      ...Array.from({ length: 6 }, (_, i) => pair("recent" + i)).flat(),
    ],
  };
  const request = structuredClone(source);
  const retired = new Set<string>();
  assert.equal(retireReads(request, 1, retired), 2);
  assert.deepEqual([...retired], ["a", "e"]);
  assert.equal(source.messages.length, 23);
  assert.deepEqual(request.messages.slice(-12), source.messages.slice(-12));
  assert.deepEqual(request.messages[0], source.messages[0]);
  assert.doesNotThrow(() => prepare(p, request));
  const later = structuredClone(source);
  retireReads(later, 1000000, retired);
  assert.deepEqual(later, request);
});
test("non-native, incomplete and parallel calls are kept", () => {
  const a = pair("a"),
    b = pair("b"),
    c = pair("c");
  delete a[0].native;
  b[1].callId = "other";
  c[0].calls!.push({ id: "parallel", name: "list_files", arguments: {} });
  const messages = [
    ...a,
    ...b,
    ...c,
    ...Array.from({ length: 6 }, (_, i) => pair("r" + i)).flat(),
  ];
  assert.equal(retireReads({ messages }, 1, new Set()), 0);
});
