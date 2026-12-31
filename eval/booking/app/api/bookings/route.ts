import { NextResponse } from "next/server";
import { stays } from "../../../lib/stays";
import { db, error, dates } from "../../../lib/server";

export async function POST(request: Request) {
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  ) {
    return error("Ожидается JSON.", 415);
  }
  const input = await request.json().catch(() => null);
  const stay = stays.find((s) => s.id === input?.stayId);
  if (!stay) return error("Дом не найден.", 404);
  const { guests } = input;
  if (!Number.isSafeInteger(guests) || guests < 1 || guests > stay.guests) {
    return error("Проверьте количество гостей.");
  }
  const range = dates(input.checkIn, input.checkOut);
  if (!range)
    return error(
      "Выберите даты от 1 до 365 ночей, начиная с сегодняшнего дня.",
    );
  const total = stay.price * range.nights;
  try {
    // Serialize writes per stay before touching GiST. Concurrent inserts on an
    // empty calendar otherwise risk deadlocking in the exclusion constraint.
    // The lock expires with this single statement's implicit transaction.
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO bookings(stay_id, check_in, check_out, guests, total)
       SELECT $1, $2, $3, $4, $5 FROM pg_advisory_xact_lock(1412, hashtext($1::text))
       RETURNING id`,
      [stay.id, range.checkIn, range.checkOut, guests, total],
    );
    return NextResponse.json(
      { booking: { id: rows[0].id, stayId: stay.id, ...range, guests, total } },
      { status: 201 },
    );
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "23P01") {
      return error(
        "Дом уже забронирован на эти даты. Выберите другие даты.",
        409,
      );
    }
    return error(
      "Не удалось подтвердить бронирование. Проверьте доступность.",
      503,
    );
  }
}
