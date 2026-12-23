import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Config } from "../src/config.js";
import { AgentRegistry } from "../src/runtime/registry.js";
function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-roster-")));
  const home = join(base, "home");
  mkdirSync(home, { mode: 0o700 });
  function project(name: string) {
    const root = join(base, name);
    mkdirSync(root);
    const c = new Config(home, root);
    c.trust(true);
    return c;
  }
  const c = project("p1"),
    d = project("p2");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  return { c, d, reg: new AgentRegistry(c), peer: new AgentRegistry(d) };
}
const yes = async () => true;
const params = JSON.stringify({
  instructions: "Run parser tests",
  mode: "review",
  profile: "demo",
  tools: ["read_file"],
  skills: ["project:csv"],
  mcp: ["docs"],
  maxSteps: 4,
  timeoutMs: 8000,
  maxTokens: 4000,
  maxCost: 0,
  criteria: ["npm test"],
});
test("F142 built-ins, private persistent specialists and teams, reviewed JSON roundtrip", async (t) => {
  const { c, d, reg, peer } = fixture(t);
  for (const id of [
    "architect",
    "researcher",
    "backend",
    "frontend",
    "qa",
    "reviewer",
    "critic",
    "performance",
    "security",
  ])
    assert.equal(reg.get(id).name, id);
  assert.equal(reg.members("engineering").length, 3);
  await reg.command("create parser " + params, yes);
  await reg.command(
    "edit parser " + JSON.stringify({ description: "updated" }),
    yes,
  );
  assert.equal(new AgentRegistry(c).get("parser").description, "updated");
  assert.equal(reg.get("parser").maxCost, 0);
  assert.throws(() => peer.get("parser"));
  await reg.command("clone parser alternate", yes);
  await reg.command("team create csv parser,qa", yes);
  await reg.command("team clone csv csv2", yes);
  await reg.command("team edit csv2 alternate,reviewer", yes);
  assert.deepEqual(
    new AgentRegistry(c).members("csv2").map((s) => s.name),
    ["alternate", "reviewer"],
  );
  await assert.rejects(reg.command("remove alternate", yes));
  await reg.command("team remove csv2", yes);
  await reg.command("remove alternate", yes);
  const doc = await reg.command("export team csv", yes);
  await peer.command(
    "import " + (typeof doc === "string" ? doc : JSON.stringify(doc)),
    yes,
  );
  assert.deepEqual(peer.members("csv"), reg.members("csv"));
  await assert.rejects(
    peer.command(
      "import " + (typeof doc === "string" ? doc : JSON.stringify(doc)),
      yes,
    ),
  );
  assert.deepEqual(readdirSync(c.root), []);
  assert.deepEqual(readdirSync(d.root), []);
});
test("F142 no implicit writes, secrets, unknown privileges, invalid limits, stale approval or cross-project leakage", async (t) => {
  const { reg, c } = fixture(t);
  for (const input of [
    "create qa " + params,
    "clone qa __proto__",
    "clone qa ../qa",
    "remove reviewer",
    "team create foo missing",
    "team create bar qa,qa",
  ])
    await assert.rejects(reg.command(input, yes));
  for (const patch of [
    { apiKey: "no" },
    { name: "admin" },
    { profile: "unknown" },
    { effort: "none" },
    { instructions: "password=plaintextsecret1234" },
    { mode: "admin" },
    { maxSteps: 0 },
    { timeoutMs: -1 },
    { maxCost: -1 },
    { maxTokens: 1.5 },
    { permissions: { write: "allow" } },
    { tools: ["*"] },
  ])
    await assert.rejects(
      reg.command(
        "create invalid " + JSON.stringify({ ...JSON.parse(params), ...patch }),
        yes,
      ),
    );
  await assert.rejects(reg.command("create off " + params, async () => false));
  assert.throws(() => reg.get("off"));
  await assert.rejects(
    reg.command("create race " + params, async () => {
      await new AgentRegistry(c).command("clone qa reviewer2", yes);
      return true;
    }),
    /changed/i,
  );
  assert.throws(() => reg.get("race"));
  assert.ok(reg.get("reviewer2"));
  await assert.rejects(
    reg.command("create revoke " + params, async () => {
      c.trust(false);
      return true;
    }),
    /trust/i,
  );
  assert.throws(() => reg.get("revoke"));
});

test("F142 trust revocation and optimistic project cleanup never leak custom templates", async (t) => {
  const { c, reg } = fixture(t);
  await reg.command("clone qa qa2", yes);
  const before = reg.revision();
  await reg.command("team create sample qa2,qa", yes);
  assert.throws(() => reg.forgetAtRevision(before), /changed/);
  c.trust(false);
  assert.throws(() => reg.get("qa2"));
  assert.throws(() => reg.members("sample"));
  assert.equal(reg.list().length, 9);
  assert.throws(() => reg.forgetAtRevision(reg.revision()), /trust/i);
  c.trust(true);
  assert.equal(reg.members("sample").length, 2);
  reg.forgetAtRevision(reg.revision());
  assert.throws(() => reg.get("qa2"));
});

test("F142 a new trust grant cannot validate an old roster approval", async (t) => {
  const { c, reg } = fixture(t);
  const observer = new Config(c.home, c.root);
  await assert.rejects(
    reg.command("clone qa before_revoke", async () => {
      observer.trust(false);
      observer.trust(true);
      return true;
    }),
    /trust/i,
  );
  assert.equal(reg.revision(), 0);
  assert.throws(() => reg.get("before_revoke"));
});

test("F048 bounded read scopes roundtrip, [] denies workspace and unsupported attachment or write rights fail closed", async (t) => {
  const { reg, c, peer } = fixture(t);
  const a = {
    mode: "review",
    instructions: "inspect",
    description: "review permitted files",
    role: "audit",
    readPaths: ["src/Функции", "docs/one file.md"],
  };
  await reg.command("create narrow " + JSON.stringify(a), yes);
  assert.deepEqual(new AgentRegistry(c).get("narrow").readPaths, a.readPaths);
  const doc = await reg.command("export narrow", yes);
  await peer.command(
    "import " + (typeof doc === "string" ? doc : JSON.stringify(doc)),
    yes,
  );
  assert.deepEqual(peer.get("narrow"), reg.get("narrow"));
  for (const patch of [
    { mode: "build" },
    { skills: ["user:review"] },
    { mcp: ["server"] },
    ...[
      null,
      "src",
      [1],
      [".."],
      ["/root"],
      ["."],
      ["a", "a"],
      ["a//b"],
      ["a/.."],
      ["a/.git/config"],
      ["a*"],
      ["dir/"],
      ["C:/a"],
      ["x\\y"],
      [".env"],
      ["CON"],
      Array.from({ length: 65 }, (_, i) => String(i)),
    ].map((readPaths) => ({ readPaths })),
  ]) {
    await assert.rejects(
      reg.command("edit narrow " + JSON.stringify(patch), yes),
      /readPaths/,
      JSON.stringify(patch),
    );
  }
  assert.deepEqual(reg.get("narrow").readPaths, a.readPaths);
  await reg.command('edit narrow {"readPaths":[]}', yes);
  assert.deepEqual(reg.get("narrow").readPaths, []);
});
