import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bestTrips } from './trips.ts';

const t = (hhmm: string) => Date.parse(`2026-11-07T${hhmm}:00Z`);
const trip = (name: string, leaves: string, arrives: string | null, change = false) =>
  ({ name, leaves: t(leaves), arrives: arrives ? t(arrives) : null, change });
const names = (xs: { name: string }[]) => xs.map((x) => x.name);

test('direct and change journeys in one list, by departure', () => {
  const list = bestTrips([
    trip('direct 15:40', '15:40', '16:45'),
    trip('change 15:26', '15:26', '16:30', true),
    trip('direct 16:10', '16:10', '17:15'),
  ]);
  assert.deepEqual(names(list), ['change 15:26', 'direct 15:40', 'direct 16:10']);
});

test('drops a journey that leaves earlier but arrives later than another', () => {
  // The slow direct train at 15:20 gets in after the 15:26 with a change: drop it.
  const list = bestTrips([
    trip('slow direct', '15:20', '16:40'),
    trip('change', '15:26', '16:30', true),
    trip('direct', '15:50', '16:50'),
  ]);
  assert.deepEqual(names(list), ['change', 'direct']);
  const arrivals = list.map((x) => x.arrives!);
  assert.deepEqual(arrivals, [...arrivals].sort((a, b) => a - b));
});

test('same times: the direct train wins; exact duplicates once', () => {
  const list = bestTrips([
    trip('change', '15:26', '16:30', true),
    trip('direct', '15:26', '16:30'),
    trip('direct again', '15:26', '16:30'),
  ]);
  assert.deepEqual(names(list), ['direct']);
});

test('same departure, later arrival is dropped', () => {
  assert.deepEqual(names(bestTrips([trip('slow', '15:26', '16:40'), trip('fast', '15:26', '16:30', true)])), ['fast']);
});

test('Show changes off: direct trains only (a change no longer knocks one out)', () => {
  const trips = [trip('slow direct', '15:20', '16:40'), trip('change', '15:26', '16:30', true)];
  assert.deepEqual(names(bestTrips(trips, false)), ['slow direct']);
  assert.deepEqual(bestTrips([trip('change', '15:26', '16:30', true)], false), []);
});

test('unknown arrival: kept, and drops nothing', () => {
  const list = bestTrips([trip('no arrival', '15:20', null), trip('direct', '15:30', '16:00')]);
  assert.deepEqual(names(list), ['no arrival', 'direct']);
});
