import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { Store } from "../src/store/index.js";
import { memoryRecipient } from "../src/store/memory.js";
import { reviewPacket } from "../src/store/review.js";
function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-review-"))),
    root = join(base, "app"),
    home = join(base, "data");
  mkdirSync(root);
  const db = new Store(root, home),
    c = new Config(home, root),
    s = db.create("author", "plan");
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  c.trust(true);
  const p = {
    provider: "custom",
    protocol: "responses",
    model: "reviewer",
    baseURL: "http://localhost:9000",
    capabilities: { tools: "no" as const },
  };
  c.save("review", p);
  const recipient = memoryRecipient("review", p, c.trustVersion);
  const selected = db.knowledge.add(s.id, "decision", "Keep CSV", {
    alternative: "replace",
    reason: "offline",
  });
  const privateFact = db.knowledge.add(s.id, "project", "private project fact");
  db.knowledge.pin(s.id, selected, recipient);
  db.knowledge.pin(s.id, privateFact, memoryRecipient("author"));
  db.append(s.id, "message.assistant", { content: "author said ship it" });
  writeFileSync(join(root, "report.txt"), "review this");
  writeFileSync(join(root, "denied.txt"), "deny content");
  const b = new Broker(c, db, s.id, async () => true, "read-only");
  return { root, db, c, s, b, p, selected, privateFact };
}
test("I13 a blind packet omits unknown grants, denied paths and author commentary and reports missing checks", async (t) => {
  const { b, selected, privateFact } = fixture(t);
  const packet = reviewPacket(
    b,
    "review",
    {
      facts: [selected.id, privateFact.id],
      paths: ["report.txt", "denied.txt"],
      requiresTools: true,
    },
    (file) => file === "report.txt",
  );
  assert.match(packet.preview, /review this/);
  assert.match(packet.preview, /Keep CSV/);
  assert.doesNotMatch(
    packet.preview,
    /private project fact|author said|deny content|denied.txt/,
  );
  assert.deepEqual(JSON.parse(packet.preview).missing, {
    facts: 1,
    files: 1,
    tools: true,
  });
  assert.equal(JSON.parse(packet.preview).complete, false);
  await assert.rejects(
    packet.approve(packet.preview.replace("Keep CSV", "Use JSON")),
    /changed/,
  );
  const confirmed = await packet.approve(packet.preview);
  assert.equal(confirmed, packet.preview);
  await assert.rejects(packet.approve(packet.preview), /used/);
});
test("I13 stale file, fact, model, tools and disclosure changes abort without dispatch", async (t) => {
  const { root, b, c, p, s, db, selected } = fixture(t);
  let allow = true;
  const draft = () =>
    reviewPacket(
      b,
      "review",
      { facts: [selected.id], paths: ["report.txt"], requiresTools: false },
      () => allow,
    );
  const altered = draft();
  assert(JSON.parse(altered.preview).complete);
  writeFileSync(join(root, "report.txt"), "new");
  await assert.rejects(altered.approve(altered.preview), /changed/);
  const grant = draft();
  allow = false;
  await assert.rejects(grant.approve(grant.preview), /changed/);
  allow = true;
  const replaced = draft();
  c.save("review", { ...p, model: "other", capabilities: { tools: "yes" } });
  await assert.rejects(replaced.approve(replaced.preview), /changed/);
  c.save("review", p);
  const pending = draft();
  b.approve = async () => {
    db.knowledge.withdraw(s.id, selected);
    return true;
  };
  await assert.rejects(pending.approve(pending.preview), /changed/);
});

test("I13 alternate path spellings and protected file text cannot bypass exclusions", (t) => {
  const { root, b } = fixture(t);
  writeFileSync(join(root, "private.txt"), "token=secret-value");
  const draft = reviewPacket(
    b,
    "review",
    {
      facts: [],
      paths: ["./denied.txt", "folder/../denied.txt", "private.txt"],
      requiresTools: false,
    },
    (path) => path !== "denied.txt",
  );
  assert.doesNotMatch(
    draft.preview,
    /secret-value|deny content|private.txt|denied.txt/,
  );
  assert.equal(JSON.parse(draft.preview).missing.files, 3);
});
