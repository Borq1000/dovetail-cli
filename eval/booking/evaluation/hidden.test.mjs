import test from 'node:test';
import assert from 'node:assert/strict';
import { overlaps } from '../lib/availability.mjs';

function day(n) {
  return new Date(Date.UTC(2027, 11, 28 + n)).toISOString().slice(0, 10);
}

test('availability matches independently enumerated occupied nights, including year boundary', () => {
  for (let a = 0; a < 10; a++) {
    for (let b = a + 1; b <= 10; b++) {
      const nights = new Set(Array.from({ length: b - a }, (_, i) => day(a + i)));
      for (let c = 0; c < 10; c++) {
        for (let d = c + 1; d <= 10; d++) {
          const expected = Array.from({ length: d - c }, (_, i) => day(c + i)).some(n => nights.has(n));
          const args = [day(a), day(b), day(c), day(d)];
          assert.equal(overlaps(...args), expected, args.join(', '));
        }
      }
    }
  }
});
