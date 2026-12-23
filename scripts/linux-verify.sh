#!/bin/bash
# Called only by linux-verify.mjs inside the disposable Linux container.
set -euo pipefail
test "$(id -u)" = 1000
test "$(ls /sys/class/net)" = lo
umask 077
mkdir /tmp/src "$HOME"
tar xf code.tar -C /tmp/src
rm code.tar
cd /tmp/src
node --version
npm --version
# Build the registry metadata from the actual package.json in every locked
# tarball. The server will never proxy a miss. npm checks the archive digests.
cat >/tmp/registry.cjs <<'REGISTRY'
const { createServer } = require("node:http");
const { execFileSync } = require("node:child_process");
const { writeFileSync, readFileSync, existsSync, createReadStream } = require("node:fs");
const assert = require("node:assert/strict");
const lock = JSON.parse(readFileSync("package-lock.json"));
const archives = new Map(), metadata = new Map();
const server = createServer((req, res) => {
  const name = decodeURIComponent(req.url.slice(1));
  if (archives.has(name)) return createReadStream(archives.get(name)).pipe(res);
  if (!metadata.has(name)) return res.writeHead(404).end();
  res.writeHead(200, {"Content-Type":"application/json"});
  res.end(JSON.stringify(metadata.get(name)));
});
server.listen(0, "127.0.0.1", () => {
  const root = "http://127.0.0.1:" + server.address().port + "/";
  for (const spec of Object.values(lock.packages)) {
    if (!spec.resolved) continue;
    const uri = decodeURIComponent(new URL(spec.resolved).pathname.slice(1));
    if (archives.has(uri)) continue;
    const file = "/tmp/artifacts/" + Buffer.from(spec.integrity.slice(7), "base64").toString("hex") + ".tgz";
    if (!existsSync(file) && spec.optional) continue;
    const pkg = JSON.parse(execFileSync("tar", ["-xOf", file, "--wildcards", "--no-wildcards-match-slash", "*/package.json"]));
    assert.equal(pkg.version,spec.version);
    pkg.dist = {tarball:root+uri,integrity:spec.integrity};
    archives.set(uri,file);
    const doc = metadata.get(pkg.name) || {name:pkg.name, versions:{}, "dist-tags":{}};
    doc.versions[pkg.version] = pkg;
    doc["dist-tags"].latest = pkg.version;
    metadata.set(pkg.name,doc);
  }
  writeFileSync(process.env.HOME+"/.npmrc", "registry="+root+"\nfetch-retries=0\naudit=false\nfund=false\nupdate-notifier=false\n");
  writeFileSync("/tmp/ready", "ok");
});
REGISTRY
node /tmp/registry.cjs &
mirror=$!
trap 'kill "$mirror" 2>/dev/null || true' EXIT
for i in {1..300}; do
  test ! -f /tmp/ready || break
  kill -0 "$mirror"
  sleep .1
done
test -f /tmp/ready
npm ci --ignore-scripts
npm run build
node test/offline-cli.mjs
if [[ "${OFFLINE_CLI_ONLY:-}" == 1 ]]; then exit 0; fi
npm run check:licenses
node scripts/package-test.mjs
# Keep the package-consumer workdir outside the source material. No import may
# resolve accidentally through the original checkout or its dependencies.
mkdir /tmp/consumer
npm pack --silent --ignore-scripts --pack-destination /tmp/consumer
(
  cd /tmp/consumer
  npm install --ignore-scripts ./*.tgz
  test -x node_modules/.bin/dovetail
  test -s node_modules/dovetail-code/dist/src/sdk.d.ts
  cat >consumer.mts <<'TS'
import { DovetailClient, type ExecResult, type TeamPlan } from "dovetail-code/sdk";
declare const app: DovetailClient;
declare const plan: TeamPlan;
const task: Promise<ExecResult> = app.exec({project:"demo", task:"Inspect"});
const report = await app.runTeam(plan);
TS
  node_modules/.bin/tsc --noEmit --strict --module NodeNext --target ES2023 consumer.mts
  echo "TypeScript SDK consumer passed"
  mkdir state project
  export DOVETAIL_HOME="$PWD/state"
  node_modules/.bin/dovetail trust --root "$PWD/project"
  node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { DovetailClient } from "dovetail-code/sdk";
const client = new DovetailClient({home:process.env.DOVETAIL_HOME,projects:{demo:process.cwd()+"/project"}});
const result = await client.exec({project:"demo", task:"Inspect the demonstration project"});
assert.equal(result.code,0, JSON.stringify(result));
assert.equal(result.status,"completed");
assert.equal(typeof client.runTeam,"function");
console.log("Installed SDK", result.status);
JS
)
# Exercise the common user's umask rather than letting a globally restrictive
# mask conceal creation of overly broad state files.
umask 022
status=0
node --test --test-concurrency=1 dist/test/*.test.js || status=1
node --test --test-concurrency=1 dist/test/*.e2e.js || status=1
exit "$status"
