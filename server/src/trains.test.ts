import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCurrentTrainsXml } from './irishRail.ts';
import { parsePublicMessage } from './message.ts';
import { normaliseTrains, SANITY, StateTracker } from './trains.ts';

const xml = readFileSync(new URL('../fixtures/currentTrains.xml', import.meta.url), 'utf8');

test('parses the XML snapshot', () => {
  const raw = parseCurrentTrainsXml(xml);
  assert.equal(raw.length, 51);
  assert.equal(raw[1]!.TrainCode, 'E956');
});

test('parses each PublicMessage shape', () => {
  assert.deepEqual(parsePublicMessage('E956\\nDun Laoghaire to Howth\\nExpected Departure 09:48'), {
    origin: 'Dun Laoghaire', destination: 'Howth', originTime: null, lateMins: null,
    activity: { kind: 'expected', at: 'Dun Laoghaire', departureTime: '09:48' },
  });
  const r = parsePublicMessage('E857\\n09:33 - Dun Laoghaire to Malahide (4 mins late)\\nDeparted Seapoint next stop Blackrock');
  assert.equal(r.originTime, '09:33');
  assert.equal(r.lateMins, 4);
  assert.deepEqual(r.activity, { kind: 'departed', from: 'Seapoint', next: 'Blackrock' });
  const early = parsePublicMessage('B201\\n08:40 - Cork to Dublin Heuston (-10 mins late)\\nArrived LJ895 next stop Limerick Junction');
  assert.equal(early.lateMins, -10);
  assert.equal(early.destination, 'Dublin Heuston');
  const t = parsePublicMessage('E409\\n08:46 - Howth to Dun Laoghaire(2 mins late)\\nTERMINATED Dun Laoghaire at 09:41');
  assert.equal(t.destination, 'Dun Laoghaire');
  assert.equal(t.lateMins, 2);
  assert.deepEqual(t.activity, { kind: 'terminated', at: 'Dun Laoghaire', time: '09:41' });
});

test('places Dublin-area trains on the schematic and drops the rest', () => {
  const trains = normaliseTrains(parseCurrentTrainsXml(xml), new StateTracker(), '2026-10-03T08:40:00Z');
  const byCode = new Map(trains.map((t) => [t.code, t]));

  assert.deepEqual(byCode.get('E857')!.position?.path, ['SEAPT', 'BROCK']);
  assert.equal(byCode.get('E857')!.position?.moving, true);
  assert.deepEqual(byCode.get('P207')!.position?.path, ['CHORC', 'J_ISL', 'HSTON']);
  assert.equal(byCode.get('E856')!.position?.moving, false); // "Arrived" = dwelling
  assert.equal(byCode.get('A507')!.position?.path.at(-1), 'HSTON'); // express Kildare → Heuston
  assert.equal(byCode.get('E956')!.position?.fromId, 'DLERY'); // not yet departed
  assert.equal(byCode.get('A202')!.position, null); // Cork: off-map
  assert.deepEqual(byCode.get('A106')!.position?.path, ['DGHDA', 'DDALK']); // Drogheda → Dundalk, now on the map

  const onMap = trains.filter((t) => t.position).length;
  assert.ok(onMap >= 25, `only ${onMap} trains placed`);
});

test('state tracker keeps the original timestamp while state is unchanged', () => {
  const tr = new StateTracker();
  const raw = parseCurrentTrainsXml(xml);
  normaliseTrains(raw, tr, '2026-10-03T08:40:00Z');
  const again = normaliseTrains(raw, tr, '2026-10-03T08:40:15Z');
  assert.equal(again.find((t) => t.code === 'E857')!.position?.since, '2026-10-03T08:40:00Z');
});

const FIXTURE_CLOCK = Date.parse('2026-10-03T09:42:00+01:00');

test('a train "running" before its scheduled origin departure is treated as waiting at origin', () => {
  const trains = normaliseTrains(parseCurrentTrainsXml(xml), new StateTracker(), new Date(FIXTURE_CLOCK).toISOString(), FIXTURE_CLOCK);
  const a904 = trains.find((t) => t.code === 'A904')!;
  assert.deepEqual(a904.issues.map((i) => i.kind), ['before-schedule']);
  assert.deepEqual(a904.activity, { kind: 'expected', at: 'Dublin Connolly', departureTime: '10:45' });
  assert.equal(a904.reportedActivity.kind, 'departed');
  assert.equal(a904.lateMins, null);
  assert.equal(a904.reportedLateMins, -63);
  // Over an hour before it leaves, so not on the map yet…
  assert.equal(a904.position, null);
  // …but shown waiting at Connolly once it's within half an hour of leaving.
  const later = FIXTURE_CLOCK + 40 * 60_000; // 10:22, 23 min before
  const soon = normaliseTrains(parseCurrentTrainsXml(xml), new StateTracker(), new Date(later).toISOString(), later).find((t) => t.code === 'A904')!;
  assert.equal(soon.position?.fromId, 'CNLLY');
  assert.equal(soon.position?.moving, false);
  // Genuine trains are untouched.
  const e857 = trains.find((t) => t.code === 'E857')!;
  assert.deepEqual(e857.issues, []);
  assert.equal(e857.lateMins, 4);
});

test('implausibly early lateness is ignored but kept as reported', () => {
  const msg = 'P999\\n09:30 - Maynooth to Dublin Connolly (-25 mins late)\\nDeparted Ashtown next stop Pelletstown';
  const raw = [{ TrainStatus: 'R', TrainLatitude: '0', TrainLongitude: '0', TrainCode: 'P999', TrainDate: '03 Oct 2026', PublicMessage: msg, Direction: 'Southbound' }];
  const [t] = normaliseTrains(raw, new StateTracker(), new Date(FIXTURE_CLOCK).toISOString(), FIXTURE_CLOCK);
  assert.deepEqual(t!.issues.map((i) => i.kind), ['implausible-early']);
  assert.equal(t!.lateMins, null);
  assert.equal(t!.reportedLateMins, -25);
});

test('a train stuck on the same "departed X" report is flagged stale', () => {
  const tracker = new StateTracker();
  const raw = parseCurrentTrainsXml(xml);
  const t0 = FIXTURE_CLOCK;
  normaliseTrains(raw, tracker, new Date(t0).toISOString(), t0);
  const later = t0 + SANITY.staleMs + 60_000;
  const e857 = normaliseTrains(raw, tracker, new Date(later).toISOString(), t0).find((t) => t.code === 'E857')!;
  assert.deepEqual(e857.issues.map((i) => i.kind), ['stale']);
});

test('trains not started yet show only at their own first station, and only shortly before leaving', () => {
  const now = '2026-10-05T06:50:00Z'; // 07:50 in Dublin
  const at = (msg: string, lat = '0', lon = '0') => normaliseTrains(
    [{ TrainStatus: 'N', TrainLatitude: lat, TrainLongitude: lon, TrainCode: 'A999', TrainDate: '05 Oct 2026', PublicMessage: msg, Direction: 'To Dublin Heuston' }],
    new StateTracker(), now,
  )[0]!;
  // Leaves Connolly in 10 min: waiting at Connolly.
  assert.equal(at('A999\\nDublin Connolly to Sligo\\nExpected Departure 08:00').position?.fromId, 'CNLLY');
  // Leaves Connolly in hours: not shown yet.
  assert.equal(at('A999\\nDublin Connolly to Sligo\\nExpected Departure 19:25').position, null);
  // Starts off the map (Cork), parked at a depot near Clondalkin: not shown.
  assert.equal(at('A999\\nCork to Dublin Heuston\\nExpected Departure 08:00', '53.3229', '-6.3936').position, null);
});

test('a train reported at a place that is not on the map carries on along its stretch instead of vanishing', () => {
  const tracker = new StateTracker();
  const unknown: string[] = [];
  tracker.onUnknownPlace = (n) => unknown.push(n);
  const raw = (msg: string) => [{ TrainStatus: 'R', TrainLatitude: '0', TrainLongitude: '0', TrainCode: 'P601', TrainDate: '15 Oct 2026', PublicMessage: msg, Direction: 'Southbound' }];
  const head = 'P601\\n17:40 - Maynooth to Dublin Connolly (1 mins late)\\n';
  const t0 = '2026-10-15T17:30:00.000Z', t1 = '2026-10-15T17:31:00.000Z', t2 = '2026-10-15T17:32:00.000Z';
  const [a] = normaliseTrains(raw(head + 'Departed Drumcondra next stop Dublin Connolly') as never, tracker, t0);
  assert.equal(a!.position?.fromId, 'DCDRA');
  // Irish Rail then reports a junction (here a made-up code) before Connolly.
  const [b] = normaliseTrains(raw(head + 'Departed CN123 next stop Dublin Connolly') as never, tracker, t1);
  assert.deepEqual([b!.position?.fromId, b!.position?.toId, b!.position?.moving], ['DCDRA', 'CNLLY', true]);
  assert.equal(b!.position?.since, t0, 'same run, so progress along the line is not reset');
  const [c] = normaliseTrains(raw(head + 'Arrived CN123 next stop Dublin Connolly') as never, tracker, t2);
  assert.deepEqual([c!.position?.fromId, c!.position?.toId, c!.position?.since], ['DCDRA', 'CNLLY', t0]);
  assert.deepEqual(unknown, ['CN123'], 'each unknown place is reported once');
  // Leaving the map: Portlaoise, then a station off the map. Hidden, not held at Portlaoise.
  const far = (msg: string) => [{ ...raw('')[0]!, TrainCode: 'D201', PublicMessage: 'D201\\n17:00 - Dublin Heuston to Cork\\n' + msg }];
  normaliseTrains(far('Departed Portlaoise next stop Ballybrophy') as never, tracker, t1);
  const [d] = normaliseTrains(far('Departed Ballybrophy next stop Templemore') as never, tracker, t2);
  assert.equal(d!.position, null);
  assert.deepEqual(unknown, ['CN123'], 'off-map stations are not logged');
});

test('a train heading off the map runs to where its line leaves it, then leaves', () => {
  const tracker = new StateTracker();
  const raw = (msg: string) => [{ TrainStatus: 'R', TrainLatitude: '0', TrainLongitude: '0', TrainCode: 'A314', TrainDate: '17 Oct 2026', PublicMessage: 'A314\\n17:05 - Dublin Heuston to Tralee (3 mins late)\\n' + msg, Direction: 'To Tralee' }];
  const t = '2026-10-17T16:10:00.000Z';
  // Non-stop from Heuston to Ballybrophy (off the map): heads for Portlaoise, where the Cork line leaves the map.
  const [a] = normaliseTrains(raw('Departed Dublin Heuston next stop Ballybrophy') as never, tracker, t);
  assert.deepEqual([a!.position?.fromId, a!.position?.toId, a!.position?.moving], ['HSTON', 'PTLSE', true]);
  // Galway trains head for the Athlone line's edge.
  const [g] = normaliseTrains([{ ...raw('')[0]!, TrainCode: 'A522', PublicMessage: 'A522\\n16:35 - Dublin Heuston to Galway\\nDeparted Portarlington next stop Tullamore' }] as never, tracker, t);
  assert.equal(g!.position?.toId, 'J_ATH');
  // Past the edge: off the map.
  const [b] = normaliseTrains(raw('Departed Portlaoise next stop Ballybrophy') as never, tracker, t);
  assert.equal(b!.position, null);
  const [c] = normaliseTrains([{ ...raw('')[0]!, TrainCode: 'A522', PublicMessage: 'A522\\n16:35 - Dublin Heuston to Galway\\nDeparted Tullamore next stop Clara' }] as never, tracker, t);
  assert.equal(c!.position, null);
});

test('a train past the map edge stays off it when it passes an unknown signal', () => {
  const galway = (msg: string, lat = '0', lon = '0') => [{
    TrainStatus: 'R', TrainLatitude: lat, TrainLongitude: lon, TrainCode: 'A522', TrainDate: '26 Oct 2026', Direction: 'To Galway',
    PublicMessage: 'A522\\n19:35 - Dublin Heuston to Galway\\n' + msg,
  }] as never;
  const t = '2026-10-26T20:40:00.000Z';
  // Left Portarlington, reported at Tullamore, then "Clonydonnin" (a signal between Clara and Athlone).
  const tracker = new StateTracker();
  normaliseTrains(galway('Departed Portarlington next stop Tullamore'), tracker, t);
  normaliseTrains(galway('Departed Tullamore next stop Clara'), tracker, t);
  const [a] = normaliseTrains(galway('Departed Clonydonnin next stop Athlone'), tracker, t);
  assert.equal(a!.position, null);
  // Straight from Portarlington to Clonydonnin, with Irish Rail's position out near Clara.
  const tracker2 = new StateTracker();
  normaliseTrains(galway('Departed Portarlington next stop Tullamore'), tracker2, t);
  const [b] = normaliseTrains(galway('Departed Clonydonnin next stop Athlone', '53.3389', '-7.6128'), tracker2, t);
  assert.equal(b!.position, null);
  // Coming back east: "Departed Clonydonnin next stop Clara" is off the map too.
  const [c] = normaliseTrains(galway('Departed Clonydonnin next stop Clara'), new StateTracker(), t);
  assert.equal(c!.position, null);
});

test('every train left off the map says why', async () => {
  const { hiddenReason } = await import('./trains.ts');
  const trains = normaliseTrains(parseCurrentTrainsXml(xml), new StateTracker(), new Date(FIXTURE_CLOCK).toISOString(), FIXTURE_CLOCK);
  const why = (code: string) => hiddenReason(trains.find((t) => t.code === code)!);
  // The empty train tracked as the 10:45 to Sligo, an hour early: a tracking glitch.
  assert.match(why('A904')!, /isn't due to leave Dublin Connolly until 10:45/);
  assert.match(why('A202')!, /^Off the map/);
  assert.match(why('A104')!, /^Leaving the map: left Dundalk/);
  assert.match(why('A903')!, /^Finished/);
  assert.equal(why('E857'), null); // on the map
  // Joining at Cherryville Junction (from Athy), heading for Kildare: on the map.
  const p209 = trains.find((t) => t.code === 'P209')!;
  assert.deepEqual([p209.position?.fromId, p209.position?.toId], ['J_CHV', 'KDARE']);
  // Coming in from Tullamore towards Portarlington: along the Athlone line.
  const a803 = trains.find((t) => t.code === 'A803')!;
  assert.deepEqual([a803.position?.fromId, a803.position?.toId], ['J_ATH', 'PTRTN']);
});
