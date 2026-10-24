import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { network } from '@tt/shared';
import { csv, Timetable } from './timetable.ts';

const zip = readFileSync(new URL('../fixtures/gtfs/mini.zip', import.meta.url));
const tt = new Timetable(network);
tt.load(zip);
const at = (iso: string) => Date.parse(iso);
const local = (j: { departs: string | null }) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(j.departs!));

test('timetable: direct trains in the window, including after midnight, soonest first', () => {
  // Friday 23 Oct 2026, 09:00 Irish time → Saturday 02:00.
  const js = tt.journeys('MHIDE', 'PERSE', at('2026-10-23T08:00:00Z'), at('2026-10-24T01:00:00Z'));
  assert.deepEqual(js.map((j) => [j.trainCode, local(j)]), [['E101', 'Fri 10:00'], ['E301', 'Fri 12:00'], ['E199', 'Sat 01:10']]);
  const e101 = js[0]!;
  assert.equal(e101.destination, 'Bray');
  assert.equal(e101.minutes, 26);
  assert.equal(e101.timetabled, true);
  assert.equal(e101.date, '23 Oct 2026');
});

test('timetable: a cancelled day, the wrong direction and no set-down are left out', () => {
  // E401 is removed on 23 Oct; E202 runs the other way.
  const fri = tt.journeys('MHIDE', 'PERSE', at('2026-10-23T08:00:00Z'), at('2026-10-23T20:00:00Z'));
  assert.ok(!fri.some((j) => j.trainCode === 'E401' || j.trainCode === 'E202'));
  // …but runs the Thursday before.
  assert.ok(tt.journeys('MHIDE', 'PERSE', at('2026-10-22T08:00:00Z'), at('2026-10-22T20:00:00Z')).some((j) => j.trainCode === 'E401'));
  // E301 doesn't set down at Tara Street.
  assert.deepEqual(tt.journeys('MHIDE', 'TARA', at('2026-10-23T08:00:00Z'), at('2026-10-23T20:00:00Z')).map((j) => j.trainCode), ['E101']);
  // No trains at the weekend.
  assert.equal(tt.journeys('MHIDE', 'PERSE', at('2026-10-24T08:00:00Z'), at('2026-10-24T20:00:00Z')).length, 0);
});

test('timetable: stops are matched to map stations by distance', () => {
  // "Dublin Connolly" is Connolly even though the names differ; Cork isn't on the map.
  assert.deepEqual(tt.journeys('MHIDE', 'CNLLY', at('2026-10-23T08:00:00Z'), at('2026-10-23T12:00:00Z')).map((j) => j.trainCode), ['E101']);
  assert.equal(tt.validUntil, '20261213');
});

test('csv: quotes, doubled quotes, CRLF and a BOM', () => {
  assert.deepEqual(csv('﻿a,b\r\n"x, y","say ""hi"""\r\n'), [{ a: 'x, y', b: 'say "hi"' }]);
});
