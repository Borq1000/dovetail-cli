import test from "node:test";
import assert from "node:assert/strict";
import { overlaps } from "../lib/availability.mjs";

test("adjacent stays do not overlap in either order", () => {
  assert.equal(
    overlaps("2027-02-01", "2027-02-02", "2027-02-02", "2027-02-03"),
    false,
  );
  assert.equal(
    overlaps("2027-02-02", "2027-02-03", "2027-02-01", "2027-02-02"),
    false,
  );
});

test("successive guests can exchange keys on checkout day", () => {
  assert.equal(
    overlaps("2027-01-03", "2027-01-04", "2027-01-01", "2027-01-03"),
    false,
  );
});

test("a guest staying for the entire week blocks a weekend booking", () => {
  assert.equal(
    overlaps("2027-01-01", "2027-01-08", "2027-01-02", "2027-01-04"),
    true,
  );
});
