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

test('timetable: a train found by its code, on the days it runs', () => {
  // E401 runs Thursday 22 Oct but is cancelled Friday 23 Oct.
  assert.equal(tt.knows('E401', '22 Oct 2026'), true);
  assert.equal(tt.knows('E401', '23 Oct 2026'), false);
  assert.equal(tt.knows('E101', '24 Oct 2026'), false); // weekdays only
  assert.equal(tt.knows('NOPE', '23 Oct 2026'), false);
  const stops = tt.stopsFor('E101', '23 Oct 2026')!;
  assert.equal(stops[0]!.kind, 'origin');
  assert.equal(stops.at(-1)!.kind, 'destination');
  assert.equal(stops[0]!.nodeId, 'MHIDE');
  assert.equal(local({ departs: stops[0]!.scheduledDeparture }), 'Fri 10:00');
  assert.ok(stops.every((s) => s.actualArrival == null && s.expectedArrival == null));
});

test('timetable: the rest of the day\'s departures from a station', () => {
  // Friday 23 Oct from 09:00 Irish time: everything leaving Malahide, soonest first.
  const deps = tt.departures('MHIDE', at('2026-10-23T08:00:00Z'), at('2026-10-24T02:00:00Z'));
  assert.deepEqual(deps.map((d) => [d.trainCode, local({ departs: d.departs })]), [['E101', 'Fri 10:00'], ['E301', 'Fri 12:00'], ['E199', 'Sat 01:10']]);
  assert.equal(deps[0]!.date, '23 Oct 2026');
  assert.equal(deps[0]!.originTime, '10:00');
  assert.equal(deps[0]!.destination, 'Bray');
  // Trains ending their journey at a station aren't departures from it.
  assert.ok(!tt.departures('PERSE', at('2026-10-23T08:00:00Z'), at('2026-10-24T02:00:00Z')).some((d) => d.destination === 'Pearse'));
});

test('timetable: the railway\'s day ends at 03:00 Irish time', async () => {
  const { endOfServiceDay } = await import('./timetable.ts');
  const iso = (ms: number) => new Date(ms).toISOString();
  assert.equal(iso(endOfServiceDay(at('2026-10-23T09:00:00Z'))), '2026-10-24T02:00:00.000Z'); // summer time: 03:00 IST
  assert.equal(iso(endOfServiceDay(at('2026-11-02T01:00:00Z'))), '2026-11-02T03:00:00.000Z'); // 01:00 GMT: still last night's
  assert.equal(iso(endOfServiceDay(at('2026-11-02T12:00:00Z'))), '2026-11-03T03:00:00.000Z');
});

/** A tiny GTFS zip (stored, not compressed), built for a test. */
function gtfsZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text), n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data); central.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test('timetable: journeys with one change, earliest arrival, no change too tight, nothing beaten', () => {
  const ids = ['ADMTN', 'CHORC', 'DCDRA', 'CNLLY', 'TARA', 'MYNTH'];
  const node = (id: string) => network.nodes[id] as { apiName: string; lat: number; lon: number };
  const stops = 'stop_id,stop_name,stop_lat,stop_lon\n' + ids.map((id) => `${id},${node(id).apiName},${node(id).lat},${node(id).lon}`).join('\n');
  // Trains on Friday 23 Oct 2026 (Irish summer time). Kildare-line trains into Connolly; Maynooth trains out.
  const trips: [string, string, [string, string][]][] = [
    ['k0', 'P099', [['ADMTN', '07:55'], ['CNLLY', '08:30']]], // too late for the 08:33 (3 min): next is 09:03
    ['k1', 'P101', [['ADMTN', '08:00'], ['CHORC', '08:08'], ['DCDRA', '08:22'], ['CNLLY', '08:27'], ['TARA', '08:30']]],
    ['k2', 'P103', [['ADMTN', '08:30'], ['CNLLY', '08:57']]],
    ['kd', 'P105', [['ADMTN', '08:10'], ['MYNTH', '09:10']]], // direct: not a change
    ['m0', 'D199', [['CNLLY', '08:29'], ['MYNTH', '08:58']]], // 2 min after k1 reaches Connolly: too tight
    ['m1', 'D201', [['CNLLY', '08:33'], ['DCDRA', '08:37'], ['MYNTH', '09:05']]],
    ['m2', 'D203', [['CNLLY', '09:03'], ['MYNTH', '09:35']]],
  ];
  const zip = gtfsZip({
    'stops.txt': stops,
    'trips.txt': 'route_id,service_id,trip_id,trip_headsign,trip_short_name\n' + trips.map(([id, code, s]) => `r,ALL,${id},${node(s.at(-1)![0]).apiName},${code}`).join('\n'),
    'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
      + trips.flatMap(([id, , s]) => s.map(([st, hm], k) => `${id},${hm}:00,${hm}:00,${st},${k + 1}`)).join('\n'),
    'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nALL,1,1,1,1,1,1,1,20260101,20261231',
    'calendar_dates.txt': 'service_id,date,exception_type',
  });
  const t = new Timetable(network);
  t.load(zip);
  const js = t.connections('ADMTN', 'MYNTH', at('2026-10-23T06:00:00Z'), at('2026-10-23T09:00:00Z'));
  const clock = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  assert.deepEqual(
    js.map((j) => [j.legs[0].trainCode, j.via, j.legs[1].trainCode, j.changeMins, clock(j.departs), clock(j.arrives)]),
    [
      // k1: the 08:29 leaves Connolly 2 min after it gets in (too tight). The 08:33 comes
      // back out through Drumcondra, which P101 passed on the way in: change there (a longer
      // wait, but no riding into Connolly to come straight back out on the same train).
      ['P101', 'DCDRA', 'D201', 15, '08:00', '09:05'],
      ['P103', 'CNLLY', 'D203', 6, '08:30', '09:35'],
    ],
  );
  // P099 (07:55, arriving 09:35) is beaten by P101 (leaves later, arrives sooner): not shown.
  assert.ok(!js.some((j) => j.legs[0].trainCode === 'P099'));
  const leg = js[0]!.legs[0];
  assert.deepEqual([leg.from, leg.to, leg.date, leg.destination], ['ADMTN', 'DCDRA', '23 Oct 2026', node('TARA').apiName]);
});

test("timetable: a change at the first station you can catch the second train, not further on and back (Clonsilla to Malahide)", () => {
  const ids = ['CLSLA', 'CNLLY', 'TARA', 'PERSE', 'GCDK', 'MHIDE'];
  const node = (id: string) => network.nodes[id] as { apiName: string; lat: number; lon: number };
  const stops = 'stop_id,stop_name,stop_lat,stop_lon\n' + ids.map((id) => `${id},${node(id).apiName},${node(id).lat},${node(id).lon}`).join('\n');
  // A Maynooth-line train into Connolly that carries on to Grand Canal Dock; the Malahide DART
  // passes Grand Canal Dock first, then Connolly ten minutes later.
  const trips: [string, string, [string, string][]][] = [
    ['m', 'P601', [['CLSLA', '22:32'], ['CNLLY', '22:55'], ['TARA', '22:58'], ['PERSE', '23:00'], ['GCDK', '23:03']]],
    ['d', 'E301', [['GCDK', '23:14'], ['PERSE', '23:17'], ['TARA', '23:19'], ['CNLLY', '23:22'], ['MHIDE', '23:57']]],
  ];
  const zip = gtfsZip({
    'stops.txt': stops,
    'trips.txt': 'route_id,service_id,trip_id,trip_headsign,trip_short_name\n' + trips.map(([id, code, s]) => `r,ALL,${id},${node(s.at(-1)![0]).apiName},${code}`).join('\n'),
    'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
      + trips.flatMap(([id, , s]) => s.map(([st, hm], k) => `${id},${hm}:00,${hm}:00,${st},${k + 1}`)).join('\n'),
    'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nALL,1,1,1,1,1,1,1,20260101,20261231',
    'calendar_dates.txt': 'service_id,date,exception_type',
  });
  const t = new Timetable(network);
  t.load(zip);
  const js = t.connections('CLSLA', 'MHIDE', at('2026-11-23T22:00:00Z'), at('2026-11-23T23:00:00Z'));
  assert.equal(js.length, 1);
  assert.equal(js[0]!.via, 'CNLLY');
  assert.equal(js[0]!.changeMins, 27);
});
