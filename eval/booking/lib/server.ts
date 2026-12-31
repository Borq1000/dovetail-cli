import { Pool } from "pg";
import { NextResponse } from "next/server";

const shared = globalThis as typeof globalThis & { bookingPool?: Pool };
export const db = (shared.bookingPool ??= new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgres://booking:local-demo@127.0.0.1:55372/booking",
  connectionTimeoutMillis: 3000,
  statement_timeout: 5000,
}));

export function error(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const time = Date.parse(value);
  return (
    Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
  );
}

export function dates(checkIn: unknown, checkOut: unknown) {
  if (!isDay(checkIn) || !isDay(checkOut)) return null;
  const today = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
  }).format(new Date());
  const nights = (Date.parse(checkOut) - Date.parse(checkIn)) / 86400000;
  if (checkIn < today || nights < 1 || nights > 365) return null;
  return { checkIn, checkOut, nights };
}
