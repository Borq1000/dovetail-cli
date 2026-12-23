import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { inspectStateAcl, parseAclCounts } from "../src/security/acl.js";

test("state ACL counts do not claim protection when absent, unsupported or broad", () => {
  assert.equal(parseAclCounts("0 1 0 0 0").status, "no-unexpected-allow");
  assert.equal(parseAclCounts("1 1 0 0 0").status, "warning");
  assert.equal(parseAclCounts("0 1 0 1 0").status, "warning");
  assert.equal(parseAclCounts("0 0 0 0 1").status, "warning");
  assert.equal(parseAclCounts("0 0 1 0 0").status, "unknown");
  assert.equal(parseAclCounts("invalid response").status, "unknown");
});
test("state ACL diagnostics are read-only and use literal paths", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "acl test ")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = realpathSync.native(
    mkdtempSync(join(base, "данные '$env' [$] ")),
  );
  const file = join(home, "canary");
  writeFileSync(file, "no disclosure");
  const descriptor = () =>
    process.platform !== "win32"
      ? ""
      : execFileSync(
          join(
            process.env.SystemRoot!,
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "[Convert]::ToBase64String([IO.Directory]::GetAccessControl($env:ACL_TEST_HOME).GetSecurityDescriptorBinaryForm())",
          ],
          {
            cwd: process.env.SystemRoot!,
            windowsHide: true,
            env: { SystemRoot: process.env.SystemRoot!, ACL_TEST_HOME: home },
            timeout: 10000,
          },
        ).toString();
  const before = descriptor();
  const result = await inspectStateAcl(home);
  if (process.platform === "win32") {
    assert.notEqual(result.status, "unknown", result.reason);
    assert.equal(typeof result.inherited, "boolean");
    t.diagnostic(JSON.stringify(result));
    const alias = join(base, "alias");
    symlinkSync(home, alias, "junction");
    assert.equal((await inspectStateAcl(alias)).status, "unknown");
  } else assert.equal(result.status, "unknown");
  assert.equal(
    (await inspectStateAcl(join(base, "missing"))).status,
    "unknown",
  );
  assert.equal((await inspectStateAcl("relative")).status, "unknown");
  assert.equal((await inspectStateAcl(file)).status, "unknown");
  assert.doesNotMatch(JSON.stringify(result), /no disclosure|данные|S-1-/);
  assert.deepEqual(readdirSync(home), ["canary"]);
  assert.equal(descriptor(), before);
  assert.equal(readFileSync(file, "utf8"), "no disclosure");
});

import { createPrivateStateDir } from "../src/security/acl.js";
import { statSync, mkdirSync } from "node:fs";
test("new private state protects inherited Windows ACL and never modifies existing directories", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "private acl ")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "данные '$env' [$]");
  const existing = join(base, "existing");
  mkdirSync(existing);
  writeFileSync(join(existing, "canary"), "preserve");
  const old = await inspectStateAcl(existing);
  assert.throws(() => createPrivateStateDir(existing));
  assert.deepEqual(await inspectStateAcl(existing), old);
  assert.equal(readFileSync(join(existing, "canary"), "utf8"), "preserve");
  createPrivateStateDir(home);
  assert.deepEqual(readdirSync(home), []);
  const child = join(home, "child");
  mkdirSync(child);
  writeFileSync(join(child, "canary"), "preserve");
  assert.throws(() => createPrivateStateDir(home));
  assert.equal(readFileSync(join(child, "canary"), "utf8"), "preserve");
  if (process.platform === "win32") {
    const acl = await inspectStateAcl(home);
    assert.equal(acl.status, "no-unexpected-allow", acl.reason);
    assert.equal(acl.inherited, false);
    const nested = await inspectStateAcl(child);
    assert.equal(nested.status, "no-unexpected-allow", nested.reason);
    assert.equal(nested.inherited, true);
  } else assert.equal(statSync(home).mode & 0o077, 0);
  assert.deepEqual(
    readdirSync(base).sort(),
    ["existing", "данные '$env' [$]"].sort(),
  );
});

test("state creation refuses a directory created by a racing process", async (t) => {
  const { stateDir } = await import("../src/config.js");
  const { default: fs } = await import("node:fs");
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "state-race-")));
  const old = process.env.DOVETAIL_HOME;
  const target = join(base, "private");
  const project = join(base, "project");
  fs.mkdirSync(project);
  process.env.DOVETAIL_HOME = target;
  t.after(() => {
    if (old === undefined) delete process.env.DOVETAIL_HOME;
    else process.env.DOVETAIL_HOME = old;
    rmSync(base, { recursive: true, force: true });
  });
  const exists = fs.existsSync;
  let probes = 0;
  t.mock.method(fs, "existsSync", (path: string) => {
    if (path === target && ++probes === 2) {
      fs.mkdirSync(target);
      return false;
    }
    return exists(path);
  });
  assert.throws(() => stateDir(project, false), /exists|EEXIST/);
  assert.deepEqual(readdirSync(target), []);
});

test(
  "Unix state is checked before trust or ephemeral profile loading",
  { skip: process.platform === "win32" },
  async (t) => {
    const { stateDir } = await import("../src/config.js");
    const { chmodSync } = await import("node:fs");
    const base = realpathSync.native(
      mkdtempSync(join(tmpdir(), "state-mode-")),
    );
    const home = join(base, "home");
    const root = join(base, "project");
    const old = process.env.DOVETAIL_HOME;
    t.after(() => {
      if (old === undefined) delete process.env.DOVETAIL_HOME;
      else process.env.DOVETAIL_HOME = old;
      rmSync(base, { recursive: true, force: true });
    });
    mkdirSync(root);
    mkdirSync(home);
    process.env.DOVETAIL_HOME = home;
    chmodSync(home, 0o755);
    assert.throws(() => stateDir(root, false), /0700/);
    chmodSync(home, 0o700);
    assert.equal(stateDir(root, false), home);
  },
);
