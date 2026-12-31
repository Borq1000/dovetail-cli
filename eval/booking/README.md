# Booking example

A local Next.js and PostgreSQL application for evaluating Dovetail on a working project. The catalog has eight sample homes. PostgreSQL stores bookings. Favorites and trips stay in the browser.

## Start

From `eval/booking` with Node.js 24 and Docker Compose, run

```sh
npm ci
docker compose up -d --wait
npm run dev -- --port 3138
```

Open the [catalog](http://127.0.0.1:3138) or the [budget calculator](http://127.0.0.1:3138/weekend.html). The calculator compares price and capacity before dates are chosen. Use Ctrl+C and `docker compose down` to stop. The named volume persists. PostgreSQL binds to 127.0.0.1:55372. Compose applies `schema.sql` when initializing an empty database. For your own instance set `DATABASE_URL` and apply the schema first.

## Checks

```sh
npm test
npm run build
npm run test:integration
```

Offline tests compare 3,025 interval pairs against an independent implementation. Integration tests require the local database and a fresh build. They create a temporary database and local HTTP server to test filtering, validation, pricing, availability, and eight concurrent requests. Run `node evaluation/weekend-browser.mjs` with Chrome, the root playwright-core dependency and the server on port 3138 to test desktop and mobile navigation.

The `ts-booking` case in `eval/suite-v2.mjs` gives the agent an isolated copy of the faulty module in `evaluation/starter.mjs`. Keep the reference solution and independent tests outside the agent workspace.

## API

- `GET /api/stays?guests=2&checkIn=2031-07-14&checkOut=2031-07-18` returns available properties in `stays`. Both dates may be omitted.
- `POST /api/bookings` accepts a string `stayId`, ISO dates `checkIn` and `checkOut`, and an integer `guests`. The server calculates the price for 1 to 365 nights. A successful response returns 201 and a booking. Date conflicts return 409.
- Checkout day is available to the next guest. A PostgreSQL exclusion constraint prevents overlapping stays during concurrent writes.

Use fictional data only. This local fixture uses a fixed development password and has no authentication or payment processing. See [photo credits](public/stays/credits.txt).
