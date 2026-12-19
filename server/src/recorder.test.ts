import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Train } from '@tt/shared';
import { parseMovementsXml } from './movements.ts';
import { ARRIVAL_GRACE_MS, TIMETABLE_ONLY_MIN, timetableOnly, dailyStats, hourlyStats, intoCity, irishHour, byStation, isoDate, Recorder, segmentStats, SETTLE_MS, statsOf, VANISHED_MS, type RunStop } from './recorder.ts';
import { stations } from './trains.ts';

const a902 = parseMovementsXml(readFileSync(new URL('../fixtures/movements/A902.xml', import.meta.url), 'utf8'), stations);

const train = (over: Partial<Train> = {}): Train => ({
  code: 'A902', date: '03 Oct 2026', status: 'R', direction: 'Northbound', lat: null, lon: null, service: 'intercity',
  origin: 'Dublin Connolly', destination: 'Sligo', originTime: '09:05', lateMins: 0, reportedLateMins: 0,
  activity: { kind: 'departed', from: 'Drumcondra', next: 'Broombridge' }, reportedActivity: { kind: 'unknown' },
  issues: [], position: null, timing: null, publicMessage: '', ...over,
} as Train);

function setup() {
  const fetched: string[] = [];
  const rec = new Recorder(':memory:', {
    fetchStops: async (code, trainDate) => { fetched.push(`${code} ${trainDate}`); return code === 'A902' ? a902 : null; },
  });
  return { rec, fetched };
}

test('Irish Rail dates become ISO dates', () => {
  assert.equal(isoDate('03 Oct 2026'), '2026-10-03');
  assert.equal(isoDate('1 Nov 2026'), '2026-11-01');
  assert.equal(isoDate('nonsense'), null);
});

test('a finished train is recorded once, stop by stop, after it settles', async () => {
  const { rec, fetched } = setup();
  const t0 = Date.parse('2026-10-03T12:00:00Z');
  rec.observe([train()], t0);
  rec.observe([train({ status: 'T' })], t0 + 60_000);
  // Not yet: its last actual times may still be coming in.
  await rec.drain(t0 + 60_000, 0);
  assert.equal(fetched.length, 0);
  await rec.drain(t0 + 60_000 + SETTLE_MS, 0);
  assert.deepEqual(fetched, ['A902 03 Oct 2026']);

  const [j] = rec.query<{ date: string; code: string; outcome: string; trusted: number; stops: number; destination: string }>('SELECT * FROM journeys');
  assert.deepEqual([j!.date, j!.code, j!.outcome, j!.trusted, j!.destination], ['2026-10-03', 'A902', 'terminated', 1, 'Sligo']);
  assert.equal(j!.stops, a902.length);
  // Connolly: left 30 s late (09:05:00 scheduled, 09:05:30 actual).
  const [cnlly] = rec.query<{ loc_code: string; node_id: string; kind: string; dep_late: number }>("SELECT * FROM stops WHERE seq = 1");
  assert.deepEqual([cnlly!.loc_code, cnlly!.node_id, cnlly!.kind, cnlly!.dep_late], ['CNLLY', 'CNLLY', 'origin', 30]);
  assert.equal(rec.status(t0).journeys, 1);

  // Still in the feed as terminated: not recorded again.
  rec.observe([train({ status: 'T' })], t0 + 10 * 60_000);
  await rec.drain(t0 + 20 * 60_000, 0);
  assert.equal(fetched.length, 1);
  assert.equal(rec.status(t0).following, 0);
});

test('a train that vanishes from the feed is recorded as it stands', async () => {
  const { rec } = setup();
  const t0 = Date.parse('2026-10-03T12:00:00Z');
  rec.observe([train()], t0);
  rec.observe([], t0 + 60_000);
  await rec.drain(t0 + 60_000, 0);
  assert.equal(rec.status(t0).journeys, 0);
  rec.observe([], t0 + VANISHED_MS + 60_000);
  await rec.drain(t0 + VANISHED_MS + 60_000, 0);
  assert.deepEqual(rec.query<{ outcome: string }>('SELECT outcome FROM journeys').map((r) => r.outcome), ['vanished']);
});

test('a train tracked under the wrong code is kept but marked untrusted', async () => {
  const { rec } = setup();
  const t0 = Date.parse('2026-10-03T12:00:00Z');
  rec.observe([train({ issues: [{ kind: 'ahead-of-timetable', message: '' }] })], t0);
  rec.observe([train({ status: 'T' })], t0 + 60_000);
  await rec.drain(t0 + 60_000 + SETTLE_MS, 0);
  const [j] = rec.query<{ trusted: number; issues: string }>('SELECT trusted, issues FROM journeys');
  assert.deepEqual([j!.trusted, j!.issues], [0, 'ahead-of-timetable']);
});

test('trains only ever "expected" are not followed, and missing movements are retried', async () => {
  const { rec, fetched } = setup();
  const t0 = Date.parse('2026-10-03T12:00:00Z');
  rec.observe([train({ code: 'E999', status: 'N' })], t0);
  assert.equal(rec.status(t0).following, 0);
  rec.observe([train({ code: 'E998' })], t0);
  rec.observe([train({ code: 'E998', status: 'T' })], t0 + 1000);
  await rec.drain(t0 + 1000 + SETTLE_MS, 0);
  assert.deepEqual(fetched, ['E998 03 Oct 2026']);
  // No movements yet: still followed, tried again later rather than straight away.
  assert.equal(rec.status(t0).following, 1);
  await rec.drain(t0 + 1000 + SETTLE_MS, 0);
  assert.equal(fetched.length, 1);
  assert.match(rec.status(t0).lastError ?? '', /E998/);
});

test('the stats summary counts trusted trains at their last stop', async () => {
  const { rec } = setup();
  const now = Date.parse('2026-10-04T12:00:00Z');
  const f = (code: string, service: Train['service'], issues: string[] = []) =>
    ({ code, date: '2026-10-03', service, origin: 'Dublin Connolly', destination: 'Sligo', originTime: '09:05', issues: new Set(issues) });
  const stops = (lateSecs: number) => [
    { ...a902[0]!, kind: 'origin' as const },
    { ...a902[a902.length - 1]!, kind: 'destination' as const, order: 99,
      scheduledArrival: '2026-10-03T11:00:00.000Z', actualArrival: new Date(Date.parse('2026-10-03T11:00:00Z') + lateSecs * 1000).toISOString(), suspect: false },
  ];
  rec.save(f('A1', 'intercity'), stops(9 * 60), 'terminated', now); // 9 min: on time for an intercity
  rec.save(f('A2', 'intercity'), stops(14 * 60), 'terminated', now); // 14 min: late
  rec.save(f('A3', 'intercity'), stops(-60), 'terminated', now); // early: counts as 0 late
  rec.save(f('A4', 'intercity', ['ahead-of-timetable']), stops(90 * 60), 'terminated', now); // untrusted: left out
  const s = rec.summary(60, now);
  assert.deepEqual([s.recorded, s.counted], [4, 3]);
  assert.deepEqual(s.excluded, {
    total: 1, untrusted: 1, noArrival: 0,
    byReason: { aheadOfTimetable: 1, beforeSchedule: 0, noArrival: 0 },
    byDestination: [{ destination: 'Sligo', outcome: 'terminated', total: 1, untrusted: 1, noArrival: 0 }],
  });
  assert.equal(s.measuredEarlier, 0);
  assert.equal(s.overall.onTimePct, 66.7);
  assert.equal(s.overall.avgLateMin, 7.7);
  // Late at the end: 0 (early), 9, 14 → typical 9; 1 in 10 at least 14.
  assert.equal(s.overall.medianLateMin, 9);
  assert.equal(s.overall.p90LateMin, 14);
  assert.equal(s.overall.worstLateMin, 14);
  assert.equal(s.byService[0]!.service, 'intercity');
  // Three trains isn't enough to compare a route.
  assert.equal(s.byRoute.length, 0);
  assert.equal(s.bestRoutes.length, 0);
  assert.equal(s.recent.length, 4);
});

test('every figure is given by Irish Rail\'s, Switzerland\'s and Japan\'s rules, at the last stop and at every station', () => {
  const { rec } = setup();
  const now = Date.parse('2026-11-14T12:00:00Z');
  const at = (hhmm: string, lateSecs = 0) => new Date(Date.parse(`2026-11-14T${hhmm}:00Z`) + lateSecs * 1000).toISOString();
  const stop = (order: number, name: string, kind: 'origin' | 'stop' | 'timing' | 'destination', sched: string, lateSecs: number) => ({
    ...a902[0]!, order, name, code: name.slice(0, 5).toUpperCase(), nodeId: null, kind, suspect: false,
    scheduledArrival: kind === 'origin' ? null : at(sched), scheduledDeparture: kind === 'destination' ? null : at(sched),
    actualArrival: kind === 'origin' ? null : at(sched, lateSecs), actualDeparture: kind === 'destination' ? null : at(sched, lateSecs),
  });
  const f = (code: string) => ({ code, date: '2026-11-14', service: 'commuter' as const, origin: 'Maynooth', destination: 'Dublin Connolly', originTime: '08:00', issues: new Set<string>() });
  // Fine all the way in, then 6 min late at the last stop.
  rec.save(f('P701'), [
    stop(1, 'Maynooth', 'origin', '08:00', 0),
    stop(2, 'Leixlip', 'stop', '08:05', 50), // within a minute: on time by every rule
    stop(3, 'Clonsilla', 'stop', '08:12', 150), // 2:30: Irish and Swiss, not Japanese
    stop(4, 'Liffey Junction', 'timing', '08:25', 400), // a timing point: not a station
    stop(5, 'Dublin Connolly', 'destination', '08:35', 360), // 6:00: late by every rule
  ], 'terminated', now);
  const s = rec.summary(60, now);
  // At its last stop the train was late, whoever's rule.
  assert.deepEqual([s.overall.onTimePct, s.overall.swissPct, s.overall.japanPct], [0, 0, 0]);
  // At every station: 3 readings (not Maynooth, not the timing point).
  const st = s.stations.overall;
  assert.deepEqual([st.stops, st.trains], [3, 1]);
  assert.deepEqual([st.onTimePct, st.swissPct, st.japanPct], [66.7, 66.7, 33.3]);
  assert.deepEqual(s.stations.byService.map((r) => [r.service, r.stops]), [['commuter', 3]]);
  assert.deepEqual(s.onTimeRules, { irish: { dartCommuterMin: 5, intercityMin: 10 }, swiss: { underMin: 3 }, japan: { withinMin: 1 }, eu: { withinMin: 5 } });
});

test('delay is put down to the stretch between stations, or the station, where it was gained', () => {
  const st = (name: string, arrLate: number | null, depLate: number | null): RunStop => ({ name, node: name.slice(0, 4).toUpperCase(), arrLate, depLate });
  const runs: RunStop[][] = [
    // Leaves Kildare 1 min late (stood 30 s too long), then loses 2 min to Heuston.
    [st('Portlaoise', null, 0), st('Kildare', 30, 60), st('Dublin Heuston', 180, null)],
    // Reaches Kildare 3 min early and leaves 1 min late: only the minute counts. Then loses 4 min.
    [st('Portlaoise', null, 0), st('Kildare', -180, 60), st('Dublin Heuston', 300, null)],
    // No time at Kildare: Portlaoise to Heuston isn't a stretch (no joining across a gap).
    [st('Portlaoise', null, 0), st('Kildare', null, null), st('Dublin Heuston', 600, null)],
  ];
  const s = segmentStats(runs, 2);
  // Kildare → Heuston: gains 2 and 4 min → 6 min lost in all, 3 a train.
  // Portlaoise → Kildare, leaving to leaving: 1 min each, the early arrival making no difference.
  assert.deepEqual(s.worst.map((x) => [x.from, x.to, x.trains, x.lostMin, x.avgGainMin]), [
    ['Kildare', 'Dublin Heuston', 2, 6, 3],
    ['Portlaoise', 'Kildare', 2, 2, 1],
  ]);
  assert.equal(s.worst[0]!.lostSharePct, 100);
  assert.deepEqual([s.worst[0]!.fromNode, s.worst[0]!.toNode], ['KILD', 'DUBL']);
  // Standing at Kildare: 30 s, and 60 s from when it was due (not from its early arrival).
  assert.deepEqual(s.dwell.map((d) => [d.station, d.trains, d.avgGainMin]), [['Kildare', 2, 0.8]]);
  assert.deepEqual(s.recovery, []);
  // Too few trains: nothing compared.
  assert.equal(segmentStats(runs).worst.length, 0);
});

test('with no arrival at the last stop, lateness is measured at the last station with a time (into Heuston, 3 Nov)', () => {
  // 3 Nov: 254 of 300 excluded trains had no final arrival, mostly vanished trains
  // into Heuston (A801, P205, A201, A203). Count them where they were last timed, and say where.
  const { rec } = setup();
  const now = Date.parse('2026-11-03T20:00:00Z');
  const at = (hhmm: string, lateSecs = 0) => new Date(Date.parse(`2026-11-03T${hhmm}:00Z`) + lateSecs * 1000).toISOString();
  const stop = (order: number, name: string, kind: 'origin' | 'stop' | 'timing' | 'destination', sched: string, lateSecs: number | null, suspect = false) => ({
    ...a902[0]!, order, name, code: name.slice(0, 5).toUpperCase(), nodeId: null, kind, suspect,
    scheduledArrival: kind === 'origin' ? null : at(sched), scheduledDeparture: kind === 'destination' ? null : at(sched),
    actualArrival: kind === 'origin' || lateSecs == null ? null : at(sched, lateSecs),
    actualDeparture: kind === 'destination' || lateSecs == null ? null : at(sched, lateSecs),
  });
  const f = (code: string, destination: string, service: Train['service'] = 'intercity') =>
    ({ code, date: '2026-11-03', service, origin: 'Portlaoise', destination, originTime: '07:00', issues: new Set<string>() });
  // A801: timed at Kildare (7 min late), then a timing point, then nothing at Heuston.
  rec.save(f('A801', 'Dublin Heuston'), [
    stop(1, 'Portlaoise', 'origin', '07:00', 60),
    stop(2, 'Kildare', 'stop', '07:25', 7 * 60),
    stop(3, 'Inchicore Advance Starter', 'timing', '07:50', 9 * 60),
    stop(4, 'Dublin Heuston', 'destination', '07:55', null),
  ], 'vanished', now);
  // P205: only ever timed leaving its first station: nothing to go on.
  rec.save(f('P205', 'Dublin Heuston', 'commuter'), [stop(1, 'Portlaoise', 'origin', '07:10', 0), stop(2, 'Dublin Heuston', 'destination', '08:20', null)], 'vanished', now);
  // A suspect time at the last stop is skipped for the one before it.
  rec.save(f('A203', 'Dublin Heuston'), [
    stop(1, 'Portlaoise', 'origin', '09:00', 0), stop(2, 'Kildare', 'stop', '09:25', 3 * 60), stop(3, 'Dublin Heuston', 'destination', '09:55', -40 * 60, true),
  ], 'terminated', now);
  // A train with a real arrival is measured there as before.
  rec.save(f('A205', 'Dublin Heuston'), [stop(1, 'Portlaoise', 'origin', '10:00', 0), stop(2, 'Dublin Heuston', 'destination', '10:55', 2 * 60)], 'terminated', now);

  const s = rec.summary(60, now);
  assert.deepEqual([s.recorded, s.counted, s.measuredEarlier], [4, 3, 2]);
  assert.deepEqual(s.excluded, {
    total: 1, untrusted: 0, noArrival: 1,
    byReason: { aheadOfTimetable: 0, beforeSchedule: 0, noArrival: 1 },
    byDestination: [{ destination: 'Dublin Heuston', outcome: 'vanished', total: 1, untrusted: 0, noArrival: 1 }],
  });
  const recent = new Map(s.recent.map((r) => [r.code, r]));
  assert.deepEqual([recent.get('A801')!.lateMin, recent.get('A801')!.measuredAt], [7, 'Kildare']);
  assert.deepEqual([recent.get('A203')!.lateMin, recent.get('A203')!.measuredAt], [3, 'Kildare']);
  assert.deepEqual([recent.get('A205')!.lateMin, recent.get('A205')!.measuredAt], [2, null]);
  assert.deepEqual([recent.get('P205')!.lateMin, recent.get('P205')!.measuredAt], [null, null]);
});

// 7 Nov stats: rows built like the real ones (seconds on readings, whole minutes on Irish Rail's estimates).
function nov7() {
  const { rec } = setup();
  const now = Date.parse('2026-11-07T18:00:00Z');
  const at = (hhmm: string, secs = 0) => new Date(Date.parse(`2026-11-07T${hhmm}:00Z`) + secs * 1000).toISOString();
  const stop = (order: number, name: string, kind: 'origin' | 'stop' | 'destination', sched: string, actualSecs: number | null, suspect = false) => ({
    ...a902[0]!, order, name, code: name.slice(0, 5).toUpperCase(), nodeId: null, kind, suspect,
    scheduledArrival: kind === 'origin' ? null : at(sched), scheduledDeparture: kind === 'destination' ? null : at(sched),
    actualArrival: kind === 'origin' || actualSecs == null ? null : at(sched, actualSecs),
    actualDeparture: kind === 'destination' || actualSecs == null ? null : at(sched, actualSecs),
  });
  const f = (code: string, origin: string, destination: string | null, issues: string[] = [], service: Train['service'] = 'intercity') =>
    ({ code, date: '2026-11-07', service, origin, destination, originTime: '09:20', issues: new Set(issues) });
  return { rec, now, stop, f };
}

test('a vanished train\'s whole-minute arrival is an estimate: measured at its last timed station instead (P209, 7 Nov)', () => {
  const { rec, now, stop, f } = nov7();
  // P209 Portlaoise → Heuston: real readings to Kildare (+2:17), then "arrived" Heuston exactly 5:00 early.
  rec.save(f('P209', 'Portlaoise', 'Dublin Heuston', [], 'commuter'), [
    stop(1, 'Portlaoise', 'origin', '09:20', 34), stop(2, 'Kildare', 'stop', '09:45', 137), stop(3, 'Dublin Heuston', 'destination', '10:30', -300),
  ], 'vanished', now);
  // A terminated train can arrive on the minute: that's a reading, kept.
  rec.save(f('A117', 'Belfast', 'Dublin Connolly'), [
    stop(1, 'Belfast', 'origin', '14:00', 12), stop(2, 'Drogheda', 'stop', '15:40', 75), stop(3, 'Dublin Connolly', 'destination', '16:10', 60),
  ], 'terminated', now);
  // A vanished train with no readings before (all whole minutes): nothing to compare, kept.
  rec.save(f('A505', 'Waterford', 'Dublin Heuston'), [
    stop(1, 'Waterford', 'origin', '06:50', 0), stop(2, 'Dublin Heuston', 'destination', '09:30', -300),
  ], 'vanished', now);
  const s = rec.summary(60, now);
  assert.equal(s.estimatedArrivals, 1);
  const r = new Map(s.recent.map((x) => [x.code, x]));
  assert.deepEqual([r.get('P209')!.lateMin, r.get('P209')!.measuredAt], [2.3, 'Kildare']);
  assert.deepEqual([r.get('A117')!.lateMin, r.get('A117')!.measuredAt], [1, null]);
  assert.deepEqual([r.get('A505')!.lateMin, r.get('A505')!.measuredAt], [-5, null]);
});

test('"before-schedule" trains count when their times hold up; "ahead-of-timetable" ones never do (A706, A502, 7 Nov)', () => {
  const { rec, now, stop, f } = nov7();
  const good = (late: number) => [stop(1, 'Dublin Heuston', 'origin', '09:25', 20), stop(2, 'Athlone', 'stop', '10:50', late), stop(3, 'Galway', 'destination', '11:55', late + 30)];
  rec.save(f('A706', 'Dublin Heuston', 'Galway', ['before-schedule']), good(95), 'terminated', now); // empty train moved early; the run itself fine
  rec.save(f('A502', 'Dublin Heuston', 'Waterford', ['before-schedule']), [
    stop(1, 'Dublin Heuston', 'origin', '07:20', 30), stop(2, 'Kildare', 'stop', '07:50', 60), stop(3, 'Waterford', 'destination', '09:30', 40, true),
  ], 'terminated', now); // a suspect stop: still excluded
  rec.save(f('A303', 'Tralee', 'Dublin Heuston', ['before-schedule']), [
    stop(1, 'Tralee', 'origin', '07:05', -300), stop(2, 'Dublin Heuston', 'destination', '10:30', 45),
  ], 'terminated', now); // "left" 5 min early: the times are another run's
  rec.save(f('A707', 'Galway', 'Dublin Heuston', ['ahead-of-timetable']), good(60), 'terminated', now);
  // Out of order: arrives at the second stop before leaving the first.
  rec.save(f('A705', 'Galway', 'Dublin Heuston', ['before-schedule']), [
    stop(1, 'Galway', 'origin', '06:25', 30), stop(2, 'Athlone', 'stop', '06:20', 0), stop(3, 'Dublin Heuston', 'destination', '08:55', 60),
  ], 'terminated', now);
  const s = rec.summary(60, now);
  assert.equal(s.trustedByTimes, 1);
  assert.equal(s.counted, 1);
  assert.deepEqual(s.excluded.byReason, { aheadOfTimetable: 1, beforeSchedule: 3, noArrival: 0 });
});

test('on time is Irish Rail\'s: within 5 min (DART, commuter) or 10 (intercity); the minute after is a near miss', () => {
  const { rec, now, stop, f } = nov7();
  const run = (late: number) => [stop(1, 'Bray', 'origin', '15:00', 10), stop(2, 'Howth', 'destination', '16:10', late)];
  rec.save(f('E1', 'Bray', 'Howth', [], 'dart'), run(300), 'terminated', now); // 5:00: on time
  rec.save(f('E2', 'Bray', 'Howth', [], 'dart'), run(359), 'terminated', now); // 5:59: late, near miss
  rec.save(f('E3', 'Bray', 'Howth', [], 'dart'), run(360), 'terminated', now); // 6:00: late
  rec.save(f('A1', 'Sligo', 'Dublin Connolly'), run(659), 'terminated', now); // 10:59 intercity: near miss
  const s = rec.summary(60, now);
  assert.deepEqual(s.onTimeRule, { dartCommuterMin: 5, intercityMin: 10 });
  const dart = s.byService.find((x) => x.service === 'dart')!;
  assert.deepEqual([dart.onTimePct, dart.nearMiss], [33.3, 1]);
  assert.equal(s.overall.nearMiss, 2);
});

test('a journey with no destination in its message takes its last stop\'s', () => {
  const { rec, now, stop, f } = nov7();
  rec.save(f('A441', 'Limerick', null), [stop(1, 'Limerick', 'origin', '15:55', 0), stop(2, 'Limerick Junction', 'destination', '16:20', 130)], 'terminated', now);
  assert.equal(rec.summary(60, now).recent[0]!.destination, 'Limerick Junction');
  // Rows saved before this fix (destination null in the table) get it at query time too.
  rec.query("UPDATE journeys SET destination = NULL");
  assert.equal(rec.summary(60, now).recent[0]!.destination, 'Limerick Junction');
});

test('a train that drops out of the feed early waits until it should have arrived, across a restart', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'rec-'));
  const t0 = Date.parse('2026-10-03T09:00:00Z');
  // Due in Sligo three hours from now; Irish Rail has no arrival for it yet.
  const due = new Date(t0 + 3 * 3600_000).toISOString();
  let arrived: string | null = null;
  const stops = () => a902.map((st, i) => (i === a902.length - 1 ? { ...st, scheduledArrival: due, expectedArrival: null, actualArrival: arrived } : st));
  const fetched: string[] = [];
  const deps = { fetchStops: async (code: string) => { fetched.push(code); return stops(); } };
  try {
    let rec = new Recorder(join(dir, 't.db'), deps);
    rec.observe([train()], t0);
    rec.observe([], t0 + VANISHED_MS + 60_000);
    await rec.drain(t0 + VANISHED_MS + 60_000, 0);
    // Not saved yet: it's waiting until it should have arrived.
    assert.equal(rec.status(t0).journeys, 0);
    assert.equal(rec.summary(60, t0).pending, 1);
    rec.close();
    // A deploy restarts the server: the waiting train is remembered.
    rec = new Recorder(join(dir, 't.db'), deps);
    await rec.drain(t0 + 2 * 3600_000, 0); // not due yet
    assert.equal(fetched.length, 1);
    arrived = new Date(t0 + 3 * 3600_000 + 7 * 60_000).toISOString(); // Irish Rail filled it in: 7 min late
    await rec.drain(t0 + 3 * 3600_000 + ARRIVAL_GRACE_MS + 60_000, 0);
    const [j] = rec.query<{ outcome: string; late: number }>(`SELECT j.outcome, s.arr_late AS late FROM journeys j
      JOIN stops s ON s.date = j.date AND s.code = j.code AND s.kind = 'destination'`);
    assert.deepEqual([j!.outcome, j!.late], ['vanished', 7 * 60]);
    assert.equal(rec.summary(60, t0).pending, 0);
    rec.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vanished trains saved before they could have arrived are looked at again', async () => {
  const { rec } = setup();
  const t0 = Date.parse('2026-10-03T09:00:00Z');
  // Saved as vanished with no arrival, an hour before it was due.
  const end = { ...a902.at(-1)!, kind: 'destination' as const, scheduledArrival: new Date(t0 + 3600_000).toISOString(), actualArrival: null };
  rec.save({ code: 'A902', date: '2026-10-03', service: 'intercity', origin: 'Dublin Connolly', destination: 'Sligo', originTime: '09:05', issues: new Set() },
    [a902[0]!, end], 'vanished', t0);
  assert.equal(rec.recheckVanished(t0 + 60_000), 1);
  assert.equal(rec.status(t0).following, 1);
});

test('statsOf copes with hundreds of thousands of rows (Math.max(...rows) overflowed the stack on 22 Nov)', () => {
  const rows = Array.from({ length: 300_000 }, (_, i) => ({ service: 'dart', late: i === 1234 ? 1800 : i % 400 }));
  const r = statsOf(rows);
  assert.equal(r.trains, 300_000);
  assert.equal(r.worstLateMin, 30);
});

test('daily punctuality, by service and for all trains, by each rule (for the status-page strips)', () => {
  const rows = [
    { date: '2026-11-24', service: 'dart', late: 30 }, // on time by every rule
    { date: '2026-11-24', service: 'dart', late: 400 }, // late by every rule
    { date: '2026-11-24', service: 'intercity', late: 500 }, // Irish: on time (10 min); Swiss and Japanese: late
    { date: '2026-11-25', service: 'dart', late: 120 }, // Irish and Swiss on time; Japanese late
  ];
  const d = dailyStats(rows);
  const row = (date: string, service: string) => d.find((x) => x.date === date && x.service === service)!;
  assert.deepEqual(d.map((x) => `${x.date} ${x.service}`), ['2026-11-24 all', '2026-11-24 dart', '2026-11-24 intercity', '2026-11-25 all', '2026-11-25 dart']);
  assert.deepEqual(row('2026-11-24', 'all'), { date: '2026-11-24', service: 'all', trains: 3, onTimePct: 66.7, swissPct: 33.3, japanPct: 33.3, euPct: 33.3 });
  assert.deepEqual(row('2026-11-24', 'intercity'), { date: '2026-11-24', service: 'intercity', trains: 1, onTimePct: 100, swissPct: 0, japanPct: 0, euPct: 0 });
  assert.deepEqual(row('2026-11-25', 'dart'), { date: '2026-11-25', service: 'dart', trains: 1, onTimePct: 100, swissPct: 100, japanPct: 0, euPct: 100 });
});

test('daily punctuality at every stop counts trains and station arrivals separately', () => {
  const d = dailyStats([
    { date: '2026-11-24', service: 'dart', late: 30, key: 'E101' },
    { date: '2026-11-24', service: 'dart', late: 400, key: 'E101' },
    { date: '2026-11-24', service: 'dart', late: 60, key: 'E102' },
  ]);
  assert.deepEqual(d.find((x) => x.service === 'all'), { date: '2026-11-24', service: 'all', trains: 2, stops: 3, onTimePct: 66.7, swissPct: 66.7, japanPct: 66.7, euPct: 66.7 });
});

test('into the city: each train\'s first city-centre arrival, by origin, skipping trains that start in the city', () => {
  const rows: Parameters<typeof intoCity>[0] = [];
  for (let i = 0; i < 30; i++) {
    const key = `d|M${i}`;
    rows.push({ origin: 'Maynooth', service: 'commuter', seq: 5, name: 'Drumcondra', key, late: 900 });
    rows.push({ origin: 'Maynooth', service: 'commuter', seq: 8, name: 'Dublin Connolly', key, late: i < 15 ? 60 : 400 });
    rows.push({ origin: 'Maynooth', service: 'commuter', seq: 9, name: 'Tara Street', key, late: 999 });
    rows.push({ origin: 'Dublin Connolly', service: 'dart', seq: 2, name: 'Tara Street', key: `d|E${i}`, late: 0 });
  }
  rows.push({ origin: 'Howth', service: 'dart', seq: 9, name: 'Dublin Connolly', key: 'd|H1', late: 0 }); // too few
  const out = intoCity(rows);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.origin, 'Maynooth');
  assert.equal(out[0]!.arrives, 'Dublin Connolly');
  assert.equal(out[0]!.trains, 30);
  assert.equal(out[0]!.onTimePct, 50);
});

test('worst stations: arrivals grouped by station, enough of them, least punctual first', () => {
  const rows: Parameters<typeof byStation>[0] = [];
  for (let i = 0; i < 4; i++) {
    rows.push({ name: 'Connolly', service: 'dart', late: i < 2 ? 0 : 600, key: `c${i}` });
    rows.push({ name: 'Bray', service: 'dart', late: 0, key: `b${i}` });
  }
  rows.push({ name: 'Lisburn', service: 'intercity', late: 9999, key: 'x' }); // too few
  const out = byStation(rows, 4);
  assert.deepEqual(out.map((r) => [r.station, r.onTimePct, r.stops]), [['Connolly', 50, 4], ['Bray', 100, 4]]);
});

test('stations saved as timing points because their name is their code are repaired once', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const path = join(mkdtempSync(join(tmpdir(), 'rec-')), 'trains.db');
  new Recorder(path, { fetchStops: async () => null }); // creates the tables
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version = 0');
  const add = db.prepare(`INSERT INTO stops (date, code, seq, loc_code, name, node_id, kind, sched_arr, sched_dep, act_arr, act_dep, arr_late, dep_late, suspect)
    VALUES ('2026-11-30', 'E220', ?, ?, ?, ?, 'timing', ?, ?, NULL, NULL, NULL, NULL, 0)`);
  add.run(1, 'BRAY', 'Bray', 'BRAY', 100, 160); // called at Bray: repaired
  add.run(2, 'BRAY', 'Bray', 'BRAY', null, 200); // passed Bray: left alone
  add.run(3, 'HSTNW', 'HSTNW', null, 300, 360); // a real code-only place: left alone
  db.close();
  const rec = new Recorder(path, { fetchStops: async () => null });
  const kinds = rec.query<{ seq: number; kind: string }>('SELECT seq, kind FROM stops ORDER BY seq').map((r) => `${r.seq} ${r.kind}`);
  assert.deepEqual(kinds, ['1 stop', '2 timing', '3 timing']);
});

test('the hour an arrival was due is Irish time: UTC in winter, UTC+1 in summer', () => {
  assert.equal(irishHour(Date.UTC(2026, 11, 19, 8, 30) / 1000), 8); // 19 Dec, 08:30 UTC = 08:30 in Dublin
  assert.equal(irishHour(Date.UTC(2026, 6, 1, 8, 30) / 1000), 9); // 1 Jul, 08:30 UTC = 09:30 in Dublin
  assert.equal(irishHour(Date.UTC(2026, 6, 1, 23, 15) / 1000), 0); // just after midnight in Dublin
});

test('punctuality by hour counts station arrivals by the hour they were due, by each rule', () => {
  const h = hourlyStats([
    { hour: 8, service: 'dart', late: 30 },
    { hour: 8, service: 'dart', late: 400 },
    { hour: 8, service: 'intercity', late: 500 },
    { hour: 17, service: 'commuter', late: 0 },
    { hour: null, service: 'dart', late: 0 },
  ]);
  assert.deepEqual(h, [
    { hour: 8, stops: 3, onTimePct: 66.7, swissPct: 33.3, japanPct: 33.3, euPct: 33.3 },
    { hour: 17, stops: 1, onTimePct: 100, swissPct: 100, japanPct: 100, euPct: 100 },
  ]);
});

test('stops where the feed only repeats the timetable: listed lines, and routes exactly on time too often at a station', () => {
  const c = (name: string, origin: string, destination: string, n: number, zero: number) => ({ name, origin, destination, n, zero });
  assert.deepEqual(timetableOnly([
    c('Carrick-on-Suir', 'Waterford', 'Limerick Junction', 3, 0),        // listed (Limerick Junction - Waterford), however it's spelt
    c('Killarney', 'Tralee', 'Mallow', 50, 50),                           // listed
    c('Athlone', 'Westport', 'Dublin Heuston', 136, 130),                 // off the Westport line: the timetable again
    c('Athlone', 'Galway', 'Dublin Heuston', 600, 30),                    // the Galway trains there are real readings
    c('Kildare', 'Cork', 'Dublin Heuston', 1782, 120),                    // real: on 0 s now and then
    c('Mallow', 'Tralee', 'Mallow', TIMETABLE_ONLY_MIN - 1, TIMETABLE_ONLY_MIN - 1), // too few to tell
  ]), {
    names: ['Carrick-on-Suir', 'Killarney'],
    pairs: ['Athlone|Westport|Dublin Heuston'],
    stations: ['Athlone', 'Carrick-on-Suir', 'Killarney'],
  });
});

test('timetable-only stops are left out of every figure; a train is measured at its last real stop instead', () => {
  const { rec } = setup();
  const now = Date.parse('2026-11-03T20:00:00Z');
  const at = (hhmm: string, lateSecs = 0) => new Date(Date.parse(`2026-11-03T${hhmm}:00Z`) + lateSecs * 1000).toISOString();
  const stop = (order: number, name: string, kind: 'origin' | 'stop' | 'destination', sched: string, lateSecs: number | null) => ({
    ...a902[0]!, order, name, code: name.slice(0, 5).toUpperCase(), nodeId: null, kind, suspect: false,
    scheduledArrival: kind === 'origin' ? null : at(sched), scheduledDeparture: kind === 'destination' ? null : at(sched),
    actualArrival: kind === 'origin' || lateSecs == null ? null : at(sched, lateSecs),
    actualDeparture: kind === 'destination' || lateSecs == null ? null : at(sched, lateSecs),
  });
  const f = (code: string) => ({ code, date: '2026-11-03', service: 'intercity' as const, origin: 'Dublin Heuston', destination: 'Tralee', originTime: '07:00', issues: new Set<string>() });
  // 12 min late at Mallow, then "on time" at Killarney and Tralee: the timetable again.
  rec.save(f('A301'), [
    stop(1, 'Dublin Heuston', 'origin', '07:00', 30),
    stop(2, 'Mallow', 'stop', '09:30', 12 * 60 + 18),
    stop(3, 'Killarney', 'stop', '10:20', 0),
    stop(4, 'Tralee', 'destination', '10:55', 0),
  ], 'terminated', now);

  const s = rec.summary(60, now);
  assert.deepEqual(s.timetableOnly, ['Killarney', 'Tralee']);
  assert.equal(s.timetableOnlyRoutes, 0);
  assert.equal(s.counted, 1);
  // Measured at Mallow, 12.3 min late: late by Irish Rail's 10 minutes, not on time at Tralee.
  assert.equal(s.overall.onTimePct, 0);
  assert.deepEqual(s.byStation.map((x) => x.station).filter((x) => x === 'Killarney' || x === 'Tralee'), []);
  assert.equal(s.stations.overall.stops, 1);
});

test('the busy stretches are ranked by time lost per train, so quiet stretches and big totals from traffic alone don\'t lead', () => {
  const run = (aToB: number, bToC: number): RunStop[] => [
    { name: 'A', node: 'A', arrLate: null, depLate: 0 },
    { name: 'B', node: 'B', arrLate: aToB, depLate: aToB },
    { name: 'C', node: 'C', arrLate: aToB + bToC, depLate: null },
  ];
  // A→B: 10 trains each losing 3 min. B→C: 10 trains each losing 1 min.
  const runs = Array.from({ length: 10 }, () => run(180, 60));
  // A quiet stretch D→E: 2 trains losing 10 min each.
  runs.push(...Array.from({ length: 2 }, (): RunStop[] => [
    { name: 'D', node: 'D', arrLate: null, depLate: 0 }, { name: 'E', node: 'E', arrLate: 600, depLate: null },
  ]));
  const s = segmentStats(runs, 2, 5);
  assert.equal(s.worstAverage[0]!.from, 'D');
  assert.deepEqual(s.busyWorstAverage.map((x) => `${x.from}→${x.to} ${x.avgGainMin}`), ['A→B 3', 'B→C 1']);
  assert.equal(s.busyTrains, 5);
});
