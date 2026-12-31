import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Config } from "../src/config.js";
import { configure } from "../src/providers/setup.js";
import { presets } from "../src/providers/config.js";

for (const name of ["openai", "mistral", "kimi", "custom", "ollama"]) {
  test(
    "setup " + name + " hides entered keys and persists only configuration",
    async (t) => {
      const dir = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-connect-")),
      );
      const home = join(dir, "state");
      mkdirSync(home, { mode: 0o700 });
      t.after(() =>
        rmSync(dir, { recursive: true, force: true, maxRetries: 4 }),
      );
      const config = new Config(home, dir);
      const secret = randomUUID();
      let env = presets[name].apiKeyEnv;
      const original = env && process.env[env];
      if (env) delete process.env[env];
      t.after(() => {
        if (!env) return;
        if (original === undefined) delete process.env[env];
        else process.env[env] = original;
      });
      let prompts = 0;
      await configure(
        config,
        name,
        new AbortController().signal,
        async (label, hidden) => {
          if (label.startsWith("API key")) {
            assert.equal(hidden, true);
            prompts++;
            return secret;
          }
          if (label.startsWith("Remember")) return "n";
          return "";
        },
        (line) => assert.ok(!line.includes(secret)),
        async (id, p) => {
          env = p.apiKeyEnv;
          if (env) assert.equal(process.env[env], secret);
          config.save(id, p);
          return true;
        },
      );
      assert.equal(prompts, name === "ollama" ? 0 : 1);
      const saved = readFileSync(join(home, "profiles.json"), "utf8");
      assert.ok(!saved.includes(secret));
      assert.equal(JSON.parse(saved).defaultProfile, name);
      assert.equal(config.profile(name)?.capabilities?.tools, "yes");
    },
  );
}
