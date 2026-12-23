# SQLite cold start and migration review

Reviewed `8408fd7` on `340b645` in a detached worktree on Windows. The existing
six-worker test passed on Node 22.16.0 and 24.24.0. It opens eight fresh homes
through the storage API, verifies WAL mode, and checks all writes after reopen.

Five of six new tests in `test/store-migration.test.ts` failed against the
original `340b645` schema implementation. The tests schedule a second SQLite
connection just before `BEGIN IMMEDIATE` to reproduce a particular interleaving.

| Case | Observed before the fix | Required result |
| --- | --- | --- |
| Last legacy note committed before lock acquisition | Note migrated but absent from backup | Both copies contain the note |
| Second opener finishes upgrade first | Two backups | One backup, one imported fact |
| Other writer installs schema 999 | Stale client opens successfully | Refuse incompatible schema |
| Another hard link to history appears during the wait | Migration proceeds | Reject the path before backup or DDL |
| Backup cannot rebuild a connection-local function index | Empty file published as a backup | Leave v3 intact, publish only a completed backup |
| Child exits after writing v4 inside an uncommitted transaction | Already passed | Reopen v3, recover the original note, migrate exactly once |

The writer now acquires the lock before selecting the backup version. A separate
read-only connection runs `VACUUM INTO` while that lock excludes competing
writes. A successful rename publishes the completed backup. Startup retries
remain confined to the WAL switch.

## Verification

After `npm run build`, run the following with Node 24.24.0. All 53 tests passed.

```sh
node --test --test-concurrency=1 dist/test/store-migration.test.js dist/test/store-start.test.js dist/test/sdk.test.js dist/test/store.test.js dist/test/project-identity.test.js dist/test/continuity.test.js dist/test/activity.test.js
```

The first two files also passed all seven tests on Node 22.16.0. A separate
manual probe ran three concurrent SDK projects against a disposable v7 home
and a keyless loopback HTTP adapter. Each project sent one request. The
reopened database had three distinct sessions with three settled ledger rows,
one v7 backup, and a successful integrity check.

These runs cover local Windows storage and abrupt process exit. They do not
establish power-loss durability or behavior on remote filesystems. A hard exit
during backup can leave a `.partial` file. An exit after publication and before
commit can leave another valid pre-upgrade snapshot when the upgrade retries.
Competing writers can still time out during a long backup.
