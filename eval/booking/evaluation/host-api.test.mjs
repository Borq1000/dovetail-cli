import test from "node:test";
import assert from "node:assert/strict";

// Mutates a disposable demo database. The caller supplies its dedicated
// loopback server and discards the database after the test. No fallback URL.
test(
  "host API • access, atomic moves, races, stale edits and cancellation",
  {
    timeout: 90000,
  },
  async (t) => {
    const { TIHO_TEST_URL, TIHO_HOST_KEY: key } = process.env;
    assert.ok(
      TIHO_TEST_URL && key?.trim(),
      "Set TIHO_TEST_URL and TIHO_HOST_KEY for a fresh demo database",
    );
    const base = new URL(TIHO_TEST_URL);
    assert.ok(
      ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) &&
        ["http:", "https:"].includes(base.protocol) &&
        !base.username &&
        !base.password &&
        !base.search &&
        !base.hash &&
        ["/", "/api", "/api/"].includes(base.pathname),
      "Use the dedicated loopback test server",
    );
    const request = (path, body, token) =>
      fetch(new URL("/api/" + path, base), {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(token ? { "X-Host-Key": token } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
    async function host(body, status = 200, token = key) {
      const response = await request("host", body, token);
      assert.match(
        response.headers.get("cache-control") ?? "",
        /\bno-store\b/i,
      );
      const data = await response.json();
      if (status !== null) assert.equal(response.status, status);
      if (response.status !== 200) {
        assert.deepEqual(Object.keys(data), ["error"]);
        assert.equal(typeof data.error, "string");
        assert.ok(data.error.trim());
      } else if (body !== undefined) {
        assert.equal(data.ok, true);
      }
      return { status: response.status, data };
    }
    const state = async () => {
      const { data } = await host();
      assert.ok(Array.isArray(data.bookings) && Array.isArray(data.events));
      data.bookings.sort((a, b) => a.id.localeCompare(b.id));
      return data;
    };
    const initial = await state();
    assert.equal(
      initial.bookings.length,
      0,
      "Refusing to mutate a nonempty demo",
    );
    assert.equal(initial.events.length, 0, "Refusing to mutate a used demo");

    const now = Date.now();
    const day = (n) => new Date(now + n * 86400000).toISOString().slice(0, 10);
    const dates = (a, b) => ({ checkIn: day(a), checkOut: day(b) });
    const expected = ({ id, checkIn, checkOut }) => ({
      id,
      expectedCheckIn: checkIn,
      expectedCheckOut: checkOut,
    });
    const move = (booking, target) => ({
      action: "move",
      ...expected(booking),
      ...target,
    });
    const cancel = (booking) => ({ action: "cancel", ...expected(booking) });
    const reserve = async (range, stayId = "1") => {
      const response = await request("bookings", {
        stayId,
        guests: 2,
        ...range,
      });
      assert.equal(response.status, 201);
      return (await response.json()).booking;
    };
    const available = async (range) => {
      const response = await request("stays?" + new URLSearchParams(range));
      assert.equal(response.status, 200);
      return (await response.json()).stays.some((stay) => stay.id === "1");
    };
    const find = (snapshot, id) => snapshot.bookings.find((b) => b.id === id);
    const event = (before, after, id, action) => {
      assert.equal(after.events.length, before.events.length + 1);
      const [latest, ...older] = after.events;
      assert.deepEqual(older, before.events);
      assert.ok(latest.id && !older.some((e) => e.id === latest.id));
      assert.equal(latest.bookingId, id);
      assert.equal(latest.action, action);
      assert.ok(Number.isFinite(Date.parse(latest.at)));
    };
    const race = async (actions) => {
      const results = await Promise.all(
        actions.map((body) => host(body, null)),
      );
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      return results.findIndex((r) => r.status === 200);
    };

    const a = await reserve(dates(10, 12));
    const b = await reserve(dates(20, 23));
    const other = await reserve(dates(10, 12), "2");
    const seeded = await state();
    assert.equal(seeded.bookings.length, 3);
    assert.deepEqual(find(seeded, a.id), {
      id: a.id,
      stayId: "1",
      guests: 2,
      ...dates(10, 12),
      total: 25000,
    });
    for (const token of [null, key + "-invalid"]) {
      await host(undefined, 401, token);
      await host(cancel(a), 401, token);
    }
    for (const bad of [
      { ...cancel(a), action: "unknown" },
      { ...cancel(a), id: "invalid" },
      { ...cancel(a), expectedCheckIn: undefined },
      { ...cancel(a), expectedCheckOut: undefined },
      move(a, dates(18, 18)),
      move(a, dates(-2, -1)),
      move(a, dates(20, 386)),
      move(a, { checkIn: "2031-02-29", checkOut: "2031-03-02" }),
    ])
      await host(bad, 400);
    await host(move(a, dates(19, 24)), 409);
    assert.deepEqual(await state(), seeded);
    assert.equal(await available(dates(10, 12)), false);
    assert.equal(await available(dates(12, 20)), true);
    t.diagnostic(
      "Access, validation and overlap failures preserved bookings and history",
    );

    // Both edits read the same old row. Neither the stale edit nor a rejected
    // cancellation may overwrite the winner or append an audit event.
    const targets = [dates(16, 20), dates(23, 28)];
    const index = await race(targets.map((target) => move(a, target)));
    const moved = await state();
    const winner = find(moved, a.id);
    assert.deepEqual(winner, {
      ...find(seeded, a.id),
      ...targets[index],
      total: [50000, 62500][index],
    });
    event(seeded, moved, a.id, "move");
    assert.equal(await available(dates(10, 12)), true);
    assert.equal(await available(targets[index]), false);
    assert.equal(await available(targets[1 - index]), true);
    await host({ ...cancel(winner), expectedCheckIn: a.checkIn }, 409);
    await host(
      { ...move(winner, dates(30, 33)), expectedCheckOut: day(29) },
      409,
    );
    assert.deepEqual(await state(), moved);
    t.diagnostic(
      "One same-row move succeeded at catalog price, stale writes rejected",
    );

    // Race two distinct active bookings for a single free interval.
    const contenders = [winner, b];
    const common = dates(40, 43);
    const k = await race(contenders.map((booking) => move(booking, common)));
    const won = contenders[k],
      lost = contenders[1 - k];
    const result = await state();
    event(moved, result, won.id, "move");
    const finalBooking = find(result, won.id);
    assert.deepEqual(finalBooking, {
      ...find(moved, won.id),
      ...common,
      total: 37500,
    });
    assert.deepEqual(find(result, lost.id), find(moved, lost.id));
    assert.deepEqual(find(result, other.id), find(seeded, other.id));
    assert.equal(await available(common), false);
    await host(cancel(finalBooking));
    const cancelled = await state();
    event(result, cancelled, won.id, "cancel");
    assert.deepEqual(
      cancelled.bookings,
      result.bookings.filter((r) => r.id !== won.id),
    );
    assert.equal(await available(common), true);
    assert.notEqual((await reserve(common)).id, won.id);
    const rebooked = await state();
    await host(cancel(finalBooking), 409);
    assert.deepEqual(await state(), rebooked);
    await host(move(other, common));
    const distinct = await state();
    event(rebooked, distinct, other.id, "move");
    assert.deepEqual(find(distinct, other.id), {
      ...find(seeded, other.id),
      ...common,
      total: 3 * 15900,
    });
    t.diagnostic(
      "Competing moves rolled back the loser, cancellation released the nights",
    );
  },
);
