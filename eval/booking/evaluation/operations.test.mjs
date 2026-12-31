import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "../lib/operations/index.ts";

const width = 14;
const date = (start, offset) => {
  const day = new Date(start + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
};

// Generate with integer offsets. The oracle never parses dates returned by
// the implementation and computes revenue by subtracting two prefix sums.
function check(start, ids, intervals, label) {
  const stays = ids.map((id) => ({ id }));
  const bookings = intervals.map(([stayId, from, to, total], i) => ({
    id: "booking-" + i,
    stayId,
    checkIn: date(start, from),
    checkOut: date(start, to),
    total,
  }));
  const before = structuredClone({ stays, bookings });
  for (const list of [stays, bookings]) {
    list.forEach(Object.freeze);
    Object.freeze(list);
  }
  const actual = summarize(stays, bookings, start, width);
  assert.deepEqual({ stays, bookings }, before, label);
  const offsets = Array.from({ length: width }, (_, i) => i);
  assert.deepEqual(
    actual.days,
    offsets.map((i) => date(start, i)),
    label,
  );
  assert.equal(actual.rows.length, ids.length, label);
  let nights = 0,
    revenue = 0,
    arrivals = 0,
    departures = 0;
  for (const stayId of ids) {
    const row = actual.rows.find((r) => r.stayId === stayId);
    assert.ok(row, label + " missing " + stayId);
    const cells = offsets.map((day) => {
      const index = intervals.findIndex(
        ([id, from, to]) => id === stayId && from <= day && day < to,
      );
      return bookings[index]?.id ?? null;
    });
    const occupied = cells.filter((id) => id !== null).length;
    let earned = 0;
    for (const [id, from, to, total] of intervals) {
      if (id !== stayId) continue;
      if (from >= 0 && from < width) arrivals++;
      if (to >= 0 && to < width) departures++;
      const length = to - from;
      const prefix = (boundary) => {
        const k = Math.min(length, Math.max(0, boundary - from));
        return k * Math.floor(total / length) + Math.min(k, total % length);
      };
      earned += prefix(width) - prefix(0);
    }
    assert.deepEqual(row.cells, cells, label + " " + stayId);
    assert.equal(row.nights, occupied, label);
    assert.equal(row.revenue, earned, label);
    nights += occupied;
    revenue += earned;
  }
  assert.equal(actual.nights, nights, label);
  assert.equal(actual.revenue, revenue, label);
  assert.equal(actual.arrivals, arrivals, label);
  assert.equal(actual.departures, departures, label);
  assert.equal(
    actual.occupancy,
    ids.length ? Math.round((100 * nights) / (width * ids.length)) : 0,
    label,
  );
}

test("empty inventory, vacant stays and unknown stay IDs", () => {
  for (const ids of [[], ["villa"]]) {
    check("2028-02-26", ids, [], "empty");
    check("2028-02-26", ids, [["deleted", 0, 3, 5000]], "unknown");
  }
});

test("same-day turnover, leap day, clipped ruble remainders and half-open event boundaries", () => {
  check(
    "2028-02-26",
    ["villa", "loft", "suite"],
    [
      ["villa", 14, 17, 1000],
      ["villa", -3, 0, 900],
      ["villa", 0, 14, 2027],
      ["loft", -2, 3, 103],
      ["loft", 12, 17, 103],
      ["suite", -6, 21, 1004],
      ["deleted", 1, 13, 1000000],
    ],
    "boundaries",
  );
});

test("generated non-overlapping calendars agree with independent daily occupancy and revenue prefixes", () => {
  const starts = ["2027-12-27", "2028-02-25", "2028-03-19", "2028-10-24"];
  for (let seed = 1; seed <= 160; seed++) {
    let state = seed;
    const pick = (limit) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * limit);
    };
    const ids = Array.from({ length: seed % 9 }, (_, i) => "stay-" + (9 - i));
    const intervals = [];
    for (const id of [...ids, "deleted"]) {
      let from = pick(15) - 12;
      while (from < width + 4) {
        const to = from + 1 + pick(11);
        intervals.push([id, from, to, 100 + pick(99999)]);
        from = to + pick(5);
      }
    }
    for (let i = intervals.length - 1; i > 0; i--) {
      const j = pick(i + 1);
      [intervals[i], intervals[j]] = [intervals[j], intervals[i]];
    }
    check(starts[seed % starts.length], ids, intervals, "seed " + seed);
  }
});
