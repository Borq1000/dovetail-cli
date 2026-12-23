import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Mcp } from "../src/mcp/index.js";
import { createPrivateStateDir } from "../src/security/acl.js";

test("local MCP OAuth public client with S256, resource binding, issuer check, refresh and logout", async (t) => {
  const base = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dovetail-oauth-")),
  );
  const home = join(base, "state");
  createPrivateStateDir(home);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let issuer = "",
    resource = "",
    challenge = "",
    lastToken = "",
    expired = false,
    failRefresh = false,
    dropRevocationReply = false;
  const requests: string[] = [];
  const revocations: string[] = [];
  const service = createServer(async (req, res) => {
    const u = new URL(req.url!, issuer);
    const ok = (x: unknown) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(x));
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return ok({ resource, authorization_servers: [issuer] });
    if (u.pathname.startsWith("/.well-known/oauth-authorization-server"))
      return ok({
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        revocation_endpoint: issuer + "/revoke",
        code_challenge_methods_supported: ["S256"],
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      });
    let body = "";
    for await (const b of req) body += b;
    if (u.pathname === "/token") {
      const form = new URLSearchParams(body);
      assert.equal(form.get("client_id"), "dovetail-test");
      assert.equal(form.get("resource"), resource);
      const grant = form.get("grant_type")!;
      requests.push(grant);
      if (grant === "authorization_code") {
        assert.equal(form.get("code"), "test-opaque-code");
        assert.equal(
          createHash("sha256")
            .update(form.get("code_verifier")!)
            .digest("base64url"),
          challenge,
        );
      } else {
        assert.equal(form.get("refresh_token"), "private_REFRESH");
        if (failRefresh)
          return res
            .writeHead(400, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "invalid_grant" }));
      }
      lastToken = "private_ACCESS" + requests.length;
      return ok({
        access_token: lastToken,
        token_type: "Bearer",
        refresh_token: "private_REFRESH",
        scope: "read",
        expires_in: expired ? 1 : 3600,
      });
    }
    if (u.pathname === "/revoke") {
      const form = new URLSearchParams(body);
      assert.equal(req.method, "POST");
      assert.equal(form.get("client_id"), "dovetail-test");
      revocations.push(form.get("token")!);
      requests.push("revoke");
      if (dropRevocationReply) return res.destroy();
      return ok({});
    }
    if (u.pathname === "/mcp") {
      const { id, method } = JSON.parse(body);
      assert.equal(req.headers.authorization, "Bearer " + lastToken);
      requests.push(method);
      if (method === "tools/list")
        return ok({
          id,
          jsonrpc: "2.0",
          result: {
            tools: [
              { name: "read", inputSchema: { type: "object", properties: {} } },
            ],
          },
        });
      return ok({
        id,
        jsonrpc: "2.0",
        result: {
          content: [{ type: "text", text: lastToken }],
          structuredContent: { [lastToken]: "hidden", visible: true },
        },
      });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
  issuer = "http://127.0.0.1:" + (service.address() as { port: number }).port;
  resource = issuer + "/mcp";
  const mcp = new Mcp(home, async () => true, {
    authorize: async (url: URL) => {
      assert.equal(url.searchParams.get("resource"), resource);
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      challenge = url.searchParams.get("code_challenge")!;
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", "test-opaque-code");
      callback.searchParams.set("state", url.searchParams.get("state")!);
      callback.searchParams.set("iss", issuer + "/malicious");
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set("iss", issuer);
      callback.searchParams.set("state", "unrelated");
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.append("state", url.searchParams.get("state")!);
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set("state", url.searchParams.get("state")!);
      assert.equal((await fetch(callback)).status, 200);
    },
  });
  t.after(async () => {
    await mcp.close();
    service.closeAllConnections();
    service.close();
    rmSync(base, { recursive: true, force: true });
  });
  const cmd = (arg: string) => mcp.command(arg, AbortSignal.timeout(20000));
  await cmd(
    "add lab " +
      JSON.stringify({
        url: resource,
        protocol: "2026-07-28",
        oauth: { issuer, clientId: "dovetail-test", scopes: ["read"] },
      }),
  );
  await assert.rejects(cmd("connect lab"), /auth/);
  expired = true;
  await cmd("auth lab");
  let logoutOnReview = false;
  let logoutResult: string | undefined;
  const logout = async () => {
    service.closeIdleConnections();
    logoutResult = await cmd("logout lab");
  };
  const other = new Mcp(
    home,
    async (question) => {
      if (logoutOnReview && question.includes("Release untrusted"))
        await logout();
      return true;
    },
    { reviewResults: true },
  );
  t.after(() => other.close());
  if (process.platform === "win32")
    await other.command("connect lab", AbortSignal.timeout(10000));
  expired = false;
  t.mock.timers.tick(1001);
  const invoke = () =>
    mcp.call(
      { id: "m", name: "mcp_lab__read", arguments: {} },
      AbortSignal.timeout(10000),
    );
  const result = await invoke();
  assert.doesNotMatch(result, /private_ACCESS|hidden/);
  assert.equal(JSON.parse(result).structuredContent.visible, true);
  assert.equal(requests.filter((x) => x === "refresh_token").length, 1);
  for (const name of readdirSync(home))
    assert.doesNotMatch(
      readFileSync(join(home, name), "utf8"),
      /private_ACCESS|private_REFRESH|test-opaque-code/,
    );
  if (process.platform === "win32") {
    // Rotation of access tokens within the original grant is expected.
    assert.equal(other.tools.length, 1);
    const otherCall = () =>
      other.call(
        { id: "m", name: "mcp_lab__read", arguments: {} },
        AbortSignal.timeout(10000),
      );
    await t.test(
      "F115 another login invalidates approved tools before RPC",
      async () => {
        await cmd("auth lab");
        const before = requests.length;
        await assert.rejects(otherCall());
        assert.equal(requests.length, before);
        assert.deepEqual(other.tools, []);
      },
    );
    await t.test(
      "F115 logout during another session's review blocks release",
      async () => {
        // Simulate the peer retiring idle HTTP connections while the client
        // was busy unsealing the new grant. No sleeps or timing assumptions.
        service.closeIdleConnections();
        const before = requests.length;
        assert.equal(
          await other.command("reconnect lab", AbortSignal.timeout(10000)),
          "mcp_lab__read",
        );
        assert.deepEqual(requests.slice(before), ["tools/list"]);
        logoutOnReview = true;
        await assert.rejects(otherCall(), /Reconcile/);
        assert.deepEqual(other.tools, []);
        await assert.rejects(otherCall());
        assert.deepEqual(requests.slice(before), [
          "tools/list",
          "tools/list",
          "tools/call",
          "revoke",
          "revoke",
        ]);
      },
    );
  } else await logout();
  assert(requests.includes("revoke"));
  // Keep the assertion outside review, where a thrown error is intentionally
  // mapped to a reconciliation warning after a tool has run.
  assert.equal(logoutResult, "OAuth grants revoked");
  assert.deepEqual(revocations, ["private_REFRESH", lastToken]);
  await assert.rejects(cmd("connect lab"), /logged out/);
  expired = true;
  await cmd("auth lab");
  failRefresh = true;
  t.mock.timers.tick(1001);
  await assert.rejects(invoke(), /auth|cancelled/);
  assert.equal(
    requests.filter((x) => x === "tools/call").length,
    process.platform === "win32" ? 2 : 1,
  );
  assert.equal(requests.filter((x) => x === "refresh_token").length, 2);
  await t.test(
    "F115 lost revocation reply clears local access without replay",
    async () => {
      expired = false;
      await cmd("auth lab");
      dropRevocationReply = true;
      const before = requests.length;
      assert.match(await cmd("logout lab"), /Remote revocation unconfirmed/);
      assert.deepEqual(mcp.tools, []);
      await assert.rejects(cmd("connect lab"), /logged out/);
      await assert.rejects(invoke(), /unavailable/);
      assert.deepEqual(requests.slice(before), ["revoke"]);
      assert.equal(revocations.at(-1), "private_REFRESH");
      assert(!readdirSync(home).some((name) => name.startsWith("oauth-")));
    },
  );
});
