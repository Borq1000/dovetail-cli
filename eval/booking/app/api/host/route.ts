import { createHash, timingSafeEqual } from "node:crypto";
import {
  BookingConflict,
  changeBooking,
  dashboard,
} from "../../../lib/host-server";
import { dates } from "../../../lib/server";

function authorized(request: Request) {
  const key = process.env.TIHO_HOST_KEY;
  const provided = request.headers.get("X-Host-Key");
  if (!key?.trim() || !provided) return false;
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(key), digest(provided));
}

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

async function hostRequest(request: Request, work: () => Promise<Response>) {
  if (!authorized(request))
    return json({ error: "Неверный ключ владельца." }, 401);
  try {
    return await work();
  } catch (e) {
    if (e instanceof BookingConflict) return json({ error: e.message }, 409);
    if (e instanceof Error && "code" in e && e.code === "23P01") {
      return json({ error: "Эти даты уже заняты." }, 409);
    }
    return json({ error: "Кабинет временно недоступен." }, 503);
  }
}

export async function GET(request: Request) {
  return hostRequest(request, async () => json(await dashboard()));
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value))
    return false;
  const date = new Date(value);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

export async function POST(request: Request) {
  return hostRequest(request, async () => {
    const input = await request.json().catch(() => null);
    const { action, id, expectedCheckIn, expectedCheckOut } = input ?? {};
    if (
      typeof id !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ||
      !validDate(expectedCheckIn) ||
      !validDate(expectedCheckOut) ||
      expectedCheckIn >= expectedCheckOut ||
      (action !== "move" && action !== "cancel")
    )
      return json(
        { error: "Проверьте действие, номер и исходные даты брони." },
        400,
      );

    const current = { id, expectedCheckIn, expectedCheckOut };
    if (action === "cancel")
      return json(await changeBooking({ ...current, action }));
    const range = dates(input.checkIn, input.checkOut);
    if (!range)
      return json(
        { error: "Выберите от 1 до 365 ночей с сегодняшнего дня." },
        400,
      );
    if (
      range.checkIn === expectedCheckIn &&
      range.checkOut === expectedCheckOut
    ) {
      return json({ error: "Укажите новые даты." }, 400);
    }
    return json(await changeBooking({ ...current, action, ...range }));
  });
}
