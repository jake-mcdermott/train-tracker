import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delayAt, delayLevel, isLate, trainDelay } from './delay.ts';

const at = (hhmm: string) => `2026-11-22T${hhmm}:00.000Z`;

test('one scale everywhere: under 2 min (or early) on time, 2–9 late, 10+ very late', () => {
  assert.equal(delayLevel(null), null);
  assert.equal(delayLevel(-4), 'on-time'); // early is never shown as early
  assert.equal(delayLevel(0), 'on-time');
  assert.equal(delayLevel(1), 'on-time');
  assert.equal(delayLevel(2), 'late');
  assert.equal(delayLevel(9), 'late');
  assert.equal(delayLevel(10), 'very-late');
  assert.equal(isLate(1), false);
  assert.equal(isLate(2), true);
});

test("delay at a place: Irish Rail's expected time there against the timetable", () => {
  assert.deepEqual(delayAt(at('20:34'), at('20:30'), null), { mins: 4, at: at('20:34') });
  // Its own expected time wins over the reported delay (it may be catching up).
  assert.deepEqual(delayAt(at('20:32'), at('20:30'), 6), { mins: 2, at: at('20:32') });
  assert.deepEqual(delayAt(at('20:27'), at('20:30'), null), { mins: -3, at: at('20:27') });
});

test('no expected time there: the reported delay is carried forward', () => {
  assert.deepEqual(delayAt(null, at('20:30'), 5), { mins: 5, at: at('20:35') });
  // Early isn't carried into a time: it won't leave before the timetable says.
  assert.deepEqual(delayAt(null, at('20:30'), -2), { mins: -2, at: at('20:30') });
  assert.equal(delayAt(null, at('20:30'), null), null);
});

test("an expected time equal to the timetable while it's running late: not updated yet, carry the delay", () => {
  assert.deepEqual(delayAt(at('20:30'), at('20:30'), 5), { mins: 5, at: at('20:35') });
  // On time really is on time.
  assert.deepEqual(delayAt(at('20:30'), at('20:30'), 1), { mins: 0, at: at('20:30') });
});

test('a train on the map: its delay at its next stop, else standing, else reported', () => {
  const timing = { departedAt: null, nextScheduledArrival: at('20:30'), nextExpectedArrival: at('20:36'), scheduledDeparture: null, expectedDeparture: null };
  assert.equal(trainDelay({ lateMins: 4, timing }), 6);
  assert.equal(trainDelay({ lateMins: 4, timing: { ...timing, nextScheduledArrival: null, nextExpectedArrival: null, scheduledDeparture: at('20:00'), expectedDeparture: at('20:03') } }), 3);
  assert.equal(trainDelay({ lateMins: 4, timing: null }), 4);
  assert.equal(trainDelay({ lateMins: null, timing: null }), null);
});
