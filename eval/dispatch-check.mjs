import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Run in an isolated container. No imports from the candidate.
const base = "http://127.0.0.1:34677";
const data = join(mkdtempSync(join(tmpdir(), "dispatch-")), "orders.json");
let proc;
async function start() {
  proc = spawn(process.execPath, ["server.mjs"], {
    stdio: "ignore",
    env: { PORT: "34677", DATA_FILE: data },
  });
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw Error("Server failed to start");
    try {
      if (
        (
          await fetch(base + "/api/orders", {
            signal: AbortSignal.timeout(400),
          })
        ).ok
      )
        return;
    } catch {}
    await delay(50);
  }
  throw Error("Server did not become ready");
}
async function stop() {
  if (!proc || proc.exitCode !== null || proc.signalCode) return;
  const exit = once(proc, "exit");
  proc.kill("SIGKILL");
  await exit;
}
async function api(path, body, expected) {
  const response = await fetch(base + "/api/orders" + path, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
    signal: AbortSignal.timeout(4000),
  });
  if (expected) assert.equal(response.status, expected);
  return { ...(await response.json()), status: response.status };
}
try {
  await start();
  const html = await (await fetch(base)).text();
  assert.match(html, /<html|<!doctype/i);
  assert.deepEqual((await api("", undefined, 200)).orders, []);
  await api("", { address: "  " }, 400);
  await api("/missing", { action: "cancel" }, 404);
  const orders = [];
  for (let i = 0; i < 8; i++) {
    const { order } = await api("", { address: "  Point " + i + "  " }, 201);
    assert.equal(order.address, "Point " + i);
    assert.equal(typeof order.id, "string");
    assert.equal(order.status, "new");
    assert.equal(order.courier, null);
    orders.push(order);
  }
  assert.equal(new Set(orders.map((o) => o.id)).size, 8);
  console.log("PASS empty state, validation, creation, ids");
  const act = (i, action, expected, courier) =>
    api("/" + orders[i].id, { action, courier }, expected);
  await act(0, "deliver", 409);
  await act(0, "assign", 400, " ");
  await act(0, "invalid", 400);
  const outcomes = await Promise.all(
    orders.map((_, i) => act(i, "assign", null, i % 2 ? "  Nina " : "Nina")),
  );
  assert.equal(outcomes.filter((x) => x.status === 200).length, 1);
  assert.equal(outcomes.filter((x) => x.status === 409).length, 7);
  const w = outcomes.findIndex((x) => x.status === 200);
  assert.equal(outcomes[w].order.courier, "Nina");
  assert.equal(outcomes[w].order.status, "assigned");
  console.log("PASS eight simultaneous requests, exactly one owner");
  await stop();
  await start();
  const next = (w + 1) % 8;
  await act(next, "assign", 409, "Nina");
  await act(w, "assign", 409, "Nick");
  assert.equal((await act(w, "deliver", 200)).order.status, "delivered");
  await act(w, "cancel", 409);
  await act(next, "assign", 200, "Nina");
  assert.equal((await act(next, "cancel", 200)).order.status, "cancelled");
  await act(next, "deliver", 409);
  await act((w + 2) % 8, "assign", 200, "Nina");
  await act((w + 3) % 8, "cancel", 200);
  const snapshot = await api("", undefined, 200);
  await stop();
  await start();
  assert.deepEqual((await api("", undefined, 200)).orders, snapshot.orders);
  console.log(
    "PASS invalid transitions, courier reuse, cancellation and two process restarts",
  );
} finally {
  await stop();
}
