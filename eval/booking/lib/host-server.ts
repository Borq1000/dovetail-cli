import type { PoolClient } from "pg";
import { db } from "./server";
import { stays } from "./stays";

type Change = {
  id: string;
  expectedCheckIn: string;
  expectedCheckOut: string;
} & (
  | { action: "cancel" }
  | { action: "move"; checkIn: string; checkOut: string; nights: number }
);

export class BookingConflict extends Error {}

async function transaction<T>(work: (client: PoolClient) => Promise<T>) {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    // Two processes may discover an uninitialized database simultaneously.
    // Serialize the initial DDL only. Regular requests take no schema lock.
    const schema = await client.query(
      "SELECT to_regclass('host_events') IS NULL AS missing",
    );
    if (schema.rows[0].missing) {
      await client.query("SELECT pg_advisory_xact_lock(1413, 0)");
      // Events must outlive a cancellation, so booking_id has no foreign key.
      await client.query(`CREATE TABLE IF NOT EXISTS host_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        booking_id uuid NOT NULL,
        action text NOT NULL CHECK (action IN ('move', 'cancel')),
        at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
    }
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw e;
  } finally {
    client.release(discard);
  }
}

export function dashboard() {
  return transaction(async (client) => {
    // A single snapshot keeps the calendar and its event history consistent.
    const { rows } = await client.query(`
      SELECT
        COALESCE((SELECT json_agg(b) FROM (
          SELECT id, stay_id AS "stayId", check_in AS "checkIn",
                 check_out AS "checkOut", guests, total
          FROM bookings ORDER BY check_in, stay_id, id
        ) b), '[]'::json) AS bookings,
        COALESCE((SELECT json_agg(e) FROM (
          SELECT id, booking_id AS "bookingId", action,
                 to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
          FROM host_events ORDER BY host_events.at DESC, id DESC LIMIT 50
        ) e), '[]'::json) AS events`);
    return rows[0];
  });
}

export function changeBooking(change: Change) {
  return transaction(async (client) => {
    // Share the public booking endpoint's lock order. Re-read the dates
    // *after* obtaining the lock so concurrent moves cannot reuse stale consent.
    await client.query(
      "SELECT pg_advisory_xact_lock(1412, hashtext(stay_id)) FROM bookings WHERE id = $1",
      [change.id],
    );
    const { rows } = await client.query<{ stay_id: string }>(
      `SELECT stay_id FROM bookings
       WHERE id = $1 AND check_in = $2 AND check_out = $3 FOR UPDATE`,
      [change.id, change.expectedCheckIn, change.expectedCheckOut],
    );
    if (!rows.length) {
      throw new BookingConflict(
        "Бронь изменилась или отменена. Обновите список.",
      );
    }
    if (change.action === "cancel") {
      await client.query("DELETE FROM bookings WHERE id = $1", [change.id]);
    } else {
      const stay = stays.find((s) => s.id === rows[0].stay_id);
      if (!stay) throw new BookingConflict("Дом отсутствует в каталоге.");
      await client.query(
        "UPDATE bookings SET check_in = $2, check_out = $3, total = $4 WHERE id = $1",
        [
          change.id,
          change.checkIn,
          change.checkOut,
          stay.price * change.nights,
        ],
      );
    }
    await client.query(
      "INSERT INTO host_events(booking_id, action) VALUES ($1, $2)",
      [change.id, change.action],
    );
    return { ok: true };
  });
}
