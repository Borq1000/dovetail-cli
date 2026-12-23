import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/index.js";
import { meteredProbe } from "../src/runner.js";
import { presets, type Profile } from "../src/providers/index.js";

test("F272 /budget one dollar across two concurrent linked sessions, provider overage and restart", async (t) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "dt-cap-")));
  const home = join(folder, "state"),
    cwd = join(folder, "workspace");
  t.after(() =>
    rmSync(folder, { recursive: true, force: true, maxRetries: 4 }),
  );
  mkdirSync(cwd);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (input: string, ...args: string[]) => {
    const child = spawnSync(
      process.execPath,
      [cli, ...args, "--plain", "--profile", "demo"],
      {
        cwd,
        encoding: "utf8",
        timeout: 20000,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: folder,
          TMP: folder,
          HOME: folder,
          USERPROFILE: folder,
          DOVETAIL_HOME: home,
          NO_COLOR: "1",
        },
        input: input + "\n/exit\n",
      },
    );
    assert.equal(child.status, 0, child.stderr + child.stdout);
    return child.stdout;
  };
  run("/budget 1 USD\n/budget 1 USD strict\n/fork");
  let send!: () => void;
  const gate = new Promise<void>((resolve) => {
    send = resolve;
  });
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    await gate;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 119999, completion_tokens: 1 },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    send();
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const p: Profile = {
    ...presets.custom,
    baseURL: "http://127.0.0.1:" + addr.port,
    tariff: {
      currency: "USD",
      input: 10,
      output: 10,
      source: "loopback",
      version: "1",
    },
  };
  const open = () => new Store(cwd, home);
  const a = open(),
    b = open();
  let primary: string, branch: string, key: string;
  const probe = (db: Store, id: string) =>
    meteredProbe(db, id, "fixture", p, AbortSignal.timeout(10000));
  try {
    const sessions = a.list();
    assert.equal(sessions.length, 2);
    primary = a.resume(sessions[0].id).id;
    branch = b.resume(sessions[1].id).id;
    for (const [db, id] of [
      [a, primary],
      [b, branch],
    ] as const) {
      assert.deepEqual(db.budget(id), {
        currency: "USD",
        maxCost: 1,
        strict: true,
      });
    }
    await assert.rejects(probe(b, branch), /ceiling/);
    assert.deepEqual(requests, []);
    p.tariff!.ceiling = {
      model: p.model,
      protocol: p.protocol,
      baseURL: p.baseURL,
      maxRequestMicros: 600000,
      expiresAt: "2099-01-01T00:00:00Z",
    };
    const arrived = once(server, "request", {
      signal: AbortSignal.timeout(8000),
    });
    const first = probe(a, primary);
    try {
      await Promise.race([
        arrived,
        first.then(() => assert.fail("first call already returned")),
      ]);
      assert.equal(b.budgetStatus(branch)?.reservedMicros, 600000);
      assert.equal(b.budgetStatus(branch)?.remainingMicros, 400000);
      await assert.rejects(probe(b, branch), /exhausted/);
    } finally {
      send();
      await first;
    }
    const charges = b.charges(branch);
    assert.equal(charges.length, 1);
    key = charges[0].id;
    assert.equal(charges[0].overrunMicros, 600000);
    assert.equal(b.budgetStatus(branch)?.overrunMicros, 200000);
    assert.equal(b.budgetStatus(branch)?.remainingMicros, 0);
  } finally {
    a.close();
    b.close();
  }
  const output = run("/budget", "resume", branch);
  assert.match(output, /"overrunMicros":\s*200000/);
  assert.match(output, /"frozen":\s*true/);
  assert.match(output, /"spent":\s*"1\.20 USD"/);
  assert.match(output, /"overrun":\s*"0\.20 USD"/);
  const db = open();
  try {
    db.resume(primary);
    db.append(primary, "budget", { maxCost: 2, currency: "USD", strict: true });
    await assert.rejects(probe(db, primary), /reconcile reservation overrun/);
    assert.throws(() => db.acknowledgeOverrun(primary, key, " "), /evidence/);
    db.acknowledgeOverrun(primary, key, "fixture confirmed usage");
    assert.equal(db.budgetStatus(primary)?.remainingMicros, 800000);
    assert.equal(db.budgetStatus(primary)?.spentMicros, 1200000);
    assert.equal(requests.length, 1);
  } finally {
    db.close();
  }
});
