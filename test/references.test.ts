import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  linkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ReferenceRoots, referenceName } from "../src/security/references.js";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";

for (const owner of ["main", "author"])
  test(
    "F064 read-only named reference and stale handle refusal • " + owner,
    async (t) => {
      const base = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-reference-")),
      );
      const dir = (name: string) => {
        const path = join(base, name);
        mkdirSync(path, { mode: 0o700 });
        return path;
      };
      const home = dir("private"),
        root = dir("repo"),
        ref = dir("third party"),
        other = dir("other");
      const config = new Config(home, root);
      config.trust(true);
      const local =
        owner === "main"
          ? config
          : new Config(dir("private-worker"), dir("checkout"));
      if (local !== config) config.bindChild(local);
      const db = new Store(local.root, local.home);
      t.after(() => {
        db.close();
        rmSync(base, { recursive: true, force: true, maxRetries: 4 });
      });
      const broker = new Broker(
        local,
        db,
        db.create("demo", "build").id,
        async () => assert.fail("wrong prompt"),
        "workspace",
      );
      const signal = AbortSignal.timeout(20000);
      writeFileSync(
        join(ref, "interface.md"),
        "PUBLIC API • тест\nBearer ABCDEFG123456",
      );
      writeFileSync(join(other, "private.txt"), "unshared");
      writeFileSync(join(ref, "large"), Buffer.alloc(65537, 65));
      writeFileSync(join(ref, "limit"), Buffer.alloc(65536, 65));
      writeFileSync(join(ref, "binary"), Buffer.from([65, 0, 66]));
      writeFileSync(join(ref, "bad"), Buffer.from([255, 254, 1]));
      writeFileSync(join(ref, ".dovetailignore"), "blocked.txt\n");
      writeFileSync(join(ref, "blocked.txt"), "private");
      linkSync(join(other, "private.txt"), join(ref, "linked.txt"));
      symlinkSync(
        other,
        join(ref, "foreign"),
        process.platform === "win32" ? "junction" : "dir",
      );
      let version = 1;
      const roots = new ReferenceRoots(config, () => version);
      const allow = async () => true;
      const saved = process.env.DT_REF_TEST_SECRET;
      try {
        process.env.DT_REF_TEST_SECRET = "fixture-secret-alias";
        await assert.rejects(
          roots.add("fixture-secret-alias", owner, ref, allow),
        );
      } finally {
        if (saved === undefined) delete process.env.DT_REF_TEST_SECRET;
        else process.env.DT_REF_TEST_SECRET = saved;
      }
      await assert.rejects(
        roots.add("docs", owner, ref, async () => {
          roots.clear();
          return true;
        }),
        /Reference unavailable/,
      );
      assert(!roots.reader(owner));
      if (process.platform === "win32") {
        await roots.add(
          "docs",
          owner,
          ref[0].toLowerCase() + ref.slice(1),
          allow,
        );
        assert.equal(roots.list()[0].path, ref);
        roots.clear();
      }
      for (const path of [base, root, home, join(ref, "foreign")])
        await assert.rejects(roots.add("docs", owner, path, allow));
      assert.equal(
        await roots.add("docs", owner, ref, async () => false),
        false,
      );
      assert(!roots.reader(owner));
      const call = (path = "interface.md", alias = "docs") => ({
        name: referenceName,
        id: "ref",
        arguments: { path, root: alias },
      });
      assert((await broker.execute(call(), "build", signal)).denied);
      await roots.add("docs", owner, ref, allow);
      assert(!roots.reader(owner === "main" ? "author" : "main"));
      assert.equal(
        roots
          .reader(owner)!
          .prepare("docs", "limit")
          .read(() => {}).length,
        65536,
      );
      let prompts = 0,
        consent = true,
        revoke = false;
      broker.reference = {
        reader: roots.reader(owner)!,
        verify: () => {},
        approve: async (detail) => {
          prompts++;
          assert.match(detail, /enters history/);
          if (revoke) roots.remove("docs");
          return consent;
        },
      };
      if (owner === "author") {
        // A roster may contain a specialist literally named "main".
        await roots.add("coordinator", "main", ref, allow);
        const worker = broker.reference;
        broker.reference = { ...worker, reader: roots.reader("main")! };
        assert(
          !broker.tools("build", false).some((t) => t.name === referenceName),
        );
        assert(
          (
            await broker.execute(
              call("interface.md", "coordinator"),
              "build",
              signal,
            )
          ).denied,
        );
        assert.equal(prompts, 0);
        broker.reference = worker;
      }
      const registration = broker
        .registry("build", false)
        .find((r) => r.tool.name === referenceName)!;
      assert(registration);
      assert(!JSON.stringify(registration.tool).includes(ref));
      const get = (path?: string, alias?: string) =>
        registration.handle(call(path, alias), signal, () => {});
      assert.equal(
        (await get()).content,
        "PUBLIC API • тест\nBearer [redacted]",
      );
      assert.equal(prompts, 1);
      assert((await broker.execute(call(), "plan", signal)).denied);
      for (const path of [
        "../other/private.txt",
        join(other, "private.txt"),
        ".env",
        "x/../../outside",
        "x:file",
        "con.txt",
        "preview\ntext",
        "preview\ttext",
        "preview\u2028text",
      ])
        await assert.rejects(get(path));
      await assert.rejects(get("interface.md", "other"));
      assert.equal(prompts, 1);
      consent = false;
      const refused = await get();
      assert(refused.denied);
      assert.doesNotMatch(refused.content, /PUBLIC API|third party/);
      assert.equal(prompts, 2);
      consent = true;
      for (const path of [
        "foreign/private.txt",
        "linked.txt",
        "blocked.txt",
        "bad",
        "binary",
        "large",
      ])
        await assert.rejects(get(path), /Reference unavailable/);
      revoke = true;
      assert((await get()).denied);
      const last = db.approvalHistory(broker.id).items.at(-1)!;
      assert("revoked" in last && last.revoked && !last.approved);
      assert.equal(last.decision, "revoked");
      assert(
        !broker.tools("build", false).some((t) => t.name === referenceName),
      );
      const n = prompts;
      await roots.add("docs", owner, ref, allow);
      assert((await get()).denied);
      assert.equal(prompts, n);
      const prepared = roots.reader(owner)!.prepare("docs", "interface.md");
      if (owner === "author") version++;
      else {
        renameSync(ref, join(base, "moved"));
        mkdirSync(ref);
        writeFileSync(join(ref, "interface.md"), "changed identity");
      }
      assert.throws(() => prepared.read(() => {}), /Reference unavailable/);
      roots.clear();
      await roots.add("docs", owner, ref, allow);
      broker.reference.reader = roots.reader(owner)!;
      assert(
        broker.tools("build", false).some((t) => t.name === referenceName),
      );
      const old = roots.reader(owner)!.prepare("docs", "interface.md");
      config.trust(false);
      config.trust(true);
      assert.throws(() => old.read(() => {}), /Reference unavailable/);
      assert(!roots.reader(owner));
      assert(
        !broker.tools("build", false).some((t) => t.name === referenceName),
      );
    },
  );
