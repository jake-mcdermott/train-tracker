/**
 * How a delay looks, the same on every screen (the rule itself, what counts as
 * late and where the number comes from, is `@tt/shared`'s delay.ts).
 *
 * - A chip: "On time", "4 min late" (orange), "12 min late" (red), or
 *   "Timetable only" (grey) where there's no live data.
 * - A time: late, the timetabled time struck through and the actual time beside
 *   it in the chip's colour; otherwise just the timetabled time.
 *
 * Orange and red mean late and nothing else.
 */
import { delayLevel, isLate, type Delay } from '@tt/shared';
import { clock } from './format.ts';

const CLASS = { 'on-time': 'ok', late: 'late', 'very-late': 'very' } as const;

/** "ok", "late" or "very" (for colouring), or "" when the delay isn't known. */
export function delayClass(mins: number | null | undefined): string {
  const lv = delayLevel(mins);
  return lv ? CLASS[lv] : '';
}

/** "On time" or "4 min late" (never "early"). */
export const delayText = (mins: number) => (isLate(mins) ? `${mins} min late` : 'On time');

/** The status chip, or "" when nothing is known. */
export function delayChip(mins: number | null | undefined, opts: { timetable?: boolean } = {}): string {
  if (opts.timetable) return '<span class="dly tt">Timetable only</span>';
  const cls = delayClass(mins);
  return cls ? `<span class="dly ${cls}">${delayText(mins!)}</span>` : '';
}

/**
 * A time by the rule: running late (2 min or more), "<s>20:30</s> 20:34";
 * otherwise the timetabled time (on time or early, it's the time on the timetable).
 */
export function timeHtml(scheduled: string | null | undefined, d: Delay | null | undefined): string {
  if (!scheduled) return clock(d?.at);
  if (!d || !isLate(d.mins) || !d.at) return clock(scheduled);
  return `<s class="was"><span class="vh">timetabled </span>${clock(scheduled)}</s> <span class="now ${delayClass(d.mins)}"><span class="vh">now </span>${clock(d.at)}</span>`;
}
