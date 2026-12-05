import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCurrentTrainsXml } from './irishRail.ts';
import { applyCallingPattern, MovementsCache, parseMovementsXml, timingFor } from './movements.ts';
import { dublinToIso } from './time.ts';
import { normaliseTrains, StateTracker, stations } from './trains.ts';

const movXml = readFileSync(new URL('../fixtures/movements/E857.xml', import.meta.url), 'utf8');
const trainsXml = readFileSync(new URL('../fixtures/currentTrains.xml', import.meta.url), 'utf8');

test('Irish wall-clock times become correct instants across GMT/IST', () => {
  assert.equal(dublinToIso('03 Oct 2026', '09:36:30'), '2026-10-03T08:36:30.000Z'); // IST
  assert.equal(dublinToIso('15 Jan 2026', '09:36:30'), '2026-01-15T09:36:30.000Z'); // GMT
  assert.equal(dublinToIso('03 Oct 2026', '00:30:00', 1), '2026-10-03T23:30:00.000Z'); // next day
  assert.equal(dublinToIso('03 Oct 2026', '00:00:00'), null);
  assert.equal(dublinToIso('03 Oct 2026', ''), null);
});

test('parses movements with kinds, actuals and network ids', () => {
  const stops = parseMovementsXml(movXml, stations);
  assert.equal(stops.length, 23);
  const [origin, , seapoint, blackrock] = stops;
  assert.equal(origin!.kind, 'origin');
  assert.equal(origin!.scheduledArrival, null);
  assert.equal(seapoint!.actualDeparture, '2026-10-03T08:41:30.000Z');
  assert.equal(seapoint!.stopType, 'C');
  assert.equal(blackrock!.actualArrival, null);
  assert.equal(blackrock!.nodeId, 'BROCK');
  assert.equal(stops.find((s) => s.code === 'DC427')!.kind, 'timing');
  assert.equal(stops.at(-1)!.kind, 'destination');
});

test('timing for the current hop comes from the movements', () => {
  const trains = normaliseTrains(parseCurrentTrainsXml(trainsXml), new StateTracker());
  const e857 = trains.find((t) => t.code === 'E857')!;
  const timing = timingFor(e857, parseMovementsXml(movXml, stations))!;
  assert.equal(timing.departedAt, '2026-10-03T08:41:30.000Z');
  assert.equal(timing.nextScheduledArrival, '2026-10-03T08:39:30.000Z');
  assert.equal(timing.nextExpectedArrival, '2026-10-03T08:43:30.000Z');
});

test('cache dedupes concurrent fetches and serves fresh hits', async () => {
  let calls = 0;
  const cache = new MovementsCache(async () => { calls++; return movXml; }, stations);
  await Promise.all([cache.get('E857', '03 Oct 2026'), cache.get('E857', '03 Oct 2026')]);
  await cache.get('E857', '03 Oct 2026');
  assert.equal(calls, 1);
  await cache.refresh([{ code: 'E857', date: '03 Oct 2026' }]);
  assert.equal(calls, 2);
});

test('times far ahead of schedule are dropped and the stop flagged', () => {
  const xml904 = readFileSync(new URL('../fixtures/movements/A904.xml', import.meta.url), 'utf8');
  const stops = parseMovementsXml(xml904, stations);
  const [cnlly, dcdra] = stops;
  assert.equal(cnlly!.actualDeparture, null); // "departed" 63 min early
  assert.equal(cnlly!.suspect, true);
  assert.equal(dcdra!.expectedArrival, null);
  assert.ok(dcdra!.scheduledArrival);
  assert.ok(stops.every((s) => s.suspect));
  // A normal train keeps its times.
  assert.ok(parseMovementsXml(movXml, stations).every((s) => !s.suspect));
});

test('"Arrived" at a station the train does not call at means it is passing through', () => {
  const xml806 = readFileSync(new URL('../fixtures/movements/D806.xml', import.meta.url), 'utf8');
  const stops = parseMovementsXml(xml806, stations);
  const trains = normaliseTrains(parseCurrentTrainsXml(trainsXml), new StateTracker(), '2026-10-03T08:42:00.000Z');
  const d806 = trains.find((t) => t.code === 'D806')!;
  assert.equal(d806.activity.kind, 'arrived'); // as reported
  applyCallingPattern(d806, stops);
  assert.deepEqual(d806.activity, { kind: 'passed', at: 'Harmonstown', next: 'Howth Junction' });
  assert.equal(d806.position?.moving, true);
  const timing = timingFor(d806, stops)!;
  assert.equal(timing.departedAt, '2026-10-03T08:42:00.000Z'); // when we saw it pass
  assert.equal(timing.nextExpectedArrival, '2026-10-03T08:49:00.000Z');

  // A real stop is left alone.
  const e856 = trains.find((t) => t.code === 'E856')!; // DART "Arrived Harmonstown" — it does call there
  const dartStops = stops.map((s) => (s.nodeId === 'HWTHJ' ? { ...s, nodeId: 'HTOWN' } : s));
  applyCallingPattern(e856, dartStops);
  assert.equal(e856.activity.kind, 'arrived');
});

test('non-stop runs carry passing times for the stations skipped', () => {
  // Express Harmonstown → Howth Junction, running through Raheny and Kilbarrack.
  const T = (hhmm: string) => `2026-10-03T${hhmm}:00.000Z`;
  const row = (order: number, nodeId: string, kind: 'stop' | 'timing', p: Partial<Record<string, string | null>>) => ({
    code: nodeId, name: nodeId, order, kind, nodeId, stopType: null,
    scheduledArrival: null, scheduledDeparture: null, expectedArrival: null, expectedDeparture: null, actualArrival: null, actualDeparture: null,
    ...p,
  });
  const stops = [
    row(1, 'HTOWN', 'stop', { scheduledDeparture: T('08:40'), actualDeparture: T('08:42') }),
    row(2, 'RAHNY', 'timing', { scheduledDeparture: T('08:41'), actualDeparture: T('08:43') }), // reported passing
    row(3, 'KBRCK', 'timing', { scheduledDeparture: T('08:43') }), // not yet: scheduled + lateness
    row(4, 'HWTHJ', 'stop', { scheduledArrival: T('08:45'), expectedArrival: T('08:47') }),
  ] as never[];
  const train = {
    code: 'D999', lateMins: 2, position: { fromId: 'HTOWN', toId: 'HWTHJ', path: ['HTOWN', 'RAHNY', 'KBRCK', 'HWTHJ'], moving: true, since: T('08:42') },
  } as never;
  const timing = timingFor(train, stops)!;
  assert.deepEqual(timing.waypoints, [
    { nodeId: 'RAHNY', at: T('08:43'), actual: true },
    { nodeId: 'KBRCK', at: T('08:45'), actual: false }, // 08:43 + 2 min late into Howth Junction
  ]);

  // Once it's reported passing Raheny, the run restarts there, timed from the actual pass.
  const passed = { ...(train as object), position: { fromId: 'RAHNY', toId: 'HWTHJ', path: ['RAHNY', 'KBRCK', 'HWTHJ'], moving: true, since: T('08:44') } } as never;
  const t2 = timingFor(passed, stops)!;
  assert.equal(t2.departedAt, T('08:43'));
  assert.deepEqual(t2.waypoints!.map((w) => w.nodeId), ['KBRCK']);
});

test('a train Irish Rail stopped reporting is taken off the map once it is well past due', async () => {
  const { retireLostTrain } = await import('./movements.ts');
  // 13:02 in Dublin; the Rosslare train "left Bray" at 11:20 and nothing since.
  const now = Date.parse('2026-10-11T12:02:00Z');
  const stop = (name: string, nodeId: string | null, kind: 'stop' | 'destination', sched: string) => ({
    code: name.slice(0, 5).toUpperCase(), name, order: 0, kind, nodeId, stopType: null, suspect: false,
    scheduledArrival: sched, scheduledDeparture: sched, expectedArrival: null, expectedDeparture: null, actualArrival: null, actualDeparture: null,
  });
  const train = (since: string) => ({
    code: 'A402', date: '11 Oct 2026', issues: [{ kind: 'stale', message: '' }] as { kind: string; message: string }[], lateMins: 2,
    activity: { kind: 'departed', from: 'Bray', next: 'Greystones' },
    position: { fromId: 'BRAY', toId: 'GSTNS', path: ['BRAY', 'GSTNS'], moving: true, since },
  });
  const stops = [stop('Greystones', 'GSTNS', 'stop', '2026-10-11T10:24:00Z'), stop('Rosslare Europort', null, 'destination', '2026-10-11T12:27:00Z')];
  const lost = train('2026-10-11T10:20:00Z');
  assert.equal(retireLostTrain(lost as never, stops as never, now), true);
  assert.equal(lost.position, null);
  assert.deepEqual(lost.issues.map((i) => i.kind), ['lost']);
  assert.match(lost.issues[0]!.message, /since it left Bray at 11:20/);
  // Due at Greystones 10 minutes ago: just running late, left alone.
  const late = train('2026-10-11T11:50:00Z');
  const soon = [stop('Greystones', 'GSTNS', 'stop', '2026-10-11T11:52:00Z')];
  assert.equal(retireLostTrain(late as never, soon as never, now), false);
  // No timetable: only after an hour of silence.
  assert.equal(retireLostTrain(train('2026-10-11T11:30:00Z') as never, null, now), false);
  assert.equal(retireLostTrain(train('2026-10-11T10:30:00Z') as never, null, now), true);
});

test('a position far ahead of the train\'s own timetable is taken off the map', async () => {
  const { rejectImpossiblePosition } = await import('./movements.ts');
  const now = Date.parse('2026-10-05T07:00:00Z'); // 08:00 in Dublin
  const stop = (name: string, nodeId: string | null, kind: 'origin' | 'stop' | 'destination', sched: string) => ({
    code: name.slice(0, 5).toUpperCase(), name, order: 0, kind, nodeId, stopType: null, suspect: false,
    scheduledArrival: sched, scheduledDeparture: sched, expectedArrival: null, expectedDeparture: null, actualArrival: null, actualDeparture: null,
  });
  const train = (activity: object, toId: string) => ({
    code: 'A123', date: '05 Oct 2026', issues: [] as { kind: string; message: string }[], lateMins: 286, activity,
    position: { fromId: 'KSHOG', toId, path: ['KSHOG', toId], moving: true, since: new Date(now).toISOString() },
  });
  // The 07:05 Tralee to Heuston "passing Kishoge" at 08:00: Heuston isn't due until 10:50.
  const tralee = [stop('Tralee', null, 'origin', '2026-10-05T06:05:00Z'), stop('Heuston', 'HSTON', 'destination', '2026-10-05T09:50:00Z')];
  const t = train({ kind: 'passed', at: 'Kishoge', next: 'Heuston' }, 'HSTON');
  assert.equal(rejectImpossiblePosition(t as never, tralee as never, now), true);
  assert.equal(t.position, null);
  assert.equal(t.issues[0]!.kind, 'ahead-of-timetable');
  // A train due at Heuston in 12 minutes is left alone.
  const onTime = [stop('Heuston', 'HSTON', 'destination', '2026-10-05T07:12:00Z')];
  const u = train({ kind: 'passed', at: 'Kishoge', next: 'Heuston' }, 'HSTON');
  assert.equal(rejectImpossiblePosition(u as never, onTime as never, now), false);
  assert.notEqual(u.position, null);
});

test('a location given only by its code is a timing point, not a stop', () => {
  // As with HSTNW (near Heuston) on Phoenix Park Tunnel services: no real name.
  const xml = readFileSync(new URL('../fixtures/movements/A902.xml', import.meta.url), 'utf8')
    .replace('<LocationFullName>Drumcondra</LocationFullName>', '<LocationFullName>DCDRA</LocationFullName>');
  const stops = parseMovementsXml(xml, stations);
  assert.equal(stops.find((s) => s.code === 'DCDRA')!.kind, 'timing');
  assert.equal(stops.find((s) => s.code === 'BBRDG')!.kind, 'stop');
  // A station whose name is its code (Bray, BRAY) is still a stop.
  const bray = parseMovementsXml(
    xml.replace(/BBRDG/g, 'BRAY').replace('<LocationFullName>Broombridge</LocationFullName>', '<LocationFullName>Bray</LocationFullName>'), stations,
  );
  assert.equal(bray.find((s) => s.code === 'BRAY')!.kind, 'stop');
  // Railway places Irish Rail lists like stops, which trains only pass: not stops.
  const named = (name: string) => parseMovementsXml(
    xml.replace(/BBRDG/g, 'XXXXX').replace('<LocationFullName>Broombridge</LocationFullName>', `<LocationFullName>${name}</LocationFullName>`), stations,
  ).find((s) => s.code === 'XXXXX')!.kind;
  for (const place of ['Killarney Check', 'Athlone Midland Yard', 'Cherryville Junction', 'Inchicore Advance Starter']) assert.equal(named(place), 'timing', place);
  // Real stations with "Junction" in the name stay stops.
  for (const place of ['Limerick Junction', 'Manulla Junction', 'Clara']) assert.equal(named(place), 'stop', place);
});

test('places that are not on the map are placed between map stations by the timetable, and pinned when reported', () => {
  // Sligo train, Enfield → Mullingar, passing Killucan (a timing point, not on the map).
  const T = (hhmm: string) => `2026-10-15T${hhmm}:00.000Z`;
  const row = (order: number, name: string, nodeId: string | null, kind: 'stop' | 'timing', p: Partial<Record<string, string | null>>) => ({
    code: name.slice(0, 5).toUpperCase(), name, order, kind, nodeId, stopType: null,
    scheduledArrival: null, scheduledDeparture: null, expectedArrival: null, expectedDeparture: null, actualArrival: null, actualDeparture: null,
    ...p,
  });
  const stops = [
    row(1, 'Enfield', 'ENFLD', 'stop', { scheduledDeparture: T('19:22'), actualDeparture: T('19:29') }),
    row(2, 'Killucan', null, 'timing', { scheduledDeparture: T('19:31') }),
    row(3, 'Mullingar', 'MLGAR', 'stop', { scheduledArrival: T('19:46'), expectedArrival: T('19:53') }),
  ] as never[];
  const train = {
    code: 'A915', lateMins: 7, position: { fromId: 'ENFLD', toId: 'MLGAR', path: ['ENFLD', 'MLGAR'], moving: true, since: T('19:29') },
  } as never;
  // Not reported yet: 9 min into a 24 min run, so 3/8 of the way, at the timetabled time plus the delay.
  assert.deepEqual(timingFor(train, stops)!.waypoints, [{ nodeId: 'ENFLD', next: 'MLGAR', frac: 0.375, at: T('19:38'), actual: false }]);
  // The live feed said "Departed Killucan" at 19:40: that pins it.
  const seen = new Map([['killucan', T('19:40')]]);
  assert.deepEqual(timingFor(train, stops, seen)!.waypoints, [{ nodeId: 'ENFLD', next: 'MLGAR', frac: 0.375, at: T('19:40'), actual: true }]);
});

test('the live feed\'s off-map places are remembered with the time they were first reported', () => {
  const tracker = new StateTracker();
  const raw = (msg: string) => [{ TrainStatus: 'R', TrainLatitude: '0', TrainLongitude: '0', TrainCode: 'A915', TrainDate: '15 Oct 2026', PublicMessage: msg, Direction: 'Northbound' }];
  const head = 'A915\\n19:05 - Dublin Connolly to Sligo (7 mins late)\\n';
  normaliseTrains(raw(head + 'Departed Enfield next stop Mullingar') as never, tracker, '2026-10-15T19:29:30.000Z');
  normaliseTrains(raw(head + 'Departed Killucan next stop Mullingar') as never, tracker, '2026-10-15T19:40:10.000Z');
  normaliseTrains(raw(head + 'Departed Killucan next stop Mullingar') as never, tracker, '2026-10-15T19:40:20.000Z');
  assert.equal(tracker.passedOf('15 Oct 2026|A915')?.get('killucan'), '2026-10-15T19:40:10.000Z');
});

test('off-map places are learned from timetables and used for trains whose own timetable leaves them out', async () => {
  const { PlaceBook } = await import('./places.ts');
  const T = (hhmm: string) => `2026-10-15T${hhmm}:00.000Z`;
  const row = (order: number, name: string, nodeId: string | null, kind: 'stop' | 'timing', p: Partial<Record<string, string | null>>) => ({
    code: name.slice(0, 5).toUpperCase(), name, order, kind, nodeId, stopType: null,
    scheduledArrival: null, scheduledDeparture: null, expectedArrival: null, expectedDeparture: null, actualArrival: null, actualDeparture: null,
    ...p,
  });
  const book = new PlaceBook();
  // A Maynooth train's timetable lists North Strand Junction, 1 min into a 4 min Drumcondra → Connolly run.
  book.learnFromTimetable([
    row(1, 'Drumcondra', 'DCDRA', 'stop', { scheduledDeparture: T('09:00') }),
    row(2, 'North Strand Junction', null, 'timing', { scheduledDeparture: T('09:01') }),
    row(3, 'Dublin Connolly', 'CNLLY', 'stop', { scheduledArrival: T('09:04') }),
  ] as never[]);
  // The opposite direction reads it the same way round (3/4 from Connolly = 1/4 from Drumcondra).
  book.learnFromTimetable([
    row(1, 'Dublin Connolly', 'CNLLY', 'stop', { scheduledDeparture: T('10:00') }),
    row(2, 'North Strand Junction', null, 'timing', { scheduledDeparture: T('10:03') }),
    row(3, 'Drumcondra', 'DCDRA', 'stop', { scheduledArrival: T('10:04') }),
  ] as never[]);
  assert.deepEqual(book.locate('North Strand Junction'), { from: 'CNLLY', to: 'DCDRA', frac: 0.75 });
  book.noteFeed('North Strand Junction');
  assert.equal(book.list()[0]!.feedReports, 1);

  // Another train, whose timetable doesn't list it, is reported passing it.
  const stops = [
    row(1, 'Drumcondra', 'DCDRA', 'stop', { scheduledDeparture: T('11:00'), actualDeparture: T('11:00') }),
    row(2, 'Dublin Connolly', 'CNLLY', 'stop', { scheduledArrival: T('11:04') }),
  ] as never[];
  const train = { code: 'P601', lateMins: 0, position: { fromId: 'DCDRA', toId: 'CNLLY', path: ['DCDRA', 'CNLLY'], moving: true, since: T('11:00') } } as never;
  const seen = new Map([['north strand junction', T('11:02')]]);
  assert.deepEqual(timingFor(train, stops, seen, (n) => book.locate(n))!.waypoints,
    [{ nodeId: 'DCDRA', next: 'CNLLY', frac: 0.25, at: T('11:02'), actual: true }]);
});

test('"no recent update" goes by the timetable: a long hop is not stale until overdue at its next stop', async () => {
  const { judgeStale, STALE_GRACE_MS } = await import('./movements.ts');
  // Sligo line, 8 Nov: left Edgeworthstown 22 min ago (the feed's 20-min rule flags it), due at Longford in 2 min.
  const now = Date.parse('2026-11-08T10:20:00Z');
  const longford = (sched: string, expected: string | null = null) => [{
    code: 'LFORD', name: 'Longford', order: 5, kind: 'stop', nodeId: 'LFORD', stopType: null, suspect: false,
    scheduledArrival: sched, scheduledDeparture: sched, expectedArrival: expected, expectedDeparture: null, actualArrival: null, actualDeparture: null,
  }];
  const train = (lateMins: number | null = 0) => ({
    code: 'A905', issues: [{ kind: 'stale', message: 'No update from Irish Rail for 22 min' }] as { kind: string; message: string }[], lateMins,
    position: { fromId: 'ETOWN', toId: 'LFORD', path: ['ETOWN', 'LFORD'], moving: true, since: '2026-11-08T09:58:00Z' },
  });
  const a = train();
  judgeStale(a as never, longford('2026-11-08T10:22:00Z') as never, now);
  assert.deepEqual(a.issues, [], 'not due yet: not stale');
  // Due 3 min ago, running 4 min late by the feed: still within its time.
  const b = train(4);
  judgeStale(b as never, longford('2026-11-08T10:17:00Z') as never, now);
  assert.deepEqual(b.issues, []);
  // Irish Rail's expected time wins over the timetable.
  const c = train(0);
  judgeStale(c as never, longford('2026-11-08T10:00:00Z', '2026-11-08T10:19:00Z') as never, now);
  assert.deepEqual(c.issues, []);
  // Overdue by more than the grace: stale stays.
  const d = train(0);
  judgeStale(d as never, longford(new Date(now - STALE_GRACE_MS - 60_000).toISOString()) as never, now);
  assert.deepEqual(d.issues.map((i) => i.kind), ['stale']);
});
