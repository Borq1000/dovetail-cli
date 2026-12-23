import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Broker } from "../src/broker.js";
import { Mcp } from "../src/mcp/index.js";
import { OAuthSession } from "../src/mcp/oauth.js";
import { createPrivateStateDir } from "../src/security/acl.js";

for (const protocol of ["2026-07-28", undefined]) {
  test(`N09 ${protocol ?? "SDK"} resource-only MCP, schema drift, rejected refresh, reauthorization and ambiguous effect`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-n09-")));
    const home = join(base, "state"),
      root = join(base, "repo");
    createPrivateStateDir(home);
    mkdirSync(root);
    const config = new Config(home, root);
    config.trust(true);
    let db = new Store(root, home);
    const session = db.create("qa", "build").id;
    const events: string[] = [],
      grants: string[] = [],
      legacy: string[] = [];
    let issuer = "",
      resource = "",
      access = "",
      generation = 1,
      expireOnList = false,
      supersedeOnRefresh = false,
      requested = true,
      commits = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, issuer);
      const json = (value: unknown, status = 200) =>
        res
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(value));
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
        return json({ resource, authorization_servers: [issuer] });
      if (url.pathname.startsWith("/.well-known/oauth-authorization-server"))
        return json({
          issuer,
          authorization_endpoint: issuer + "/authorize",
          token_endpoint: issuer + "/token",
          code_challenge_methods_supported: ["S256"],
          response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (req.method !== "POST") return res.writeHead(405).end();
      let body = "";
      for await (const chunk of req) body += chunk;
      if (url.pathname === "/token") {
        const form = new URLSearchParams(body);
        assert.equal(form.get("resource"), resource);
        const grant = form.get("grant_type")!;
        grants.push(grant);
        if (grant === "refresh_token") {
          assert.equal(form.get("refresh_token"), "N09_PRIVATE_REFRESH");
          if (!supersedeOnRefresh)
            return json(
              {
                error: "invalid_grant",
                error_description: "N09_PRIVATE_DETAIL",
              },
              400,
            );
          // A new instruction arrives while the valid token is in flight.
          requested = false;
        } else assert.equal(form.get("code"), "N09_PRIVATE_CODE");
        access = "N09_PRIVATE_ACCESS_" + grants.length;
        return json({
          access_token: access,
          refresh_token: "N09_PRIVATE_REFRESH",
          token_type: "Bearer",
          expires_in: 60,
          scope: "write",
        });
      }
      const { id, method, params } = JSON.parse(body);
      const result = (value: unknown) =>
        json({ jsonrpc: "2.0", id, result: value });
      if (url.pathname === "/library") {
        assert.equal(req.headers.authorization, undefined);
        legacy.push(method);
        if (id === undefined) return res.writeHead(202).end();
        if (method === "initialize")
          return result({
            protocolVersion: params.protocolVersion,
            serverInfo: { name: "library", version: "1" },
            capabilities: { resources: {} },
          });
        if (method === "resources/list")
          return result({
            resources: [{ uri: "local://guide", name: "guide" }],
          });
        if (method === "resources/read")
          return result({
            contents: [{ uri: params.uri, text: "fixture guide" }],
          });
        return res.writeHead(404).end();
      }
      assert.equal(url.href, resource);
      assert.ok(access && req.headers.authorization === "Bearer " + access);
      if (protocol) {
        assert.equal(req.headers["mcp-protocol-version"], protocol);
        assert.equal(req.headers["mcp-method"], method);
      } else {
        if (id === undefined) return res.writeHead(202).end();
        if (method === "initialize")
          return result({
            protocolVersion: params.protocolVersion,
            serverInfo: { name: "lab", version: "1" },
            capabilities: { resources: {}, tools: {} },
          });
      }
      if (method === "tools/list") {
        // The token can expire between rediscovery and the effectful RPC.
        if (expireOnList) {
          expireOnList = false;
          t.mock.timers.tick(60001);
        }
        return result({
          tools: [
            {
              name: "commit",
              inputSchema: {
                type: "object",
                properties: { units: { type: "integer", minimum: generation } },
                required: ["units"],
              },
            },
          ],
        });
      }
      if (method === "resources/read")
        return result({
          contents: [{ uri: params.uri, text: "current " + access }],
        });
      assert.equal(method, "tools/call");
      assert.equal(params.name, "commit");
      assert.equal(params.arguments.units, 2);
      commits++;
      // Neither a lost reply nor a peer pretending to report a local
      // credential failure can prove the tool did not run.
      if (protocol) return res.destroy();
      return json(
        { error: "OAuth refresh failed. Use /mcp auth lab N09_PRIVATE_REMOTE" },
        401,
      );
    });
    await new Promise<void>((ok, fail) =>
      server.once("error", fail).listen(0, "127.0.0.1", ok),
    );
    issuer = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    resource = issuer + "/action";
    const approve = async (text: string) => {
      events.push(text);
      return true;
    };
    const mcp = new Mcp(home, approve, {
      project: root,
      authorize: async (url) => {
        const callback = new URL(url.searchParams.get("redirect_uri")!);
        callback.searchParams.set("code", "N09_PRIVATE_CODE");
        callback.searchParams.set("state", url.searchParams.get("state")!);
        callback.searchParams.set("iss", issuer);
        assert.equal((await fetch(callback)).status, 200);
      },
    });
    t.after(async () => {
      await mcp.close();
      server.closeAllConnections();
      server.close();
      db.close();
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    });
    const signal = () => AbortSignal.timeout(30000);
    const cmd = async (text: string) => {
      const value = await mcp.command(text, signal());
      events.push(value);
      return value;
    };
    const broker = () => {
      const b = new Broker(config, db, session, approve, "workspace");
      b.extension = mcp;
      return b;
    };
    const call = {
      name: "mcp_lab__commit",
      id: "test",
      arguments: { units: 2 },
    };
    const invoke = () => broker().execute(call, "build", signal());
    const rejects = async (action: Promise<unknown>, reason: RegExp) => {
      await assert.rejects(action, (error: unknown) => {
        events.push(String(error));
        assert.match(String(error), reason);
        return true;
      });
    };
    await cmd("add library " + JSON.stringify({ url: issuer + "/library" }));
    assert.match(await cmd("connect library"), /No MCP tools/);
    assert.match(await cmd("resources library"), /local:\/\/guide/);
    assert.match(await cmd("read library local://guide"), /fixture guide/);
    assert.deepEqual(legacy, [
      "initialize",
      "notifications/initialized",
      "resources/list",
      "resources/read",
    ]);
    await cmd(
      "add lab " +
        JSON.stringify({
          url: resource,
          protocol,
          oauth: { issuer, clientId: "qa", scopes: ["write"] },
        }),
    );
    assert.equal(await cmd("auth lab"), call.name);
    const old = broker()
      .registry("build", false)
      .find((r) => r.tool.name === call.name)!;
    // Both versions accept these arguments. The approved schema itself must match.
    generation++;
    await rejects(invoke(), /changed.*reconnect/i);
    assert.equal(commits, 0);
    assert.deepEqual(mcp.tools, []);
    assert.deepEqual(db.unknown(session), []);
    // Both transports must reconnect after the peer retires idle sockets.
    server.closeIdleConnections();
    assert.equal(await cmd("reconnect lab"), call.name);
    await rejects(
      old.handle(call, signal(), () => {}),
      /registration changed/,
    );
    const pending = broker();
    pending.approve = async () => {
      await cmd("reconnect lab");
      return true;
    };
    await rejects(
      pending.execute(call, "build", signal()),
      /registration changed/,
    );
    assert.equal(commits, 0);
    expireOnList = true;
    await rejects(invoke(), /refresh failed.*\/mcp auth lab/i);
    assert.equal(expireOnList, false);
    assert.equal(commits, 0);
    assert.deepEqual(db.unknown(session), []);
    assert.deepEqual(grants, ["authorization_code", "refresh_token"]);
    assert.match(await cmd("doctor lab"), /No OAuth grant.*\/mcp auth lab/);
    await rejects(cmd("connect lab"), /auth/);
    assert.equal(await cmd("auth lab"), call.name);
    expireOnList = supersedeOnRefresh = true;
    await rejects(
      broker().execute(
        call,
        "build",
        signal(),
        undefined,
        false,
        () => requested,
      ),
      /refresh failed|before tools\/call/i,
    );
    assert.equal(requested, false);
    assert.equal(commits, 0);
    assert.deepEqual(db.unknown(session), []);
    requested = true;
    supersedeOnRefresh = false;
    assert.equal(await cmd("auth lab"), call.name);
    // Supersede just after authorization resolves, at the SDK/modern HTTP
    // handoff. The final transport guard must still prevent the request.
    const authorize = OAuthSession.prototype.authorization;
    let tokens = 0;
    const mock = t.mock.method(
      OAuthSession.prototype,
      "authorization",
      async function (
        this: OAuthSession,
        ...args: Parameters<typeof authorize>
      ) {
        const token = await authorize.apply(this, args);
        if (++tokens === 2) requested = false; // first token was for discovery
        return token;
      },
    );
    await rejects(
      broker().execute(
        call,
        "build",
        signal(),
        undefined,
        false,
        () => requested,
      ),
      /before tools\/call/i,
    );
    mock.mock.restore();
    assert.equal(tokens, 2);
    assert.equal(commits, 0);
    assert.deepEqual(db.unknown(session), []);
    requested = true;
    await cmd("reconnect lab");
    assert.match(await cmd("read lab local://status"), /current \[secret\]/);
    await rejects(invoke(), /Reconcile/);
    assert.equal(commits, 1);
    const unknown = db.unknown(session);
    assert.equal(unknown.length, 1);
    assert.equal(unknown[0].args.name, call.name);
    db.close();
    db = new Store(root, home);
    db.resume(session);
    assert.deepEqual(db.unknown(session), unknown);
    await cmd("auth lab");
    await rejects(invoke(), /effect is unknown/);
    assert.equal(commits, 1);
    assert.deepEqual(grants, [
      "authorization_code",
      "refresh_token",
      "authorization_code",
      "refresh_token",
      "authorization_code",
      "authorization_code",
    ]);
    assert.doesNotMatch(
      JSON.stringify([events, db.events(session)]),
      /N09_PRIVATE/,
    );
    for (const entry of readdirSync(home, {
      recursive: true,
      withFileTypes: true,
    }))
      if (entry.isFile())
        assert.doesNotMatch(
          readFileSync(join(entry.parentPath, entry.name), "utf8"),
          /N09_PRIVATE/,
        );
  });
}
