import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import pg from "pg";
import next from "next";

// Deliberately never point integration tests at a user-provided DATABASE_URL.
// Only touch a new database in this fixture's local Compose cluster.
test(
  "Next.js + PostgreSQL booking lifecycle",
  { timeout: 90000 },
  async (t) => {
    const local = "postgres://booking:local-demo@127.0.0.1:55372/";
    const dbName = "booking_test_" + randomUUID().replaceAll("-", "");
    const admin = new pg.Client({ connectionString: local + "booking" });
    await admin.connect();
    try {
      await admin.query("CREATE DATABASE " + dbName);
    } catch (e) {
      await admin.end();
      throw e;
    }
    process.env.DATABASE_URL = local + dbName;
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    let app, server;
    t.after(async () => {
      try {
        if (server) await new Promise((resolve) => server.close(resolve));
        await app?.close();
        await globalThis.bookingPool?.end();
        await db.end();
      } finally {
        try {
          await admin.query("DROP DATABASE " + dbName + " WITH (FORCE)");
        } finally {
          await admin.end();
        }
      }
    });
    await db.connect();
    await db.query(
      await readFile(new URL("../schema.sql", import.meta.url), "utf8"),
    );
    app = next({ dev: false, hostname: "127.0.0.1" });
    await app.prepare();
    server = createServer(app.getRequestHandler());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port + "/api/";
    const day = (n) =>
      new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const input = {
      stayId: "1",
      guests: 2,
      checkIn: day(5),
      checkOut: day(8),
      total: 1,
    };
    const book = (diff = {}) =>
      fetch(base + "bookings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, ...diff }),
      });
    const search = async (params) => {
      const response = await fetch(
        base + "stays?" + new URLSearchParams(params),
      );
      assert.equal(response.status, 200);
      return (await response.json()).stays.map((s) => s.id);
    };

    await t.test("location and capacity filters work together", async () => {
      assert.deepEqual(await search({ location: "КАРЕЛИЯ", guests: 3 }), ["1"]);
    });
    await t.test("bad dates and capacity rejected without writes", async () => {
      for (const diff of [
        { guests: 5 },
        { guests: "2" },
        { checkIn: "2031-02-29" },
        { checkIn: day(-1) },
        { checkIn: day(8) },
        { checkOut: day(400) },
      ]) {
        assert.equal((await book(diff)).status, 400);
      }
      assert.equal((await book({ stayId: "missing" })).status, 404);
      assert.equal((await db.query("SELECT * FROM bookings")).rowCount, 0);
    });
    await t.test(
      "eight simultaneous requests yield exactly one reservation at the server price",
      async () => {
        const results = await Promise.all(
          Array.from({ length: 8 }, () => book()),
        );
        assert.deepEqual(results.map((r) => r.status).sort(), [
          201,
          ...Array(7).fill(409),
        ]);
        const { booking } = await results.find((r) => r.status === 201).json();
        assert.equal(booking.total, 3 * 12500);
        assert.equal(booking.nights, 3);
        const saved = await db.query("SELECT id, total FROM bookings");
        assert.deepEqual(saved.rows, [
          { id: booking.id, total: booking.total },
        ]);
      },
    );
    await t.test(
      "availability and inserts agree on containment, adjacency and distinct stays",
      async () => {
        for (const [a, b, allowed] of [
          [4, 9, false],
          [6, 7, false],
          [7, 9, false],
          [3, 5, true],
          [8, 10, true],
        ]) {
          const dates = { checkIn: day(a), checkOut: day(b) };
          assert.equal((await search(dates)).includes("1"), allowed);
          assert.equal((await book(dates)).status, allowed ? 201 : 409);
        }
        assert.equal((await book({ stayId: "2" })).status, 201);
      },
    );
  },
);
