import { Ajv } from "ajv";
import { parseWireJson } from "./transport.js";

// Deliberately small common subset. No dynamic refs, regexes, external
// loaders, defaults or coercion. User contracts never come from tool output.
export function compileContract(schema: Record<string, unknown>) {
  let nodes = 0;
  const invalid = () => {
    throw Error(
      "Invalid structured response schema. Use a closed object with all fields required.",
    );
  };
  if (
    !schema ||
    schema.type !== "object" ||
    Buffer.byteLength(JSON.stringify(schema)) > 16384
  )
    invalid();
  function visit(node: any, depth: number) {
    if (
      !node ||
      typeof node !== "object" ||
      Array.isArray(node) ||
      ++nodes > 128 ||
      depth > 8
    )
      invalid();
    const allowed = ["type", "description"];
    if (node.description !== undefined && typeof node.description !== "string")
      invalid();
    if (node.type === "object") {
      allowed.push("properties", "required", "additionalProperties");
      if (
        node.additionalProperties !== false ||
        !node.properties ||
        typeof node.properties !== "object" ||
        Array.isArray(node.properties) ||
        !Array.isArray(node.required)
      )
        invalid();
      const keys = Object.keys(node.properties);
      if (
        keys.length !== node.required.length ||
        new Set(node.required).size !== keys.length
      )
        invalid();
      for (const key of keys) {
        if (
          !node.required.includes(key) ||
          !key ||
          ["__proto__", "constructor", "prototype"].includes(key)
        )
          invalid();
        visit(node.properties[key], depth + 1);
      }
    } else if (node.type === "array") {
      allowed.push("items");
      visit(node.items, depth + 1);
    } else if (node.type === "string") {
      allowed.push("enum");
      if (
        node.enum !== undefined &&
        (!Array.isArray(node.enum) ||
          node.enum.some((x: unknown) => typeof x !== "string"))
      )
        invalid();
    } else if (!["integer", "number", "boolean"].includes(node.type)) invalid();
    if (Object.keys(node).some((k) => !allowed.includes(k))) invalid();
  }
  visit(schema, 0);
  const validate = new Ajv({
    ownProperties: true,
    strict: true,
    allErrors: false,
  }).compile(schema);
  return (text: string) => {
    try {
      // Check the original spelling before JSON.parse can collapse duplicate
      // fields. The validated answer is returned to the user verbatim.
      return !!validate(parseWireJson(text));
    } catch {
      return false;
    }
  };
}
