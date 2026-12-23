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
      writeFileSync(join(ref, "large"), Buffer.alloc(65537));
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
      let prompts = 0,
        revoke = false;
      broker.reference = {
        reader: roots.reader(owner)!,
        verify: () => {},
        approve: async (detail) => {
          prompts++;
          assert.match(detail, /enters history/);
          if (revoke) roots.remove("docs");
          return true;
        },
      };
      const registration = broker
        .registry("build", false)
        .find((r) => r.tool.name === referenceName)!;
      assert(registration);
      assert(!JSON.stringify(registration.tool).includes(ref));
      const get = (path?: string, alias?: string) =>
        registration.handle(call(path, alias), signal, () => {});
      assert.equal((await get()).content, "PUBLIC API • тест\nBearer [redacted]");
      assert.equal(prompts, 1);
      assert((await broker.execute(call(), "plan", signal)).denied);
      for (const path of [
        "../other/private.txt",
        join(other, "private.txt"),
        ".env",
        "x/../../outside",
        "x:file",
      ])
        await assert.rejects(get(path));
      await assert.rejects(get("interface.md", "other"));
      assert.equal(prompts, 1);
      for (const path of [
        "foreign/private.txt",
        "linked.txt",
        "blocked.txt",
        "bad",
        "large",
      ])
        await assert.rejects(get(path), /Reference unavailable/);
      revoke = true;
      await assert.rejects(get(), /Reference unavailable/);
      const n = prompts;
      await roots.add("docs", owner, ref, allow);
      await assert.rejects(get(), /Reference unavailable/);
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
      const old = roots.reader(owner)!.prepare("docs", "interface.md");
      config.trust(false);
      config.trust(true);
      assert.throws(() => old.read(() => {}), /Reference unavailable/);
      assert(!roots.reader(owner));
    },
  );
