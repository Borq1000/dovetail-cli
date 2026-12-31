# Isolated test verifier

A trusted operator prepares and approves one snapshot on the verifier. The client can request `node --test --test-reporter=tap` and cancel its request. It cannot upload files, start a shell, supply arguments, or access logs.

The prototype uses mutually authenticated TLS 1.3, pins both certificates, and listens on `127.0.0.1` only. Testing covers separate processes on the same host. The CLI does not start the service or expose it to models.

## Trust boundaries

- Use a dedicated verifier `DOVETAIL_HOME` outside the project and a separate private client directory. On Unix use mode 0700 for directories and 0600 for private keys. On Windows check both ACLs yourself.
- Each party needs its own `key.pem`, `cert.pem`, and the verified public certificate of the other party as `peer.pem`. Use the correct serverAuth and clientAuth purposes and include the IP address 127.0.0.1 in the server SAN. Never transfer private keys to a peer, project, or model.
- The snapshot binds approved paths, contents, modes, image, command, trust generation, and peer identities. It is checked before execution and again before releasing the result. Changes reverted between checks can go undetected.
- Before connecting, the SDK requires an explicit human decision. The callback receives an immutable operation description and must return exactly `true`. Requests carry a protocol version, fixed operation, UUID, and fingerprint. Results add status and test count.
- One active check is allowed, with up to 20 accepted checks per server run. HTTPS allows eight connections and 1 KiB messages. Checks run for 1 to 60 seconds in disposable, offline Docker copies with one CPU, 512 MiB of memory, 64 processes, and 32 KiB of output. There is no host fallback.
- Certificate changes and trust revocation are checked during setup, before dispatch, and during execution. Ctrl+C requests cancellation. A disconnected client cannot confirm that processing stopped. Review `check-UUID.json` and its `.result` file before taking further action. Reusing an ID is blocked across restarts. Receipts persist until manually removed.
- A passing result requires exit code zero and a consistent TAP summary with a passing test and no skips. Other statuses include failed, inconclusive, stale, timeout, cancelled, and unknown. Tests can fabricate TAP output. Review evidence separately.

## Run

After provisioning, use a trusted Linux image with Node.js and `/usr/bin/timeout`. From the repository root in PowerShell, inspect the snapshot.

```powershell
npm.cmd run build
if ($LASTEXITCODE) { throw 'build' }
$env:DOVETAIL_HOME = 'D:\Private\Verifier'
$env:DOVETAIL_SANDBOX_IMAGE = 'node:24-bookworm'
$project = 'D:\Approved\Fixture'
node dist/src/cli.js trust --root $project
if ($LASTEXITCODE) { throw 'trust' }
node integrations/remote/server.mjs inspect $project
```

Check the certificate fingerprints and replace the placeholder with the approved snapshot digest. In the same shell, run

```powershell
$revision = 'REVIEWED_SHA256'
node integrations/remote/server.mjs serve $project $revision 30000
```

In another shell, enter the actual port and approved digest. Confirm the peer fingerprint before dispatch.

```powershell
node integrations/remote/check.mjs 'D:\Private\Client' 12345 'REVIEWED_SHA256'
```

## Test locally

The integration test uses Docker and OpenSSL. It generates short-lived test certificates and removes them after the run. Without a configured image, integration checks are skipped.

```powershell
$env:DOVETAIL_TEST_OPENSSL = 'C:\Program Files\Git\usr\bin\openssl.exe'
$env:DOVETAIL_WORKER_TEST_IMAGE = 'node:24-bookworm'
node --test integrations/remote/remote.test.mjs
```
