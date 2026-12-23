import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";

// Isolated test processes only. Intercept *both* transports before a socket
// is created. Without a local CA, emulate TLS readiness over plain loopback.
export function routeToFixture(port: number, ca?: Buffer) {
  const request = http.request;
  const secure = https.request;
  const lookup = dns.lookup;
  const state = {
    lookups: [] as string[],
    targets: [] as string[],
    address: "93.184.216.34",
    afterLookup: () => {},
    beforeConnect: () => {},
    restore() {
      dns.lookup = lookup;
      http.request = request;
      https.request = secure;
      syncBuiltinESMExports();
    },
  };
  dns.lookup = (async (hostname: string) => {
    state.lookups.push(hostname);
    assert.equal(hostname, "docs.example.test");
    state.afterLookup();
    return { address: state.address, family: 4 };
  }) as typeof dns.lookup;
  function local(protocol: string) {
    return (
      url: URL,
      options: http.RequestOptions,
      respond: (response: http.IncomingMessage) => void,
    ) => {
      state.targets.push(url.href);
      assert.equal(url.protocol, protocol);
      assert.equal(url.hostname, "docs.example.test");
      assert.equal(options.agent, false);
      assert.ok(options.lookup);
      let pinned;
      options.lookup(url.hostname, {}, (err, ip) => {
        assert.ifError(err);
        pinned = ip;
      });
      assert.equal(pinned, state.address);
      const tls = protocol === "https:" && ca !== undefined;
      const req = (tls ? secure : request)(
        {
          ...options,
          ...(tls ? { ca, servername: url.hostname } : {}),
          hostname: "127.0.0.1",
          port,
          path: url.pathname + url.search,
          headers: { ...options.headers, host: url.host },
        },
        respond,
      );
      req.once("socket", (socket) => {
        state.beforeConnect();
        if (protocol === "https:" && !tls)
          socket.once("connect", () => socket.emit("secureConnect"));
      });
      return req;
    };
  }
  http.request = local("http:") as typeof http.request;
  https.request = local("https:") as typeof https.request;
  syncBuiltinESMExports();
  return state;
}
