import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Train } from '@tt/shared';
import { parseMovementsXml } from './movements.ts';
import { isoDate, Recorder, SETTLE_MS, VANISHED_MS } from './recorder.ts';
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
