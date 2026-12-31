import { NextResponse } from "next/server";
import { stays } from "../../../lib/stays";
import { db, error, dates } from "../../../lib/server";
import { overlaps } from "../../../lib/availability.mjs";

type Reservation = { stay_id: string; arrival: string; departure: string };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const location = (params.get("location") ?? "").trim().toLowerCase();
  const guests = Number(params.get("guests") ?? "1");
  if (!Number.isSafeInteger(guests) || guests < 1)
    return error("Укажите число гостей.");
  const candidates = stays.filter(
    (stay) =>
      stay.guests >= guests &&
      (stay.location + " " + stay.title).toLowerCase().includes(location),
  );
  if (!params.has("checkIn") && !params.has("checkOut"))
    return NextResponse.json({ stays: candidates });
  const range = dates(params.get("checkIn"), params.get("checkOut"));
  if (!range)
    return error(
      "Выберите даты от 1 до 365 ночей, начиная с сегодняшнего дня.",
    );

  try {
    // Include boundary matches. A turnover on the same day is allowed.
    const { rows } = await db.query<Reservation>(
      `SELECT stay_id, to_char(check_in, 'YYYY-MM-DD') AS arrival, to_char(check_out, 'YYYY-MM-DD') AS departure
       FROM bookings WHERE check_in <= $2 AND check_out >= $1`,
      [range.checkIn, range.checkOut],
    );
    const free = candidates.filter(
      (stay) =>
        !rows.some(
          (row) =>
            row.stay_id === stay.id &&
            overlaps(range.checkIn, range.checkOut, row.arrival, row.departure),
        ),
    );
    return NextResponse.json({ stays: free });
  } catch {
    return error("Не удалось проверить доступность. Попробуйте позже.", 503);
  }
}
