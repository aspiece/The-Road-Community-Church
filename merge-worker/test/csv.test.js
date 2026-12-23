import { test } from 'node:test';
import assert from 'node:assert';
import { parseCSV, toCSV } from '../src/index.js';

test('csv round trip with commas and quotes', () => {
  const rows = [{ date_iso: '2027-01-17', first_name: 'Dana', meal: 'Tacos, rice', allergy: 'No "peanuts"', serves: '20', dropoff: '5:45 PM' }];
  assert.deepEqual(parseCSV(toCSV(rows)), rows);
});
test('csv has no email column', () => {
  assert.ok(!toCSV([]).includes('email'));
});
