import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";

test("page exposes controls, local navigation and syntactically valid scripts", () => {
  const html = readFileSync(new URL("./weekend.html", import.meta.url), "utf8");
  assert.ok(Buffer.byteLength(html) <= 12000);
  for (const token of ["Тихо", "viewport", "/api/stays", "/?stay=", "/stays/"])
    assert.ok(html.includes(token), token);
  assert.ok([...html.matchAll(/<input\b/gi)].length >= 3);
  assert.doesNotMatch(html, /innerHTML|document\.write|<script[^>]+src\s*=/i);
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length);
  for (const [, body] of scripts) new Script(body);
});
