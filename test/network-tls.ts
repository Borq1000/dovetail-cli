// Standalone probe. Pass a trusted local OpenSSL binary as argv[2].
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { httpGet } from "../src/security/http.js";
import { routeToFixture } from "./network-transport.js";

const tmp = mkdtempSync(join(tmpdir(), "dt-tls-"));
try {
  execFileSync(
    process.argv[2] || "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=docs.example.test",
      "-addext",
      "subjectAltName=DNS:docs.example.test",
      "-keyout",
      "key.pem",
      "-out",
      "cert.pem",
    ],
    { cwd: tmp, windowsHide: true, stdio: "pipe", timeout: 30000 },
  );
  const cert = readFileSync(join(tmp, "cert.pem"));
  const calls: unknown[] = [];
  const server = createServer(
    { key: readFileSync(join(tmp, "key.pem")), cert },
    (req, res) => {
      calls.push([req.method, req.headers.host, req.url]);
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const routing = routeToFixture(address.port, cert);
  try {
    let valid = true;
    const run = () =>
      httpGet(
        "https://docs.example.test/search?q=demo",
        AbortSignal.timeout(5000),
        () => {
          if (!valid) throw Error("revoked");
        },
      );
    assert.equal(await run(), "Untrusted HTTP data\nok");
    routing.beforeConnect = () => {
      valid = false;
    };
    await assert.rejects(run(), /revoked/);
    assert.deepEqual(calls, [["GET", "docs.example.test", "/search?q=demo"]]);
    console.log(
      "F059 TLS loopback verified one approved GET and blocked the revoked repeat",
    );
  } finally {
    routing.restore();
    server.closeAllConnections();
    server.close();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
}
