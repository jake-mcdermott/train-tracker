import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StopTime, Train } from '@tt/shared';

/**
 * The arrival recorder: every train in Irish Rail's feed (the whole country,
 * not just the map) is followed while it runs. Once it has finished, its
 * stop-by-stop record (scheduled and actual times, from getTrainMovementsXML)
 * is saved to SQLite, one row per stop. The /stats page and "usually X min
 * late" are worked out from these rows.
 *
 * Raw rows are kept indefinitely (about 10,000 a day, a few hundred MB a year):
 * the page shows a rolling window, but year-on-year comparisons need the history.
 */

/** Wait this long after Irish Rail marks a train terminated, so its last actual times are in. */
export const SETTLE_MS = 3 * 60_000;
/** A train missing from the feed this long without being marked terminated is recorded as it stands. */
export const VANISHED_MS = 20 * 60_000;
/** Movements fetches for recording, at most one per this interval (on top of the map's own). */
export const FETCH_GAP_MS = 1_500;
/**
 * A train that dropped out of the feed (long-distance trains often do, where live
 * coverage is weak) is recorded once it's had time to finish: this long after its
 * scheduled arrival at its last stop. Irish Rail often fills in the times later.
 */
export const ARRIVAL_GRACE_MS = 30 * 60_000;
/** Routes need at least this many trains before they're compared. */
export const MIN_ROUTE_TRAINS = 10;
/** Trains a day a stretch needs to be ranked by time lost per train (busyWorstAverage). */
export const BUSY_SEGMENT_TRAINS_A_DAY = 10;
/** The most punctual routes list needs more trains than the least punctual one, or a rare route with a few on-time runs would top it. */
export const MIN_BEST_ROUTE_TRAINS = 30;
/** Stretches between stations (and stations' stops) need at least this many trains to be compared. */
export const MIN_SEGMENT_TRAINS = 20;
/** Give up on a train whose movements can't be fetched after this many tries. */
const MAX_TRIES = 4;

/** Warnings that mean Irish Rail's record of the run can't be trusted for lateness. */
const UNTRUSTED = new Set(['before-schedule', 'ahead-of-timetable']);

/**
 * On time, as Irish Rail and the NTA define it: within 5 minutes for DART and
 * commuter, 10 for intercity (https://www.irishrail.ie/en-ie/about-us/train-punctuality-reliability-performance).
 * No seconds are given, so 5:00 is on time and 5:01 isn't; `nearMiss` counts the minute after.
 */
export const ON_TIME_SECS = { intercity: 600, other: 300 };
const onTimeLimit = (service: string) => (service === 'intercity' ? ON_TIME_SECS.intercity : ON_TIME_SECS.other);
/**
 * Two stricter yardsticks, for comparison, the same for every kind of train:
 * Switzerland (SBB): on time if less than 3 minutes late
 * (https://company.sbb.ch/en/company/responsibility/customers/punctuality.html);
 * Japan: delayed if more than 1 minute behind, so on time up to 1:00 late
 * (JR Central publishes average delay per train, which `avgLateMin` matches).
 */
export const SWISS_LIMIT_SECS = 180; // under this
export const JAPAN_LIMIT_SECS = 60; // up to and including this
/** The EU's usual passenger threshold (ERA): 5 min for every train, no intercity allowance. */
export const EU_LIMIT_SECS = 300; // up to and including this

export interface RecorderDeps {
  /** The train's stop-by-stop record, or null if Irish Rail has none (yet). `trainDate` is Irish Rail's own ("26 Oct 2026"). */
  fetchStops(code: string, trainDate: string): Promise<StopTime[] | null>;
  log?: { info(o: object, msg?: string): void; warn(o: object, msg?: string): void };
}

interface Followed {
  code: string;
  date: string;
  /** Irish Rail's TrainDate, as given ("26 Oct 2026"), for fetching its movements. */
  trainDate: string;
  service: Train['service'];
  origin: string | null;
  destination: string | null;
  originTime: string | null;
  issues: Set<string>;
  lastSeen: number;
  terminatedAt: number | null;
  tries: number;
  nextTry: number;
}

export interface RecorderStatus {
  path: string;
  journeys: number;
  stops: number;
  today: number;
  following: number;
  waiting: number;
  lastSaved: string | null;
  lastError: string | null;
}

/**
 * Punctuality of a group of trains at their last stop. Early counts as 0 late
 * for the averages. `p90LateMin`: 1 in 10 trains was at least this late.
 */
export interface StatsRow {
  trains: number;
  /** On time by Irish Rail's rule (5 min DART and commuter, 10 min intercity). */
  onTimePct: number | null;
  /** On time by the Swiss rule: less than 3 minutes late. */
  swissPct: number | null;
  /** On time by the Japanese rule: no more than 1 minute late. */
  japanPct: number | null;
  euPct: number | null;
  avgLateMin: number | null;
  medianLateMin: number | null;
  p90LateMin: number | null;
  worstLateMin: number | null;
  /** Late by under a minute more than on time allows (5:01–5:59, 10:01–10:59): how much the definition's edge matters. */
  nearMiss: number;
}
/**
 * Punctuality at every station a group of trains called at (not just the last),
 * as Britain's "On Time" counts it: each station arrival is one reading, so a
 * train's final stop is one stop among many. Origins and timing points don't count.
 */
export type StationsRow = Omit<StatsRow, 'trains' | 'worstLateMin' | 'nearMiss'> & { stops: number; trains: number };
/**
 * Delay gained between two stations next to each other on a run: lateness
 * leaving the second (arriving, if it's the last stop) minus lateness leaving
 * the first, so a stretch includes the stop at its far end. Leaving, not
 * arriving, because trains often reach a station early and wait for time,
 * which isn't delay. Negative: time made up. `lostMin`: minutes lost there by all trains together (gains
 * only), which ranks the stretches that cost passengers most.
 */
export interface SegmentRow {
  from: string; to: string;
  /** Map station ids, when on the map (for drawing it). */
  fromNode: string | null; toNode: string | null;
  trains: number;
  avgGainMin: number; medianGainMin: number; p90GainMin: number;
  lostMin: number;
  /** Trains that lost a minute or more here, %. */
  lostSharePct: number;
}
/**
 * Delay gained standing at a station: departure lateness minus arrival
 * lateness, counting an early arrival as on time (waiting for time isn't
 * delay). Irish Rail's arrival times tend to come a little before the train
 * stops, so this runs high everywhere: compare stations with each other.
 */
export type DwellRow = Omit<SegmentRow, 'from' | 'to' | 'fromNode' | 'toNode'> & { station: string; node: string | null };
export interface SegmentsSummary {
  minTrains: number;
  /** Most minutes lost in all, most first: where delay costs most. */
  worst: SegmentRow[];
  /** Most lost per train, most first. */
  worstAverage: SegmentRow[];
  /** Most lost per train among stretches with at least `busyTrains` trains, most first: where your train is likely to lose time. */
  busyWorstAverage: SegmentRow[];
  busyTrains: number;
  /** Where trains make up the most time per train (slack in the timetable), most first. */
  recovery: SegmentRow[];
  /** Stations where standing time adds the most delay in all. */
  dwell: DwellRow[];
}
/** One station on a run, for working out the stretches between stations. */
export interface RunStop {
  name: string; node: string | null;
  arrLate: number | null; depLate: number | null;
}

/**
 * Delay gained between consecutive stations and at each station, over many runs
 * (each a list of its stations in order, with usable times). A stretch only
 * counts where both its stations have a time: no joining across a gap.
 */
export function segmentStats(runs: RunStop[][], minTrains = MIN_SEGMENT_TRAINS, busyTrains = minTrains): SegmentsSummary {
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const seg = new Map<string, { from: RunStop; to: RunStop; gains: number[] }>();
  const dwell = new Map<string, { at: RunStop; gains: number[] }>();
  for (const run of runs) {
    for (let i = 0; i < run.length; i++) {
      const a = run[i]!;
      // Standing at a station: between its arrival and departure.
      if (i > 0 && i < run.length - 1 && a.arrLate != null && a.depLate != null) {
        const d = dwell.get(a.name) ?? { at: a, gains: [] };
        d.gains.push(a.depLate - Math.max(a.arrLate, 0));
        dwell.set(a.name, d);
      }
      const b = run[i + 1];
      if (!b) continue;
      const last = i + 1 === run.length - 1;
      const leave = a.depLate ?? a.arrLate, reach = last ? (b.arrLate ?? b.depLate) : (b.depLate ?? b.arrLate);
      if (leave == null || reach == null) continue;
      const k = `${a.name}|${b.name}`;
      const e = seg.get(k) ?? { from: a, to: b, gains: [] };
      e.gains.push(reach - leave);
      seg.set(k, e);
    }
  }
  const figures = (gains: number[]) => {
    const g = [...gains].sort((x, y) => x - y);
    const at = (q: number) => g[Math.min(g.length - 1, Math.max(0, Math.ceil(q * g.length) - 1))]!;
    const mid = g.length % 2 ? g[(g.length - 1) / 2]! : (g[g.length / 2 - 1]! + g[g.length / 2]!) / 2;
    return {
      trains: g.length,
      avgGainMin: r1(g.reduce((s, x) => s + x, 0) / g.length / 60),
      medianGainMin: r1(mid / 60),
      p90GainMin: r1(at(0.9) / 60),
      lostMin: Math.round(g.reduce((s, x) => s + Math.max(x, 0), 0) / 60),
      lostSharePct: r1((100 * g.filter((x) => x >= 60).length) / g.length),
    };
  };
  const segs = [...seg.values()].filter((e) => e.gains.length >= minTrains)
    .map((e) => ({ from: e.from.name, to: e.to.name, fromNode: e.from.node, toNode: e.to.node, ...figures(e.gains) }));
  const dwells = [...dwell.values()].filter((e) => e.gains.length >= minTrains)
    .map((e) => ({ station: e.at.name, node: e.at.node, ...figures(e.gains) }));
  return {
    minTrains,
    worst: [...segs].sort((a, b) => b.lostMin - a.lostMin).slice(0, 20),
    worstAverage: [...segs].sort((a, b) => b.avgGainMin - a.avgGainMin).slice(0, 15),
    busyWorstAverage: segs.filter((x) => x.trains >= busyTrains && x.avgGainMin > 0)
      .sort((a, b) => b.avgGainMin - a.avgGainMin || b.lostMin - a.lostMin).slice(0, 15),
    busyTrains,
    recovery: [...segs].filter((x) => x.avgGainMin < 0).sort((a, b) => a.avgGainMin - b.avgGainMin).slice(0, 10),
    dwell: dwells.sort((a, b) => b.lostMin - a.lostMin).slice(0, 15),
  };
}

export interface RecentJourney {
  date: string; code: string; service: string; origin: string | null; destination: string | null;
  originTime: string | null; outcome: string; trusted: number; lateMin: number | null;
  /** Where `lateMin` was measured, when it isn't the last stop (no arrival time there): "Kildare". */
  measuredAt: string | null;
}
/** Excluded trains with the same destination and outcome. */
export interface ExcludedGroup {
  destination: string | null;
  outcome: string;
  total: number;
  untrusted: number;
  noArrival: number;
}
export interface StatsSummary {
  days: number;
  since: string;
  /** Journeys saved in the window. */
  recorded: number;
  /**
   * Of those, the ones that count: trusted, with a real time at their last
   * stop, or failing that at the last station they have one for.
   */
  counted: number;
  /** Of the counted, how many were measured short of their last stop ("measured at Kildare"). */
  measuredEarlier: number;
  /**
   * Left out: `untrusted` (another train tracked under the code), `noArrival`
   * (no actual time at any station after its first). By destination and outcome, most first.
   */
  excluded: {
    total: number; untrusted: number; noArrival: number;
    /** Why, in detail: another train tracked under the code; an early "running" report and times that don't hold up; no usable time. */
    byReason: { aheadOfTimetable: number; beforeSchedule: number; noArrival: number };
    byDestination: ExcludedGroup[];
  };
  /** Flagged "before-schedule" (usually the empty train moved early), but its recorded times hold up: counted. */
  trustedByTimes: number;
  /** Dropped out of the feed with a whole-minute arrival at the last stop (Irish Rail's estimate, not a reading): measured earlier instead. */
  estimatedArrivals: number;
  /** On time, as Irish Rail defines it (NTA): within 5 min for DART and commuter, 10 min for intercity, at the last stop. */
  onTimeRule: { dartCommuterMin: number; intercityMin: number };
  /** The three yardsticks every figure is given by: Irish Rail's, Switzerland's and Japan's. */
  onTimeRules: { irish: { dartCommuterMin: number; intercityMin: number }; swiss: { underMin: number }; japan: { withinMin: number }; eu: { withinMin: number } };
  /** Trains still to be recorded: dropped out of the feed, waiting until they should have arrived. */
  pending: number;
  overall: StatsRow;
  byService: (StatsRow & { service: string })[];
  /** Routes with at least MIN_ROUTE_TRAINS trains, least punctual first (with their punctuality at every station). */
  byRoute: (StatsRow & { origin: string; destination: string; stations: StationsRow })[];
  /** Stations with stops left out (all of them, or for some routes): Irish Rail's feed only gives timetable times there. */
  timetableOnly: string[];
  /** How many station-and-route pairs were left out that way (beyond the listed lines). */
  timetableOnlyRoutes: number;
  /** Routes with at least MIN_BEST_ROUTE_TRAINS trains, most punctual first. */
  bestRoutes: (StatsRow & { origin: string; destination: string; stations: StationsRow })[];
  /** Punctuality at every station the counted trains called at, overall and by service. */
  stations: { overall: StationsRow; byService: (StationsRow & { service: string })[] };
  /** Where the counted trains gained (or made up) delay: between stations, and standing at them. */
  segments: SegmentsSummary;
  /** The 25 most recently saved trains, with lateness at their last stop (or where it was measured). */
  recent: RecentJourney[];
  /** Day by day, oldest first: on time by each rule, for all trains and by service (for jake.ie/punctuality's status-page strips). */
  /** Arriving in Dublin city centre, by where the train started. */
  intoCity: IntoCityRow[];
  /** Punctuality at each station with enough arrivals, least punctual first (Irish rule). */
  byStation: StationStatsRow[];
  daily: DailyRow[];
  /** The same, measured at every station arrival rather than the last stop. */
  dailyStops: DailyRow[];
  /** Every station arrival by the Irish-time hour it was due (0–23), all trains together. */
  byHour: HourRow[];
}

/** Station arrivals due in one hour of the day (Irish time), over the whole period. */
export interface HourRow {
  hour: number;
  stops: number;
  onTimePct: number;
  swissPct: number;
  japanPct: number;
  euPct: number;
}

/** One service day's punctuality (service "all" for every train). */
export interface DailyRow {
  /** Service day, YYYY-MM-DD. */
  date: string;
  service: string;
  trains: number;
  /** Station arrivals, for per-stop rows. */
  stops?: number;
  onTimePct: number;
  swissPct: number;
  japanPct: number;
  euPct: number;
}

const MIN_STATION_STOPS = 200;

export interface StationStatsRow extends StationsRow { station: string }

/** Punctuality at each station (arrivals there), for stations with at least MIN_STATION_STOPS, least punctual first. */
export function byStation(rows: { name: string; service: string; late: number; key: unknown }[], min = MIN_STATION_STOPS): StationStatsRow[] {
  const groups = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) {
    const g = groups.get(r.name);
    if (g) g.push(r); else groups.set(r.name, [r]);
  }
  return [...groups]
    .filter(([, rs]) => rs.length >= min)
    .map(([station, rs]) => ({ station, ...stationsOf(rs, new Set(rs.map((r) => r.key)).size) }))
    .sort((a, b) => (a.onTimePct ?? 0) - (b.onTimePct ?? 0) || (b.p90LateMin ?? 0) - (a.p90LateMin ?? 0));
}

/** Dublin city-centre stations, as the feed names them. */
export const CITY = /^(Dublin Connolly|Dublin Heuston|Dublin Pearse|Tara Street|Grand Canal Dock|Docklands)$/;
const MIN_CITY_TRAINS = 30;

export interface IntoCityRow extends StationsRow {
  origin: string;
  /** The city station these trains most often reach first. */
  arrives: string;
}

/**
 * Punctuality on arrival in the city centre: each train's first city-centre
 * station, for trains that started outside it, grouped by where they started.
 */
export function intoCity(rows: { origin: string | null; service: string; seq: number; name: string; key: unknown; late: number }[]): IntoCityRow[] {
  const first = new Map<unknown, (typeof rows)[number]>();
  for (const r of rows) {
    if (!r.origin || CITY.test(r.origin) || !CITY.test(r.name)) continue;
    const f = first.get(r.key);
    if (!f || r.seq < f.seq) first.set(r.key, r);
  }
  const byOrigin = new Map<string, (typeof rows)[number][]>();
  for (const r of first.values()) byOrigin.set(r.origin!, [...(byOrigin.get(r.origin!) ?? []), r]);
  return [...byOrigin]
    .filter(([, rs]) => rs.length >= MIN_CITY_TRAINS)
    .map(([origin, rs]) => {
      const at = new Map<string, number>();
      for (const r of rs) at.set(r.name, (at.get(r.name) ?? 0) + 1);
      const arrives = [...at].sort((a, b) => b[1] - a[1])[0]![0];
      return { origin, arrives, ...stationsOf(rs, rs.length) };
    })
    .sort((a, b) => b.trains - a.trains);
}

/**
 * Day-by-day punctuality, by service and for all trains together, oldest day first.
 * Rows are trains, or station arrivals with `key` naming their train (then `trains`
 * counts distinct trains and `stops` the arrivals).
 */
export function dailyStats(rows: { date: string; service: string; late: number; key?: unknown }[]): DailyRow[] {
  const groups = new Map<string, { date: string; service: string; n: number; keys: Set<unknown>; irish: number; swiss: number; japan: number; eu: number }>();
  const add = (date: string, service: string, late: number, svc: string, key: unknown) => {
    const k = `${date}|${service}`;
    const g = groups.get(k) ?? { date, service, n: 0, keys: new Set<unknown>(), irish: 0, swiss: 0, japan: 0, eu: 0 };
    g.n++;
    if (key != null) g.keys.add(key);
    if (late <= onTimeLimit(svc)) g.irish++;
    if (late < SWISS_LIMIT_SECS) g.swiss++;
    if (late <= JAPAN_LIMIT_SECS) g.japan++;
    if (late <= EU_LIMIT_SECS) g.eu++;
    groups.set(k, g);
  };
  for (const r of rows) { add(r.date, r.service, r.late, r.service, r.key); add(r.date, 'all', r.late, r.service, r.key); }
  const p = (x: number, n: number) => Math.round((1000 * x) / n) / 10;
  return [...groups.values()]
    .sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service))
    .map((g) => ({ date: g.date, service: g.service, trains: g.keys.size || g.n, ...(g.keys.size ? { stops: g.n } : {}), onTimePct: p(g.irish, g.n), swissPct: p(g.swiss, g.n), japanPct: p(g.japan, g.n), euPct: p(g.eu, g.n) }));
}

/**
 * The hour of the day in Ireland (0–23) for a unix time. Ireland is UTC in
 * winter and UTC+1 in summer: the offset is worked out once per UTC day and
 * reused, as there are hundreds of thousands of arrivals to place.
 */
const offsetByDay = new Map<number, number>();
export function irishHour(unixSecs: number): number {
  const day = Math.floor(unixSecs / 86_400);
  let off = offsetByDay.get(day);
  if (off == null) {
    const noon = (day * 86_400 + 43_200) * 1000;
    const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', hourCycle: 'h23' }).format(noon));
    off = ((h - 12 + 24) % 24) * 3600;
    offsetByDay.set(day, off);
  }
  return Math.floor((((unixSecs + off) % 86_400) + 86_400) % 86_400 / 3600);
}

/** Punctuality of station arrivals by the hour they were due, for the hours that have any. */
export function hourlyStats(rows: { hour: number | null; service: string; late: number }[]): HourRow[] {
  const g = Array.from({ length: 24 }, () => ({ n: 0, irish: 0, swiss: 0, japan: 0, eu: 0 }));
  for (const r of rows) {
    if (r.hour == null) continue;
    const h = g[r.hour]!;
    h.n++;
    if (r.late <= onTimeLimit(r.service)) h.irish++;
    if (r.late < SWISS_LIMIT_SECS) h.swiss++;
    if (r.late <= JAPAN_LIMIT_SECS) h.japan++;
    if (r.late <= EU_LIMIT_SECS) h.eu++;
  }
  const p = (x: number, n: number) => Math.round((1000 * x) / n) / 10;
  return g.flatMap((h, hour) => (h.n ? [{ hour, stops: h.n, onTimePct: p(h.irish, h.n), swissPct: p(h.swiss, h.n), japanPct: p(h.japan, h.n), euPct: p(h.eu, h.n) }] : []));
}

/** "26 Oct 2026" → "2026-10-26" (Irish Rail's TrainDate). */
export function isoDate(trainDate: string): string | null {
  const m = /^(\d{1,2})\s+([A-Za-z]{3})\w*\s+(\d{4})$/.exec(trainDate.trim());
  if (!m) return null;
  const mon = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2]!.toLowerCase());
  if (mon < 0) return null;
  return `${m[3]}-${String(mon + 1).padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-10-26" → "26 Oct 2026" (Irish Rail's TrainDate). */
export const trainDateOf = (iso: string) => `${iso.slice(8, 10)} ${MON[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;

/** Punctuality figures for a list of lateness values at the last stop (seconds) and their services. */
export function statsOf(rows: { service: string; late: number }[]): StatsRow {
  if (!rows.length) return { trains: 0, onTimePct: null, swissPct: null, japanPct: null, euPct: null, avgLateMin: null, medianLateMin: null, p90LateMin: null, worstLateMin: null, nearMiss: 0 };
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const pct = (n: number) => r1((100 * n) / rows.length);
  const onTime = rows.filter((r) => r.late <= onTimeLimit(r.service)).length;
  const nearMiss = rows.filter((r) => r.late > onTimeLimit(r.service) && r.late < onTimeLimit(r.service) + 60).length;
  const late = rows.map((r) => Math.max(r.late, 0) / 60).sort((a, b) => a - b);
  const rank = (q: number) => late[Math.min(late.length - 1, Math.ceil(q * late.length) - 1)]!;
  const mid = late.length % 2 ? late[(late.length - 1) / 2]! : (late[late.length / 2 - 1]! + late[late.length / 2]!) / 2;
  return {
    trains: rows.length,
    onTimePct: pct(onTime),
    swissPct: pct(rows.filter((r) => r.late < SWISS_LIMIT_SECS).length),
    japanPct: pct(rows.filter((r) => r.late <= JAPAN_LIMIT_SECS).length),
    euPct: pct(rows.filter((r) => r.late <= EU_LIMIT_SECS).length),
    avgLateMin: r1(late.reduce((a, b) => a + b, 0) / late.length),
    medianLateMin: r1(mid),
    p90LateMin: r1(rank(0.9)),
    // A loop, not Math.max(...rows): the station rows run past JavaScript's limit on
    // arguments to one call (about 100k), which threw "Maximum call stack size exceeded".
    worstLateMin: Math.round(rows.reduce((m, r) => Math.max(m, r.late), -Infinity) / 60),
    nearMiss,
  };
}

/** The same figures over station arrivals (each row one station), for `trains` trains. */
function stationsOf(rows: { service: string; late: number }[], trains: number): StationsRow {
  const r = statsOf(rows);
  return {
    stops: r.trains, trains, onTimePct: r.onTimePct, swissPct: r.swissPct, japanPct: r.japanPct, euPct: r.euPct,
    avgLateMin: r.avgLateMin, medianLateMin: r.medianLateMin, p90LateMin: r.p90LateMin,
  };
}

const secs = (iso: string | null) => (iso ? Math.round(Date.parse(iso) / 1000) : null);
const lateness = (actual: number | null, sched: number | null) => (actual != null && sched != null ? actual - sched : null);

/** The rows of stops belonging to journey `j`. */
const OF_J = (a: string) => `${a}.date = j.date AND ${a}.code = j.code`;

/**
 * Stop `s` is a vanished train's arrival at its last stop given to the whole
 * minute while its other times have seconds: taken as Irish Rail's estimate,
 * filled in for a train it never closed off, not a reading (7 Nov, into
 * Heuston: P209 −5, A505 −5, A403 −3… all whole minutes, against measured
 * arrivals like 2.2 or 11.1). Real readings come in 6-second steps, so about
 * 1 in 10 land on :00 by chance; those just fall back to the stop before. 1 or 0.
 */
const ESTIMATED = (st: string) => `coalesce(j.outcome = 'vanished' AND ${st}.kind = 'destination' AND ${st}.act_arr % 60 = 0
  AND EXISTS (SELECT 1 FROM stops o WHERE ${OF_J('o')} AND o.seq < ${st}.seq AND (o.act_arr % 60 != 0 OR o.act_dep % 60 != 0)), 0)`;

/**
 * Lines where Irish Rail's live data "returns the scheduled time only" (its
 * API page: weaker coverage on these lines, so a stop there is just the
 * timetable again, 0 s late, not a reading). Stations strictly on them; the
 * termini they share with covered lines (Athlone, Limerick, Waterford…) are
 * left to TIMETABLE_ONLY_SHARE below. Matched by plainName.
 */
export const TIMETABLE_ONLY_LINES: Record<string, string[]> = {
  'Athlone - Westport/Ballina': ['Roscommon', 'Castlerea', 'Ballyhaunis', 'Claremorris', 'Manulla Junction', 'Castlebar', 'Westport', 'Foxford', 'Ballina'],
  'Cork Station': ['Cork', 'Cork Kent'],
  'Cork - Cobh/Midleton': ['Little Island', 'Glounthaune', 'Fota', 'Carrigaloe', 'Rushbrooke', 'Cobh', 'Carrigtwohill', 'Midleton'],
  'Mallow - Tralee': ['Banteer', 'Millstreet', 'Rathmore', 'Killarney', 'Farranfore', 'Tralee', 'Tralee Casement'],
  'Ballybrophy - Limerick': ['Roscrea', 'Cloughjordan', 'Nenagh', 'Birdhill', 'Castleconnell'],
  'Limerick - Ennis': ['Sixmilebridge', 'Ennis'],
  'Limerick Junction - Waterford': ['Tipperary', 'Cahir', 'Clonmel', 'Carrick on Suir'],
  'Greystones - Rosslare': ['Kilcoole', 'Wicklow', 'Rathdrum', 'Arklow', 'Gorey', 'Enniscorthy', 'Wexford', 'Rosslare Strand', 'Rosslare Europort'],
  'Dundalk - Belfast': ['Newry', 'Portadown', 'Lurgan', 'Lisburn', 'Belfast', 'Belfast Central', 'Belfast Lanyon Place', 'Belfast Grand Central'],
};
/** Lower case, letters only: "Carrick-on-Suir" and "Carrick on Suir" match. */
export const plainName = (name: string) => name.normalize('NFD').toLowerCase().replace(/[^a-z]/g, '');
const LISTED = new Set(Object.values(TIMETABLE_ONLY_LINES).flat().map(plainName));
/**
 * Timetable only for one route at one station: at least this share of that
 * route's arrivals there are exactly 0 s late (with at least TIMETABLE_ONLY_MIN
 * of them). Per route, because junctions mix the two: at Athlone the Westport
 * trains come off a line the feed doesn't cover (timetable times, 0 s late every
 * time) while the Galway trains are really read. Real readings come in 6-second
 * steps and land on exactly 0 only now and then.
 */
export const TIMETABLE_ONLY_SHARE = 0.5;
export const TIMETABLE_ONLY_MIN = 10;

export interface ArrivalCounts { name: string; origin: string | null; destination: string | null; n: number; zero: number }
/** A station and route, as one string. */
export const routeAt = (name: string, origin: string | null, destination: string | null) => `${name}|${origin ?? ''}|${destination ?? ''}`;

/**
 * What to leave out: stations on the listed lines (every train there), and
 * station-and-route pairs that are exactly on time too often. `stations`: every
 * station with anything left out, for reporting.
 */
export function timetableOnly(counts: ArrivalCounts[]): { names: string[]; pairs: string[]; stations: string[] } {
  const names = [...new Set(counts.filter((c) => LISTED.has(plainName(c.name))).map((c) => c.name))].sort();
  const listed = new Set(names);
  const flagged = counts.filter((c) => !listed.has(c.name) && c.n >= TIMETABLE_ONLY_MIN && c.zero / c.n >= TIMETABLE_ONLY_SHARE);
  return {
    names,
    pairs: flagged.map((c) => routeAt(c.name, c.origin, c.destination)).sort(),
    stations: [...new Set([...names, ...flagged.map((c) => c.name)])].sort(),
  };
}
const sqlList = (names: string[]) => (names.length ? names.map((x) => `'${x.replace(/'/g, "''")}'`).join(', ') : "''");

/**
 * SQL for a journey's (`j`) lateness in seconds and where it was measured: at
 * its last stop if it has an actual time there (place null), else at the last
 * station after its first with one (place: that station's name). Timing points,
 * suspect times, estimated arrivals and timetable-only stops (`skip`: SQL, true
 * for a stop `s` of journey `j` to leave out) don't count. Both null: nothing to go on.
 */
const MEASURED = (late: string, place: string, skip = 'NULL') => {
  const last = (col: string) => `(SELECT ${col} FROM stops s WHERE ${OF_J('s')}
      AND s.kind IN ('stop', 'destination') AND coalesce(s.suspect, 0) = 0 AND coalesce(s.arr_late, s.dep_late) IS NOT NULL
      AND NOT coalesce(${skip}, 0)
      AND NOT ${ESTIMATED('s')}
      ORDER BY s.seq DESC LIMIT 1)`;
  return `${last('coalesce(s.arr_late, s.dep_late)')} AS ${late}, ${last("CASE WHEN s.kind = 'destination' THEN NULL ELSE s.name END")} AS ${place}`;
};

/** Where journey `j` was going: as Irish Rail's message said, else its last stop's name. */
const DESTINATION = `coalesce(j.destination, (SELECT s.name FROM stops s WHERE ${OF_J('s')} ORDER BY s.seq DESC LIMIT 1))`;

/**
 * 1 when journey `j`'s record can be used. Trusted ones can. "ahead-of-timetable"
 * (another train tracked under the code) can't. "before-schedule" (usually the
 * empty train moved before it was due) can, if the recorded times hold up: no
 * suspect stops, left its first station between 1 min early and 90 min late,
 * and every time in order.
 */
const USABLE = `CASE WHEN j.trusted = 1 THEN 1
  WHEN instr(',' || j.issues || ',', ',ahead-of-timetable,') > 0 THEN 0
  ELSE (NOT EXISTS (SELECT 1 FROM stops x WHERE ${OF_J('x')} AND coalesce(x.suspect, 0) = 1)
    AND EXISTS (SELECT 1 FROM stops x WHERE ${OF_J('x')} AND x.kind = 'origin' AND x.dep_late BETWEEN -60 AND 5400)
    AND NOT EXISTS (SELECT 1 FROM stops a JOIN stops b ON b.date = a.date AND b.code = a.code AND b.seq > a.seq
      WHERE ${OF_J('a')} AND coalesce(b.act_arr, b.act_dep) < coalesce(a.act_dep, a.act_arr))) END`;

export class Recorder {
  private readonly db: DatabaseSync;
  private readonly followed = new Map<string, Followed>();
  private draining = false;
  private lastSaved: string | null = null;
  private lastError: string | null = null;

  constructor(readonly path: string, private readonly deps: RecorderDeps) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS journeys (
        date        TEXT NOT NULL,     -- service date, YYYY-MM-DD (Irish Rail's TrainDate)
        code        TEXT NOT NULL,     -- train code, e.g. E812
        service     TEXT NOT NULL,     -- dart | commuter | intercity | other
        origin      TEXT,
        destination TEXT,
        origin_time TEXT,              -- HH:MM, as in the public message
        outcome     TEXT NOT NULL,     -- terminated | vanished
        issues      TEXT NOT NULL,     -- comma-separated warning kinds seen while it ran
        trusted     INTEGER NOT NULL,  -- 0 if a warning means its times can't be relied on
        stops       INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL,  -- unix seconds
        PRIMARY KEY (date, code)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS stops (
        date        TEXT NOT NULL,
        code        TEXT NOT NULL,
        seq         INTEGER NOT NULL,  -- LocationOrder
        loc_code    TEXT NOT NULL,     -- Irish Rail location code
        name        TEXT NOT NULL,
        node_id     TEXT,              -- map station id, if on the map
        kind        TEXT NOT NULL,     -- origin | stop | timing | destination
        sched_arr   INTEGER,           -- unix seconds
        sched_dep   INTEGER,
        act_arr     INTEGER,
        act_dep     INTEGER,
        arr_late    INTEGER,           -- seconds late (negative = early)
        dep_late    INTEGER,
        suspect     INTEGER NOT NULL,  -- 1 if Irish Rail gave an impossible time here (dropped)
        PRIMARY KEY (date, code, seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS stops_by_place ON stops (loc_code, sched_dep);
      CREATE INDEX IF NOT EXISTS stops_by_time ON stops (sched_arr);
      CREATE INDEX IF NOT EXISTS journeys_by_time ON journeys (recorded_at);
      -- Trains that dropped out of the feed, waiting until they should have arrived
      -- (kept here so a restart doesn't lose them).
      CREATE TABLE IF NOT EXISTS pending (
        date        TEXT NOT NULL,
        code        TEXT NOT NULL,
        train_date  TEXT NOT NULL,
        service     TEXT NOT NULL,
        origin      TEXT,
        destination TEXT,
        origin_time TEXT,
        issues      TEXT NOT NULL,
        next_try    INTEGER NOT NULL,  -- ms
        PRIMARY KEY (date, code)
      ) WITHOUT ROWID;
    `);
    // Repairs, run once each (user_version counts them).
    const version = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version < 1) {
      // Stations whose name is their own code (Bray, BRAY) were saved as timing points
      // until December 2026. A real pass has no timetabled arrival and departure, so
      // a row with both was a call.
      this.db.exec(`
        UPDATE stops SET kind = 'stop'
        WHERE kind = 'timing' AND name <> upper(name) AND upper(name) = upper(loc_code)
          AND sched_arr IS NOT NULL AND sched_dep IS NOT NULL;
        PRAGMA user_version = 1;
      `);
    }
    type Row = { date: string; code: string; train_date: string; service: Train['service']; origin: string | null; destination: string | null; origin_time: string | null; issues: string; next_try: number };
    for (const r of this.db.prepare('SELECT * FROM pending').all() as unknown as Row[]) {
      this.followed.set(`${r.date}|${r.code}`, {
        code: r.code, date: r.date, trainDate: r.train_date, service: r.service, origin: r.origin, destination: r.destination,
        originTime: r.origin_time, issues: new Set(r.issues ? r.issues.split(',') : []), lastSeen: 0, terminatedAt: -1, tries: 0, nextTry: Number(r.next_try),
      });
    }
  }

  /**
   * Trains recorded as "vanished" with no arrival at their last stop in the last
   * day: look again (Irish Rail often fills the times in afterwards). Before the
   * wait for vanished trains existed, long-distance ones were saved too soon.
   */
  recheckVanished(nowMs = Date.now()): number {
    type Row = { date: string; code: string; service: Train['service']; origin: string | null; destination: string | null; origin_time: string | null; issues: string };
    const rows = this.db.prepare(`SELECT j.date, j.code, j.service, j.origin, j.destination, j.origin_time, j.issues
      FROM journeys j LEFT JOIN stops s ON s.date = j.date AND s.code = j.code AND s.kind = 'destination'
      WHERE j.outcome = 'vanished' AND s.act_arr IS NULL AND j.recorded_at > ?
        -- saved before it could have arrived (not ones already looked at after their arrival time)
        AND (s.sched_arr IS NULL OR j.recorded_at < s.sched_arr + ?)`).all(Math.round(nowMs / 1000) - 86400, ARRIVAL_GRACE_MS / 1000) as unknown as Row[];
    for (const r of rows) {
      const key = `${r.date}|${r.code}`;
      if (this.followed.has(key)) continue;
      this.followed.set(key, {
        code: r.code, date: r.date, trainDate: trainDateOf(r.date), service: r.service, origin: r.origin, destination: r.destination,
        originTime: r.origin_time, issues: new Set(r.issues ? r.issues.split(',') : []), lastSeen: 0, terminatedAt: -1, tries: 0, nextTry: 0,
      });
    }
    return rows.length;
  }

  /** Follow every train in this poll; note the ones that have finished. */
  observe(trains: Train[], nowMs: number) {
    const seen = new Set<string>();
    for (const t of trains) {
      const date = isoDate(t.date);
      if (!date || !t.code) continue;
      const key = `${date}|${t.code}`;
      seen.add(key);
      let f = this.followed.get(key);
      if (!f) {
        // A train that was never running while we watched (only ever "expected") isn't followed yet.
        if (t.status === 'N') continue;
        if (this.isRecorded(date, t.code)) continue;
        f = {
          code: t.code, date, trainDate: t.date, service: t.service, origin: t.origin, destination: t.destination, originTime: t.originTime,
          issues: new Set(), lastSeen: nowMs, terminatedAt: null, tries: 0, nextTry: 0,
        };
        this.followed.set(key, f);
      }
      f.lastSeen = nowMs;
      // Back in the feed after dropping out: carry on following it.
      if (f.terminatedAt === -1 && t.status !== 'T') { f.terminatedAt = null; f.nextTry = 0; this.unpend(key); }
      f.origin ??= t.origin;
      f.destination ??= t.destination;
      f.originTime ??= t.originTime;
      for (const i of t.issues) f.issues.add(i.kind);
      if (t.status === 'T' && f.terminatedAt == null) f.terminatedAt = nowMs;
    }
    // Gone from the feed without being marked terminated: record it once it's been gone a while.
    for (const [key, f] of this.followed) {
      if (!seen.has(key) && f.terminatedAt == null && nowMs - f.lastSeen > VANISHED_MS) f.terminatedAt = -1;
    }
  }

  /** Trains ready to be recorded now. */
  due(nowMs: number): Followed[] {
    return [...this.followed.values()].filter((f) =>
      f.terminatedAt != null && f.nextTry <= nowMs && (f.terminatedAt === -1 || nowMs - f.terminatedAt >= SETTLE_MS));
  }

  /** Fetch and save every train that's due, one at a time with a gap between fetches. */
  async drain(nowMs = Date.now(), gapMs = FETCH_GAP_MS) {
    if (this.draining) return;
    this.draining = true;
    try {
      for (const f of this.due(nowMs)) {
        const key = `${f.date}|${f.code}`;
        try {
          const stops = await this.deps.fetchStops(f.code, f.trainDate);
          if (stops && stops.length) {
            // Dropped out of the feed before it should have finished: wait until it
            // has had time to arrive (plus a margin), then look again.
            const end = stops[stops.length - 1]!;
            const due = Date.parse(end.expectedArrival ?? end.scheduledArrival ?? '');
            if (f.terminatedAt === -1 && !end.actualArrival && Number.isFinite(due) && nowMs < due + ARRIVAL_GRACE_MS) {
              f.nextTry = due + ARRIVAL_GRACE_MS;
              this.pend(f);
            } else {
              this.save(f, stops, f.terminatedAt === -1 ? 'vanished' : 'terminated', Date.now());
              this.followed.delete(key);
              this.unpend(key);
            }
          } else this.retry(f, key, 'no movements', nowMs);
        } catch (err) {
          this.retry(f, key, (err as Error).message, nowMs);
        }
        if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
      }
    } finally {
      this.draining = false;
    }
  }

  private retry(f: Followed, key: string, why: string, nowMs: number) {
    f.tries++;
    this.lastError = `${f.code} ${f.date}: ${why}`;
    if (f.tries >= MAX_TRIES) {
      this.deps.log?.warn({ train: f.code, date: f.date, why }, 'recorder: giving up on train');
      this.followed.delete(key);
      this.unpend(key);
    } else f.nextTry = nowMs + f.tries * 5 * 60_000;
  }

  private pend(f: Followed) {
    this.db.prepare(`INSERT OR REPLACE INTO pending (date, code, train_date, service, origin, destination, origin_time, issues, next_try)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(f.date, f.code, f.trainDate, f.service, f.origin, f.destination, f.originTime, [...f.issues].sort().join(','), f.nextTry);
  }

  private unpend(key: string) {
    const [date, code] = key.split('|');
    this.db.prepare('DELETE FROM pending WHERE date = ? AND code = ?').run(date!, code!);
  }

  private isRecorded(date: string, code: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM journeys WHERE date = ? AND code = ?').get(date, code);
  }

  /** Write one finished train: a journey row and a row per stop, together. */
  save(f: Pick<Followed, 'code' | 'date' | 'service' | 'origin' | 'destination' | 'originTime' | 'issues'>, stops: StopTime[], outcome: 'terminated' | 'vanished', nowMs: number) {
    const issues = [...f.issues].sort();
    const trusted = issues.some((i) => UNTRUSTED.has(i)) ? 0 : 1;
    const journey = this.db.prepare(`INSERT OR REPLACE INTO journeys
      (date, code, service, origin, destination, origin_time, outcome, issues, trusted, stops, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const stop = this.db.prepare(`INSERT OR REPLACE INTO stops
      (date, code, seq, loc_code, name, node_id, kind, sched_arr, sched_dep, act_arr, act_dep, arr_late, dep_late, suspect)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.db.exec('BEGIN');
    try {
      // Recorded again (a vanished train looked at later): its new stop list replaces the old one.
      this.db.prepare('DELETE FROM stops WHERE date = ? AND code = ?').run(f.date, f.code);
      journey.run(f.date, f.code, f.service, f.origin, f.destination ?? stops.at(-1)?.name ?? null, f.originTime, outcome, issues.join(','), trusted, stops.length, Math.round(nowMs / 1000));
      for (const s of stops) {
        const sa = secs(s.scheduledArrival), sd = secs(s.scheduledDeparture);
        const aa = secs(s.actualArrival), ad = secs(s.actualDeparture);
        stop.run(f.date, f.code, s.order, s.code, s.name, s.nodeId, s.kind, sa, sd, aa, ad, lateness(aa, sa), lateness(ad, sd), s.suspect ? 1 : 0);
      }
      this.db.exec('COMMIT');
      this.lastSaved = new Date(nowMs).toISOString();
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  status(nowMs = Date.now()): RecorderStatus {
    const n = (sql: string, ...p: (string | number)[]) => Number((this.db.prepare(sql).get(...p) as { n: number }).n);
    const today = new Date(nowMs).toISOString().slice(0, 10);
    return {
      path: this.path,
      journeys: n('SELECT count(*) AS n FROM journeys'),
      stops: n('SELECT count(*) AS n FROM stops'),
      today: n('SELECT count(*) AS n FROM journeys WHERE date = ?', today),
      following: this.followed.size,
      waiting: this.due(nowMs).length,
      lastSaved: this.lastSaved,
      lastError: this.lastError,
    };
  }

  /**
   * Early stats over the last `days` days: punctuality at each train's final
   * stop, by Irish Rail's own definition (on time = within 5 min for DART and
   * commuter, 10 min for intercity), and beside it by Switzerland's (under 3
   * min) and Japan's (1 min). Then the same at every station the trains called
   * at (`stations`), so a train's last stop is one among many. Only trusted journeys count. With no
   * arrival time at the last stop (mostly trains that dropped out of the feed,
   * often into Heuston), lateness is taken at the last station with an actual
   * time, and labelled with it. The rest are reported as `excluded`.
   */
  summary(days = 60, nowMs = Date.now()): StatsSummary {
    const since = new Date(nowMs - days * 86_400_000).toISOString().slice(0, 10);
    // Stops where the feed only repeats the timetable: left out of every figure.
    const tt = timetableOnly(this.db.prepare(`WITH jd AS (SELECT j.date, j.code, j.origin, ${DESTINATION} AS destination FROM journeys j WHERE j.date >= ?)
        SELECT s.name, jd.origin, jd.destination, count(*) AS n, sum(coalesce(s.arr_late, s.dep_late) = 0) AS zero
        FROM stops s JOIN jd ON jd.date = s.date AND jd.code = s.code
        WHERE s.kind IN ('stop', 'destination') AND coalesce(s.suspect, 0) = 0 AND coalesce(s.arr_late, s.dep_late) IS NOT NULL
        GROUP BY s.name, jd.origin, jd.destination`).all(since).map((r: Record<string, unknown>) => ({
      name: String(r.name), origin: r.origin == null ? null : String(r.origin), destination: r.destination == null ? null : String(r.destination),
      n: Number(r.n), zero: Number(r.zero),
    })));
    const skipNames = new Set(tt.names), skipPairs = new Set(tt.pairs);
    const skippedAt = (name: string, j: { origin: string | null; destination: string | null }) =>
      skipNames.has(name) || skipPairs.has(routeAt(name, j.origin, j.destination));
    const skip = `(s.name IN (${sqlList(tt.names)}) OR (s.name || '|' || coalesce(j.origin, '') || '|' || coalesce(${DESTINATION}, '')) IN (${sqlList(tt.pairs)}))`;
    type Row = {
      date: string; code: string;
      service: string; origin: string | null; destination: string | null; outcome: string; trusted: number; issues: string;
      usable: number; estimated: number; late: number | null; at: string | null;
    };
    const rows = this.db.prepare(`SELECT j.date, j.code, j.service, j.origin, ${DESTINATION} AS destination, j.outcome, j.trusted, j.issues,
        ${USABLE} AS usable, EXISTS (SELECT 1 FROM stops e WHERE ${OF_J('e')} AND ${ESTIMATED('e')}) AS estimated, ${MEASURED('late', 'at', skip)}
      FROM journeys j WHERE j.date >= ?`).all(since) as unknown as Row[];
    const counted = rows.filter((r) => r.usable === 1 && r.late != null) as (Row & { late: number })[];
    const ahead = (r: Row) => r.issues.split(',').includes('ahead-of-timetable');
    const unusable = rows.filter((r) => r.usable !== 1);
    const untrusted = unusable.length;
    const group = <K extends string>(by: (r: Row) => K) => {
      const m = new Map<K, (Row & { late: number })[]>();
      for (const r of counted) {
        const k = by(r);
        const list = m.get(k);
        if (list) list.push(r); else m.set(k, [r]);
      }
      return m;
    };
    const routeOf = (r: Row) => `${r.origin ?? ''}|${r.destination ?? ''}`;
    // Every station arrival of the counted trains (not their first station, not
    // timing points, not suspect or estimated times), with its train's service and route.
    // Kept lean: there are hundreds of thousands of these over 90 days, and the
    // server has 512 MB. Each row points at its train (no per-row strings), and
    // station names are only kept for city-centre arrivals (for intoCity).
    const countedBy = new Map(counted.map((r) => [`${r.date}|${r.code}`, r]));
    const routeBy = new Map(counted.map((r) => [r, routeOf(r)]));
    type StopRow = { date: string; code: string; seq: number; name: string; late: number; due: number | null };
    // One string per station name, however many rows mention it.
    const names = new Map<string, string>();
    const intern = (x: string) => { const had = names.get(x); if (had != null) return had; names.set(x, x); return x; };
    type StationRow = { key: Row & { late: number }; date: string; service: string; name: string; late: number; hour: number | null };
    const stationRows: StationRow[] = [];
    const cityRows: { key: Row; origin: string | null; service: string; seq: number; name: string; late: number }[] = [];
    for (const st of this.db.prepare(`SELECT s.date, s.code, s.seq, s.name, coalesce(s.arr_late, s.dep_late) AS late, coalesce(s.sched_arr, s.sched_dep) AS due
        FROM stops s JOIN journeys j ON j.date = s.date AND j.code = s.code
        WHERE j.date >= ? AND s.kind IN ('stop', 'destination') AND coalesce(s.suspect, 0) = 0
          AND coalesce(s.arr_late, s.dep_late) IS NOT NULL AND NOT ${ESTIMATED('s')}`).iterate(since) as unknown as Iterable<StopRow>) {
      const j = countedBy.get(`${st.date}|${st.code}`);
      if (!j || skippedAt(st.name, j)) continue;
      const late = Number(st.late);
      stationRows.push({ key: j, date: j.date, service: j.service, name: intern(st.name), late, hour: st.due == null ? null : irishHour(Number(st.due)) });
      if (CITY.test(st.name)) cityRows.push({ key: j, origin: j.origin, service: j.service, seq: Number(st.seq), name: st.name, late });
    }
    const stationsBy = (keep: (r: StationRow) => boolean) => {
      const rs = stationRows.filter(keep);
      return stationsOf(rs, new Set(rs.map((r) => r.key)).size);
    };
    // Each counted train's stations in order (its first station too, for leaving it;
    // not timing points), with usable arrival and departure lateness.
    type RunRow = { date: string; code: string; name: string; node_id: string | null; arr_late: number | null; dep_late: number | null; bad: number };
    const runs = new Map<string, RunStop[]>();
    for (const r of this.db.prepare(`SELECT s.date, s.code, s.name, s.node_id, s.arr_late, s.dep_late,
          (coalesce(s.suspect, 0) = 1 OR ${ESTIMATED('s')}) AS bad
        FROM stops s JOIN journeys j ON j.date = s.date AND j.code = s.code
        WHERE j.date >= ? AND s.kind IN ('origin', 'stop', 'destination')
        ORDER BY s.date, s.code, s.seq`).iterate(since) as unknown as Iterable<RunRow>) {
      const key = `${r.date}|${r.code}`;
      if (!countedBy.has(key)) continue;
      const list = runs.get(key) ?? [];
      const name = intern(r.name), node = r.node_id == null ? null : intern(r.node_id);
      list.push(r.bad || skippedAt(r.name, countedBy.get(key)!) ? { name, node, arrLate: null, depLate: null }
        : { name, node, arrLate: r.arr_late == null ? null : Number(r.arr_late), depLate: r.dep_late == null ? null : Number(r.dep_late) });
      runs.set(key, list);
    }
    const byService = [...group((r) => r.service)].map(([service, rs]) => ({ service, ...statsOf(rs) })).sort((a, b) => b.trains - a.trains);
    const routes = [...group(routeOf)]
      .filter(([, rs]) => rs.length >= MIN_ROUTE_TRAINS)
      .map(([k, rs]) => { const [origin, destination] = k.split('|') as [string, string]; return { k, origin, destination, ...statsOf(rs) }; });
    // Per-stop figures only for the routes shown (each is a pass over every station row).
    const withStations = ({ k, ...r }: (typeof routes)[number]) => ({ ...r, stations: stationsBy((st) => routeBy.get(st.key) === k) });
    const byRoute = [...routes]
      .sort((a, b) => (a.onTimePct ?? 0) - (b.onTimePct ?? 0) || (b.p90LateMin ?? 0) - (a.p90LateMin ?? 0))
      .slice(0, 15)
      .map(withStations);
    // Most punctual: only routes that run about daily, so a handful of lucky trains can't top the list.
    const bestRoutes = routes
      .filter((r) => r.trains >= MIN_BEST_ROUTE_TRAINS)
      .sort((a, b) => (b.onTimePct ?? 0) - (a.onTimePct ?? 0) || b.trains - a.trains)
      .slice(0, 15)
      .map(withStations);
    // Why trains were left out, by where they were going and how they ended.
    const left = new Map<string, ExcludedGroup>();
    for (const r of rows) {
      if (r.usable === 1 && r.late != null) continue;
      const k = `${r.destination ?? ''}|${r.outcome}`;
      const g = left.get(k) ?? { destination: r.destination, outcome: r.outcome, total: 0, untrusted: 0, noArrival: 0 };
      g.total++;
      if (r.usable !== 1) g.untrusted++; else g.noArrival++;
      left.set(k, g);
    }
    const byDestination = [...left.values()].sort((a, b) => b.total - a.total || (a.destination ?? '').localeCompare(b.destination ?? ''));
    return {
      days,
      since,
      recorded: rows.length,
      counted: counted.length,
      measuredEarlier: counted.filter((r) => r.at != null).length,
      excluded: {
        total: rows.length - counted.length, untrusted, noArrival: rows.length - counted.length - untrusted,
        byReason: {
          aheadOfTimetable: unusable.filter(ahead).length,
          beforeSchedule: unusable.filter((r) => !ahead(r)).length,
          noArrival: rows.length - counted.length - untrusted,
        },
        byDestination,
      },
      trustedByTimes: rows.filter((r) => r.trusted !== 1 && r.usable === 1).length,
      estimatedArrivals: rows.filter((r) => r.estimated === 1).length,
      onTimeRule: { dartCommuterMin: ON_TIME_SECS.other / 60, intercityMin: ON_TIME_SECS.intercity / 60 },
      onTimeRules: {
        irish: { dartCommuterMin: ON_TIME_SECS.other / 60, intercityMin: ON_TIME_SECS.intercity / 60 },
        swiss: { underMin: SWISS_LIMIT_SECS / 60 },
        japan: { withinMin: JAPAN_LIMIT_SECS / 60 },
        eu: { withinMin: EU_LIMIT_SECS / 60 },
      },
      pending: Number((this.db.prepare('SELECT count(*) AS n FROM pending').get() as { n: number }).n),
      overall: statsOf(counted),
      byService,
      byRoute,
      bestRoutes,
      timetableOnly: tt.stations,
      timetableOnlyRoutes: tt.pairs.length,
      stations: {
        overall: stationsBy(() => true),
        byService: [...new Set(stationRows.map((r) => r.service))]
          .map((service) => ({ service, ...stationsBy((r) => r.service === service) }))
          .sort((a, b) => b.stops - a.stops),
      },
      // Busy stretches: about ten trains a day, so one-off timetable quirks don't top the list.
      segments: segmentStats([...runs.values()], MIN_SEGMENT_TRAINS, Math.max(MIN_SEGMENT_TRAINS, Math.round(BUSY_SEGMENT_TRAINS_A_DAY * days))),
      recent: (this.db.prepare(`SELECT j.date AS date, j.code AS code, j.service AS service, j.origin AS origin, ${DESTINATION} AS destination,
          j.origin_time AS originTime, j.outcome AS outcome, j.trusted AS trusted, ${MEASURED('late', 'measuredAt', skip)}
        FROM journeys j ORDER BY j.recorded_at DESC LIMIT 25`).all() as unknown as (Omit<RecentJourney, 'lateMin'> & { late: number | null })[])
        .map(({ late, ...r }) => ({ ...r, lateMin: late == null ? null : Math.round(late / 6) / 10 })),
      intoCity: intoCity(cityRows),
      byStation: byStation(stationRows),
      daily: dailyStats(counted),
      dailyStops: dailyStats(stationRows),
      byHour: hourlyStats(stationRows),
    };
  }

  /** For tests and future stats queries. */
  query<T>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  close() { this.db.close(); }
}
