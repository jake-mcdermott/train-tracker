import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseTrains, StateTracker } from './trains.ts';
import { TrainTrace } from './trace.ts';

const raw = (msg: string) => [{ TrainStatus: 'R', TrainLatitude: '0', TrainLongitude: '0', TrainCode: 'P745', TrainDate: '01 Nov 2026', Direction: 'x',
  PublicMessage: 'P745\\n09:10 - Maynooth to Dublin Connolly (2 mins late)\\n' + msg }] as never;

test('the trace keeps each change, skips repeats, and notes when a train leaves the feed', () => {
  const tracker = new StateTracker();
  const trace = new TrainTrace();
  const t0 = Date.parse('2026-11-01T10:00:00Z');
  const poll = (msg: string | null, dt: number) => {
    const iso = new Date(t0 + dt).toISOString();
    trace.record(msg ? normaliseTrains(raw(msg), tracker, iso) : [], t0 + dt, 'poll');
  };
  poll('Departed Drumcondra next stop Dublin Connolly', 0);
  poll('Departed Drumcondra next stop Dublin Connolly', 10_000); // unchanged: not stored again
  poll('Departed North Strand Junction next stop Dublin Connolly', 20_000);
  poll(null, 30_000);
  const e = trace.get('p745');
  assert.equal(e.length, 3);
  assert.match(e[0]!.position, /^DCDRA>CNLLY moving/);
  assert.equal(e[1]!.activity, 'departed North Strand Junction → Dublin Connolly');
  assert.equal(e[2]!.status, 'gone');
  // Older than two hours: forgotten.
  trace.record([], t0 + 3 * 60 * 60_000, 'poll');
  assert.equal(trace.get('P745').length, 0);
});
