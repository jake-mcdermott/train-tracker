import type { StopTime, Train } from './types.ts';
import { delayAt, isLate, trainDelay } from './delay.ts';

/**
 * Train alarm stages and wording, shared by the server (push notifications)
 * and the browser (on-device alerts while the page is open, when push isn't
 * available). 20, 15, 10 and 5 minutes out, due, arrived, left.
 */

export const STAGES = ['20', '15', '10', '5', 'due', 'arrived', 'left'] as const;
export type Stage = (typeof STAGES)[number];
const MINUTES: Partial<Record<Stage, number>> = { '20': 20, '15': 15, '10': 10, '5': 5, due: 1 };


/** What the train did last, in a few words. */
export function eventOf(train: Train | undefined): string | null {
  const a = train?.activity;
  if (!a) return null;
  if (a.kind === 'departed') return `Left ${a.from}`;
  if (a.kind === 'arrived') return `At ${a.at}`;
  if (a.kind === 'passed') return `Passed ${a.at}`;
  if (a.kind === 'expected') return `Waiting at ${a.at}`;
  return null;
}

export interface Notice { stage: Stage | 'live'; title: string; body: string }

const dublinClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const clock = (iso: string | null | undefined) => (iso ? dublinClock.format(new Date(iso)) : '');

/** Where the train is in relation to the alarm's station right now. */
export function stageNow(stop: StopTime, train: Train | undefined, stationId: string, nowMs: number, stops: StopTime[] = []):
  { index: number; mins: number | null } {
  const pos = train?.position;
  const isEnd = stop.kind === 'destination';
  // Left: Irish Rail says so, the train has just set off from here, or it has already reached a later stop.
  const beyond = stops.some((s) => s.order > stop.order && (s.actualArrival || s.actualDeparture));
  const left = !isEnd && (!!stop.actualDeparture || beyond || (!!pos?.moving && pos.fromId === stationId));
  if (left) return { index: STAGES.indexOf('left'), mins: null };
  const arrived = !!stop.actualArrival
    || (!!pos && !pos.moving && pos.fromId === stationId && (train!.activity.kind === 'arrived' || train!.activity.kind === 'terminated'));
  if (arrived) return { index: STAGES.indexOf('arrived'), mins: null };
  // When it'll really be here, by the app's one delay rule (delay.ts): Irish Rail
  // often leaves a later stop's expected time on the timetable while the train runs
  // late, which made "5 min" buzz minutes early. Then the train's own delay is used.
  const at = dueAt(stop, train);
  if (!at) return { index: -1, mins: null };
  const mins = (Date.parse(at) - nowMs) / 60_000;
  // The furthest-along countdown stage it has reached (5 beats 10 beats 15…).
  let index = -1;
  STAGES.forEach((s, i) => { const m = MINUTES[s]; if (m != null && mins <= m) index = i; });
  return { index, mins };
}

// ── Wording ──
// Glanceable on a lock screen: the station and when in the title ("Pearse in
// 5 min"), and one short fact at most underneath ("5 min late", "Leaves 18:31").
// trainName ("The 14:25 Commuter to Bray") is for the app itself (the map banner).

const place = (name: string | null | undefined) => (name ?? '').replace(/^Dublin\s+/i, '').trim();
const KIND: Record<Train['service'], string> = { dart: 'DART', commuter: 'Commuter', intercity: 'Intercity', other: 'train' };
const kindOf = (t: Train) => (/belfast/i.test(`${t.origin ?? ''} ${t.destination ?? ''}`) ? 'Enterprise' : KIND[t.service]);
export function trainName(t: Train | undefined): string {
  if (!t) return 'Your train';
  const what = `${kindOf(t)}${t.destination ? ` to ${place(t.destination)}` : ''}`;
  return t.originTime ? `The ${t.originTime} ${what}` : what.charAt(0).toUpperCase() + what.slice(1);
}
/** When the train will really reach `stop` (ISO), by the one delay rule. */
function dueAt(stop: StopTime, train: Train | undefined): string | null {
  const sched = stop.scheduledArrival ?? stop.scheduledDeparture;
  const exp = stop.expectedArrival ?? stop.expectedDeparture;
  return delayAt(exp, sched, train ? trainDelay(train) : null)?.at ?? exp ?? sched;
}
/** How late it'll be at `stop`, in the app's words ("6 min late" / "on time"; never "early"). */
function lateness(stop: StopTime, t: Train | undefined): string | null {
  const d = delayAt(stop.expectedArrival ?? stop.expectedDeparture, stop.scheduledArrival ?? stop.scheduledDeparture, t ? trainDelay(t) : null);
  if (!d) return null;
  return isLate(d.mins) ? `${d.mins} min late` : 'on time';
}

/** The words of one notification: the station and when, plus one short fact at most. */
export function noticeFor(stage: Stage, stop: StopTime, train: Train | undefined, stationName: string, mins: number | null): Notice {
  const dep = stop.expectedDeparture ?? stop.scheduledDeparture;
  const late = cap(lateness(stop, train));
  switch (stage) {
    case 'due':
      return { stage, title: `Due at ${stationName}`, body: late };
    case 'arrived':
      return stop.kind === 'destination'
        ? { stage, title: `Arrived at ${stationName}`, body: '' }
        : { stage, title: `At ${stationName}`, body: dep ? `Leaves ${clock(dep)}` : '' };
    case 'left':
      return { stage, title: `Left ${stationName}`, body: '' };
    default: {
      const m = Math.max(1, Math.round(mins ?? Number(stage)));
      return { stage, title: `${stationName} in ${m} min`, body: late };
    }
  }
}

/** The quiet in-between update (same shape as the countdown). */
export function liveNotice(stop: StopTime, train: Train | undefined, stationName: string, mins: number | null): Notice {
  const m = mins == null ? null : Math.round(mins);
  return {
    stage: 'live',
    title: m == null ? `Alert: ${stationName}` : m >= 1 ? `${stationName} in ${m} min` : `Due at ${stationName}`,
    body: cap(lateness(stop, train)),
  };
}

const cap = (s: string | null) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
