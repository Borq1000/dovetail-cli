import { db } from "../../../lib/server";

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  const type = request.headers.get("content-type")?.split(";")[0].trim();
  if (type?.toLowerCase() !== "application/json") {
    return json({ error: "Ожидается JSON." }, 415);
  }
  const input = await request.json().catch(() => null);
  const ids = input?.ids;
  if (
    !Array.isArray(ids) ||
    ids.length > 100 ||
    ids.some((id) => typeof id !== "string" || !uuid.test(id))
  ) {
    return json({ error: "Укажите до 100 номеров бронирований." }, 400);
  }
  if (!ids.length) return json({ bookings: [] });

  // In this demo, possession of a receipt UUID grants read access to that
  // booking alone. Never expand the lookup to other bookings for the stay.
  try {
    const { rows } = await db.query(
      `SELECT id, stay_id AS "stayId",
              to_char(check_in, 'YYYY-MM-DD') AS "checkIn",
              to_char(check_out, 'YYYY-MM-DD') AS "checkOut",
              guests, total, check_out - check_in AS nights
       FROM bookings
       WHERE id = ANY($1::uuid[])
       ORDER BY array_position($1::uuid[], id)`,
      [ids],
    );
    return json({ bookings: rows });
  } catch {
    return json({ error: "Не удалось обновить поездки." }, 503);
  }
}
