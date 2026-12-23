import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "../src/config.js";
import { OAuthSession } from "../src/mcp/oauth.js";
import { createPrivateStateDir, inspectStateAcl } from "../src/security/acl.js";

const issuer = "https://issuer.invalid";
const resource = issuer + "/mcp";
const options = { issuer, clientId: "test-client", scopes: ["read"] };
const scope = JSON.stringify(["lab", "synthetic-project", "reader"]);
const guard = () => {};
const signal = () => AbortSignal.timeout(20000);
const windows = process.platform === "win32";

function fixture(t: TestContext, onToken = () => {}) {
  const base = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-credentials-")),
  );
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const parent = join(base, "private");
  createPrivateStateDir(parent);
  // Upgraded homes with safe inherited permissions are also usable.
  const home = join(parent, "данные '$env' [50]");
  mkdirSync(home, { mode: 0o700 });
  const session = new OAuthSession(home, scope, resource, options);
  const callback = globalThis.fetch;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | Request | string) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, issuer);
    requests.push(url.pathname);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return Response.json({ resource, authorization_servers: [issuer] });
    if (url.pathname.startsWith("/.well-known/oauth-authorization-server"))
      return Response.json({
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        code_challenge_methods_supported: ["S256"],
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    assert.equal(url.pathname, "/token");
    onToken();
    return Response.json({
      token_type: "Bearer",
      access_token: "F116_PRIVATE_ACCESS",
      refresh_token: "F116_PRIVATE_REFRESH",
      expires_in: 3600,
    });
  });
  const login = (onConsent = () => {}) =>
    session.login(signal(), guard, async (url) => {
      const redirect = new URL(url.searchParams.get("redirect_uri")!);
      assert.equal(redirect.hostname, "127.0.0.1");
      redirect.searchParams.set("state", url.searchParams.get("state")!);
      redirect.searchParams.set("code", "F116_PRIVATE_CODE");
      onConsent();
      assert.equal((await callback(redirect)).status, 200);
    });
  return { home, session, login, requests };
}

// Add a read ACE for a synthetic SID only to this test's disposable NTFS object.
function grantSyntheticRead(path: string) {
  const system = join(process.env.SystemRoot!, "System32");
  execFileSync(
    join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      [
        '$ErrorActionPreference = "Stop"',
        "$item = Get-Item -LiteralPath $env:FIXTURE",
        "$acl = $item.GetAccessControl()",
        '$sid = [Security.Principal.SecurityIdentifier]::new("S-1-5-21-170001-170002-170003-1111")',
        '$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,"Read","Allow"))',
        "$item.SetAccessControl($acl)",
      ].join("\n"),
    ],
    {
      cwd: system,
      windowsHide: true,
      timeout: 10000,
      env: { SystemRoot: process.env.SystemRoot, FIXTURE: path },
    },
  );
}

test("F116 fresh process can reopen only the bound Windows grant, POSIX keeps it in memory", async (t) => {
  const { home, session, login } = fixture(t);
  const id = await login();
  assert.equal(session.grantId, id);
  assert.equal(
    await session.authorization(signal(), guard, []),
    "Bearer F116_PRIVATE_ACCESS",
  );
  const module = new URL("../src/mcp/oauth.js", import.meta.url).href;
  const reopened = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { OAuthSession } from ${JSON.stringify(module)};
    const [home, scope, resource, options] = JSON.parse(process.argv[1]);
    const read = (scope, resource, options) => new OAuthSession(home, scope, resource, options).grantId;
    process.stdout.write(JSON.stringify([
      read(scope, resource, options),
      read(scope + "2", resource, options),
      read(scope, resource + "/other", options),
      read(scope, resource, {...options, clientId: "other"}),
      read(scope, resource, {...options, scopes: ["write"]}),
    ]));
  `,
      JSON.stringify([home, scope, resource, options]),
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    },
  );
  assert.deepEqual(JSON.parse(reopened), [
    windows ? id : null,
    null,
    null,
    null,
    null,
  ]);
  const files = readdirSync(home);
  if (!windows) {
    assert.deepEqual(files, []);
    assert.equal(statSync(home).mode & 0o077, 0);
    return;
  }
  assert.equal(files.length, 1);
  const file = join(home, files[0]);
  const sealed = readFileSync(file, "utf8");
  assert.doesNotMatch(sealed, /F116_PRIVATE/);
  const other = resource + "/other";
  const binding = hash(JSON.stringify([scope, other, options]));
  writeFileSync(join(home, "oauth-" + binding + ".json"), sealed);
  assert.throws(
    () => new OAuthSession(home, scope, other, options).grantId,
    /OAuth grant/,
  );
  // Prime the cache with the current directory version before changing only
  // the grant file's ACL. Its contents and file ID stay unchanged.
  assert.equal(session.grantId, id);
  grantSyntheticRead(file);
  assert.throws(() => session.grantId, /OAuth grant/);
  await assert.rejects(
    new OAuthSession(home, scope, resource, options).authorization(
      signal(),
      guard,
      [],
    ),
    /OAuth grant/,
  );
});

test(
  "F116 additional Windows directory ACE blocks login before discovery and after consent",
  { skip: !windows },
  async (t) => {
    const { home, requests, login } = fixture(t);
    await assert.rejects(
      login(() => grantSyntheticRead(home)),
      /OAuth grant/,
    );
    assert.ok(requests.length > 0);
    assert.ok(!requests.includes("/token"));
    requests.length = 0;
    await assert.rejects(login(), /OAuth grant/);
    assert.deepEqual(requests, []);
    assert.deepEqual(readdirSync(home), []);
    assert.equal((await inspectStateAcl(home)).status, "warning");
  },
);

test(
  "F116 Windows refuses to persist a grant when permissions change during token exchange",
  { skip: !windows },
  async (t) => {
    const { home, login, requests } = fixture(t, () =>
      grantSyntheticRead(home),
    );
    await assert.rejects(login(), /OAuth grant/);
    assert.ok(requests.includes("/token"));
    assert.deepEqual(readdirSync(home), []);
  },
);

test(
  "F116 unrelated state writes during refresh keep the approved grant",
  { skip: !windows },
  async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let issued = 0;
    const { home, session, login } = fixture(t, () => {
      if (++issued === 2) writeFileSync(join(home, "unrelated"), "updated");
    });
    const id = await login();
    t.mock.timers.tick(3600001);
    await session.authorization(signal(), guard, []);
    assert.equal(issued, 2);
    assert.equal(session.grantId, id);
  },
);

test(
  "F116 invalid Windows grant never echoes file data on logout",
  { skip: !windows },
  async (t) => {
    const { home, session, login } = fixture(t);
    await login();
    const file = join(home, readdirSync(home)[0]);
    writeFileSync(file, "F116_PRIVATE_MALFORMED");
    await assert.rejects(
      session.logout(signal(), guard),
      (error) =>
        /OAuth grant/.test(String(error)) &&
        !/F116_PRIVATE/.test(String(error)),
    );
  },
);
