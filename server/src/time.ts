/**
 * Irish Rail gives wall-clock times ("09:36:30") in Irish time plus a
 * TrainDate ("03 Oct 2026"). Convert to absolute ISO instants, handling
 * GMT/IST and services that run past midnight.
 */

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

const dublinParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Dublin',
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/** Minutes Europe/Dublin is ahead of UTC at the given instant (0 or 60). */
function dublinOffsetMin(utcMs: number): number {
  const p = Object.fromEntries(dublinParts.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return Math.round((asUtc - utcMs) / 60000);
}

export function parseTrainDate(s: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{1,2})\s+([A-Za-z]{3})\w*\s+(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const month = MONTHS[m[2]!.toLowerCase()];
  return month == null ? null : { y: +m[3]!, m: month, d: +m[1]! };
}

/**
 * @param dayOffset add days (1 for times after midnight on a service that started the evening before)
 */
export function dublinToIso(trainDate: string, hms: string | undefined, dayOffset = 0): string | null {
  if (!hms || hms === '00:00:00') return null;
  const date = parseTrainDate(trainDate);
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(hms.trim());
  if (!date || !t) return null;
  const naive = Date.UTC(date.y, date.m, date.d + dayOffset, +t[1]!, +t[2]!, +(t[3] ?? 0));
  // Two passes: the offset at the naive instant is right except within an hour of a DST switch.
  let utc = naive - dublinOffsetMin(naive) * 60000;
  utc = naive - dublinOffsetMin(utc) * 60000;
  return new Date(utc).toISOString();
}

export function hourOf(hms: string | undefined): number | null {
  const m = /^(\d{1,2}):/.exec(hms ?? '');
  return m ? +m[1]! : null;
}
