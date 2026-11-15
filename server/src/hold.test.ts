import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseTrains, StateTracker } from './trains.ts';
import { TrainTrace } from './trace.ts';
import { FeedGapHold, HOLD_MS } from './hold.ts';

// P405 on 3 Nov: passed North Strand Junction heading for Connolly, moving;
// at 09:26:32 gone from the feed; at 09:27:12 back as "Arrived Dublin Connolly".
// (The route line is illustrative; the activity lines are Irish Rail's.)
const P405 = (activity: string, status = 'R') => [{
  TrainStatus: status, TrainLatitude: '0', TrainLongitude: '0', TrainCode: 'P405', TrainDate: '03 Nov 2026', Direction: 'x',
  PublicMessage: `P405\\n08:20 - Hazelhatch to Grand Canal Dock (2 mins late)\\n${activity}`,
}] as never;

function feed() {
  const tracker = new StateTracker();
  const hold = new FeedGapHold();
  const trace = new TrainTrace();
  const poll = (raw: never[] | [], at: string) => {
    const inFeed = normaliseTrains(raw as never, tracker, at);
    const { trains, held } = hold.apply(inFeed, Date.parse(at));
    trace.record(trains, Date.parse(at), 'poll', held);
    return { trains, held, inFeed };
  };
  return { poll, trace };
}

test('a running train that drops out of the feed stays on the map (P405 at North Strand Junction)', () => {
  const { poll, trace } = feed();
  poll(P405('Departed Drumcondra next stop Dublin Connolly'), '2026-11-03T09:25:00Z');
  const before = poll(P405('Departed North Strand Junction next stop Dublin Connolly'), '2026-11-03T09:26:12Z').trains[0]!;
  assert.deepEqual([before.position?.fromId, before.position?.toId, before.position?.moving], ['DCDRA', 'CNLLY', true]);

  // 09:26:32: gone from the feed. Still drawn, in the same run (so it keeps interpolating).
  const gone = poll([], '2026-11-03T09:26:32Z');
  assert.equal(gone.inFeed.length, 0);
  assert.equal(gone.trains.length, 1);
  assert.deepEqual(gone.trains[0]!.position, before.position);
  assert.ok(gone.held.has('P405'));

  // 09:27:12: back, arrived at Connolly.
  const back = poll(P405('Arrived Dublin Connolly next stop Tara Street'), '2026-11-03T09:27:12Z');
  assert.equal(back.held.size, 0);
  assert.equal(back.trains[0]!.position?.fromId, 'CNLLY');

  const statuses = trace.get('P405').map((e) => e.status);
  assert.deepEqual(statuses, ['R', 'R', 'held', 'R'], 'the trace says "held", not "gone"');
});

test('a train missing for longer than the hold is dropped', () => {
  const { poll, trace } = feed();
  poll(P405('Departed Hazelhatch next stop Adamstown'), '2026-11-03T08:44:00Z');
  const t0 = Date.parse('2026-11-03T08:44:00Z');
  assert.equal(poll([], new Date(t0 + HOLD_MS - 1000).toISOString()).trains.length, 1);
  assert.equal(poll([], new Date(t0 + HOLD_MS + 1000).toISOString()).trains.length, 0);
  assert.equal(trace.get('P405').at(-1)!.status, 'gone');
});

test('terminated trains and trains at their last stop are not held', () => {
  const { poll } = feed();
  poll(P405('TERMINATED Grand Canal Dock at 09:40', 'T'), '2026-11-03T09:41:00Z');
  assert.equal(poll([], '2026-11-03T09:41:20Z').trains.length, 0);
  const b = feed();
  b.poll(P405('Arrived Grand Canal Dock next stop Grand Canal Dock'), '2026-11-03T09:41:00Z');
  assert.equal(b.poll([], '2026-11-03T09:41:20Z').trains.length, 0);
});

test('the tracker remembers a briefly missing train, so it carries on where it was', () => {
  const tracker = new StateTracker();
  normaliseTrains(P405('Departed Drumcondra next stop Dublin Connolly'), tracker, '2026-11-03T09:25:00Z');
  normaliseTrains([] as never, tracker, '2026-11-03T09:26:32Z'); // dropped for a poll
  const [b] = normaliseTrains(P405('Departed North Strand Junction next stop Dublin Connolly'), tracker, '2026-11-03T09:27:12Z');
  assert.deepEqual([b!.position?.fromId, b!.position?.toId, b!.position?.since], ['DCDRA', 'CNLLY', '2026-11-03T09:25:00Z']);
  // Gone for longer than the grace period: forgotten.
  normaliseTrains([] as never, tracker, '2026-11-03T09:28:00Z');
  normaliseTrains([] as never, tracker, '2026-11-03T09:31:30Z');
  assert.equal(tracker.lastStationOf('03 Nov 2026|P405'), undefined);
});
