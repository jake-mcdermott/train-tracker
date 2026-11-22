/**
 * One rule for how late a train is, used on every screen: the map, the train
 * panel, station boards and journeys.
 *
 * The question is always "how late will this train be *at this place*?":
 *   1. Irish Rail's expected time there, against the timetabled time, if it has one;
 *   2. otherwise the train's delay as last reported, carried forward.
 * One exception to 1: an expected time exactly equal to the timetabled time while
 * the train is reported running late is Irish Rail not having updated that stop
 * yet, so the reported delay is carried there too.
 *
 * Then one scale: under 2 min late (or early) is on time; 2–9 min is late; 10+ is
 * very late. Early is never shown: trains wait at stations rather than leave early,
 * and Irish Rail's "early" figures are mostly noise.
 */
import type { Train } from './types.ts';

/** From this many minutes late, a train counts as late. */
export const LATE_MINS = 2;
/** From this many minutes late, very late. */
export const VERY_LATE_MINS = 10;

export type DelayLevel = 'on-time' | 'late' | 'very-late';

/** How late at one place: whole minutes (negative = early) and when it will actually be there. */
export interface Delay {
  mins: number;
  /** When it will actually be there (ISO): the expected time, or the timetabled one moved on by the delay. */
  at: string | null;
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
const plusMins = (iso: string, mins: number) => new Date(Date.parse(iso) + mins * 60_000).toISOString();

/**
 * How late at one place. `carried` is the train's delay from somewhere else (its
 * reported delay, or its delay at its next stop), used where this place has no
 * usable expected time. Null when nothing is known.
 */
export function delayAt(expected: string | null | undefined, scheduled: string | null | undefined, carried: number | null): Delay | null {
  const e = ms(expected), s = ms(scheduled);
  if (Number.isFinite(e) && Number.isFinite(s)) {
    const mins = Math.round((e - s) / 60_000);
    const notUpdated = mins === 0 && carried != null && carried >= LATE_MINS;
    if (!notUpdated) return { mins, at: expected! };
  }
  if (carried == null) return null;
  return { mins: carried, at: Number.isFinite(s) ? plusMins(scheduled!, Math.max(0, carried)) : expected ?? null };
}

/** On time, late or very late; null when the delay isn't known. */
export function delayLevel(mins: number | null | undefined): DelayLevel | null {
  if (mins == null || !Number.isFinite(mins)) return null;
  return mins < LATE_MINS ? 'on-time' : mins < VERY_LATE_MINS ? 'late' : 'very-late';
}

/** Whether a delay counts as late (2 min or more). */
export const isLate = (mins: number | null | undefined) => mins != null && mins >= LATE_MINS;

/**
 * How late a train on the map is right now: at its next stop (or, standing at a
 * station, leaving it), else its reported delay. The number the map, the train
 * panel's header and the journey countdowns all use.
 */
export function trainDelay(t: Pick<Train, 'lateMins' | 'timing'>): number | null {
  const tm = t.timing;
  if (tm?.nextScheduledArrival) return delayAt(tm.nextExpectedArrival, tm.nextScheduledArrival, t.lateMins)?.mins ?? null;
  if (tm?.scheduledDeparture) return delayAt(tm.expectedDeparture, tm.scheduledDeparture, t.lateMins)?.mins ?? null;
  return t.lateMins;
}
