import { normaliseName } from '@tt/shared';
import type { StationIndex, StopKind, StopTime, Train, TrainTiming, Waypoint } from '@tt/shared';
import { parseRecords } from './irishRail.ts';
import { dublinToIso, hourOf } from './time.ts';

const KIND: Record<string, StopKind> = { O: 'origin', S: 'stop', T: 'timing', D: 'destination' };
/** Words that mark a railway place trains pass, not a station passengers use. */
export const PASSING_POINT = /\b(yard|junction|jn|jct|starter|advance|signal|sidings?|depot|check|loop|crossover|ground frame|gf|works|cabin)\b/i;
/** Passenger stations with "Junction" in their names. */
export const STATIONS_NAMED_JUNCTION = /^(limerick junction|manulla junction|howth junction)/i;

/**
 * getTrainMovementsXML → StopTime[]. Observed fields per row:
 * LocationCode, LocationFullName, LocationOrder, LocationType (O/S/T/D),
 * ScheduledArrival/Departure, ExpectedArrival/Departure, Arrival/Departure
 * (actuals), AutoArrival/AutoDepart, StopType ('C' current, 'N' next, '-').
 * "00:00:00" or empty means "no value".
 */
export function parseMovementsXml(xml: string, stations: StationIndex, shiftMs = 0): StopTime[] {
  const rows = parseRecords(xml, 'objTrainMovements');
  if (!rows.length) return [];
  const originHour = hourOf(rows[0]!.ScheduledDeparture) ?? 12;
  const date = rows[0]!.TrainDate ?? '';
  const t = (hms: string | undefined) => {
    const h = hourOf(hms);
    // Late-evening services that run past midnight: early-morning times belong to the next day.
    const iso = dublinToIso(date, hms, originHour >= 18 && h != null && h < 6 ? 1 : 0);
    return iso && shiftMs ? new Date(Date.parse(iso) + shiftMs).toISOString() : iso;
  };
  // A location Irish Rail lists only by its code, with no real name (e.g. HSTNW
  // near Heuston, which trains via the Phoenix Park Tunnel "call" at), isn't a
  // station passengers use: it's kept as a timing point, not shown as a stop.
  // Likewise railway places Irish Rail lists by name as if they were stops, but
  // which trains only pass: yards, junctions, signals, check points ("Athlone
  // Midland Yard", "Cherryville Junction", "Inchicore Advance Starter",
  // "Killarney Check"). Real stations named "… Junction" stay stops.
  const codeOnly = (r: Record<string, string | undefined>) => {
    const name = r.LocationFullName?.trim() ?? '';
    // Case matters: code-only places come back in capitals ("HSTNW"), but a station
    // whose name happens to be its code comes back as a name ("Bray" for BRAY).
    if (!name || name === (r.LocationCode ?? '').trim().toUpperCase()) return true;
    if (stations.byCode(r.LocationCode ?? '') || STATIONS_NAMED_JUNCTION.test(name)) return false;
    return PASSING_POINT.test(name);
  };
  return rows
    .map((r): StopTime => ({
      code: (r.LocationCode ?? '').trim(),
      name: r.LocationFullName?.trim() || (r.LocationCode ?? '').trim(),
      order: Number(r.LocationOrder),
      kind: r.LocationType === 'S' && codeOnly(r) ? 'timing' : KIND[r.LocationType ?? ''] ?? 'stop',
      scheduledArrival: t(r.ScheduledArrival),
      scheduledDeparture: t(r.ScheduledDeparture),
      expectedArrival: t(r.ExpectedArrival),
      expectedDeparture: t(r.ExpectedDeparture),
      actualArrival: t(r.Arrival),
      actualDeparture: t(r.Departure),
      stopType: r.StopType === 'C' || r.StopType === 'N' ? r.StopType : null,
      nodeId: stations.byCode(r.LocationCode ?? '')?.id ?? null,
      suspect: false,
    }))
    .sort((a, b) => a.order - b.order)
    .map(dropImplausibleTimes);
}

/** How far ahead of schedule a reported time can be before we stop believing it. */
export const EARLY_LIMIT_MS = {
  departure: 5 * 60_000, // passenger trains don't leave early
  arrival: 10 * 60_000, // they can arrive a bit early thanks to timetable padding
};

/**
 * Null out actual/expected times that are far ahead of schedule (e.g. the
 * whole timetable shifted 63 min early because empty stock was tracked as the
 * train) and flag the stop so it's excluded from lateness statistics.
 */
function dropImplausibleTimes(s: StopTime): StopTime {
  const tooEarly = (t: string | null, sched: string | null, limit: number) =>
    !!t && !!sched && Date.parse(sched) - Date.parse(t) > limit;
  const out = { ...s };
  const checks: [keyof StopTime, keyof StopTime, number][] = [
    ['actualDeparture', 'scheduledDeparture', EARLY_LIMIT_MS.departure],
    ['expectedDeparture', 'scheduledDeparture', EARLY_LIMIT_MS.departure],
    ['actualArrival', 'scheduledArrival', EARLY_LIMIT_MS.arrival],
    ['expectedArrival', 'scheduledArrival', EARLY_LIMIT_MS.arrival],
  ];
  for (const [field, sched, limit] of checks) {
    if (tooEarly(out[field] as string | null, out[sched] as string | null, limit)) {
      (out as Record<string, unknown>)[field] = null;
      out.suspect = true;
    }
  }
  return out;
}

/**
 * Irish Rail reports "Arrived X" / "Departed X" for every tracking point a
 * train passes, including stations it runs straight through (e.g. a Northern
 * express "arriving" at Harmonstown). If X isn't a calling stop in the
 * timetable, rewrite the activity as `passed` and keep the train moving.
 */
export function applyCallingPattern(train: Train, stops: StopTime[]): void {
  const a = train.activity;
  const pos = train.position;
  if (!pos || !stops.length || (a.kind !== 'arrived' && a.kind !== 'departed')) return;
  const calls = new Set(stops.filter((s) => s.kind !== 'timing' && s.nodeId).map((s) => s.nodeId));
  if (calls.has(pos.fromId)) return;
  const at = a.kind === 'arrived' ? a.at : a.from;
  train.activity = { kind: 'passed', at, next: a.next };
  pos.moving = pos.toId !== pos.fromId;
}

/** A train can't be this far ahead of its own timetable; if it appears to be, the report is about another train. */
export const AHEAD_LIMIT_MS = 60 * 60_000;

/**
 * Checks a train's reported position against its own timetable. Irish Rail
 * sometimes tracks a different (often empty) train under a service's code: e.g.
 * the 07:05 Tralee to Heuston "passing Kishoge" at 08:00, three hours before it
 * could. If the stop it's heading to (or at) isn't timetabled for more than an
 * hour, the position can't be right: the train is taken off the map and flagged.
 * Returns true if the train was taken off the map.
 */
export function rejectImpossiblePosition(train: Train, stops: StopTime[], nowMs: number): boolean {
  const pos = train.position;
  const a = train.activity;
  if (!pos || !stops.length || (a.kind !== 'departed' && a.kind !== 'arrived' && a.kind !== 'passed')) return false;
  const here = stops.find((s) => s.nodeId === pos.toId) ?? stops.find((s) => s.nodeId === pos.fromId);
  if (!here) return false;
  const due = ms(here.scheduledArrival ?? here.scheduledDeparture);
  if (!Number.isFinite(due) || due - nowMs <= AHEAD_LIMIT_MS) return false;
  const where = a.kind === 'departed' ? `leaving ${a.from}` : a.kind === 'arrived' ? `at ${a.at}` : `passing ${a.at}`;
  const mins = Math.round((due - nowMs) / 60_000);
  train.issues.push({
    kind: 'ahead-of-timetable',
    message: `Irish Rail reports this train ${where}, but it isn't timetabled to reach ${here.name} for another ${mins} min. ` +
      `That's almost certainly a different train tracked under its code, so it's not shown on the map.`,
  });
  train.position = null;
  train.lateMins = null;
  return true;
}

/** How far past due at its next stop a moving train can be before it's flagged "no recent update". */
export const STALE_GRACE_MS = 5 * 60_000;

/**
 * "No recent update" by the timetable rather than the clock. The feed flags a
 * train stale after 20 min on the same "Departed X, next stop Y", but some
 * hops just take that long (Mullingar to Edgeworthstown, or anything running
 * late). With the train's timetable, it's only stale once it's more than
 * STALE_GRACE_MS overdue at its next stop (Irish Rail's expected time there,
 * else the timetable plus its current lateness). Clears the flag otherwise.
 */
export function judgeStale(train: Train, stops: StopTime[], nowMs: number): void {
  const pos = train.position;
  if (!pos?.moving || !train.issues.some((i) => i.kind === 'stale')) return;
  const next = stops.find((s) => s.nodeId === pos.toId && s.kind !== 'timing') ?? stops.find((s) => s.nodeId === pos.toId);
  if (!next) return;
  const expected = next.expectedArrival ?? next.expectedDeparture;
  const scheduled = next.scheduledArrival ?? next.scheduledDeparture;
  const due = expected ? Date.parse(expected) : scheduled ? Date.parse(scheduled) + Math.max(0, train.lateMins ?? 0) * 60_000 : NaN;
  if (!Number.isFinite(due)) return;
  if (nowMs <= due + STALE_GRACE_MS) train.issues = train.issues.filter((i) => i.kind !== 'stale');
}

/** How far past due at its next stop a silent train can be before it's taken off the map. */
export const LOST_AFTER_MS = 20 * 60_000;
/** Without a timetable to judge by, a moving train silent this long is taken off the map. */
export const LOST_NO_TIMETABLE_MS = 60 * 60_000;

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('en-IE', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * A train Irish Rail has stopped reporting. Seen live: the 10:5x Connolly to
 * Rosslare "left Greystones" at 11:20 and was still reported that way at 13:02,
 * long after it had left the map (Greystones–Rosslare is one of the lines with
 * weak live coverage). If a moving train is more than LOST_AFTER_MS past due at
 * its next stop and nothing new has come in since it was due, its position is
 * a guess we can't make honestly: it's taken off the map and flagged.
 * Returns true if the train was taken off the map.
 */
export function retireLostTrain(train: Train, stops: StopTime[] | null, nowMs: number): boolean {
  const pos = train.position;
  const a = train.activity;
  if (!pos || !pos.moving || (a.kind !== 'departed' && a.kind !== 'passed')) return false;
  const since = Date.parse(pos.since);
  const lastPlace = a.kind === 'departed' ? `left ${a.from}` : `passed ${a.at}`;
  const next = stops?.find((s) => s.nodeId === pos.toId && s.kind !== 'timing') ?? stops?.find((s) => s.nodeId === pos.toId);
  const dueIso = next ? (next.expectedArrival ?? next.scheduledArrival ?? next.expectedDeparture ?? next.scheduledDeparture) : null;
  const due = dueIso ? Date.parse(dueIso) : NaN;
  let message: string;
  if (Number.isFinite(due)) {
    if (nowMs - due <= LOST_AFTER_MS || since > due) return false;
    const end = stops![stops!.length - 1]!;
    const endIso = end.expectedArrival ?? end.scheduledArrival;
    const finished = endIso && Date.parse(endIso) < nowMs;
    message = `Irish Rail hasn't reported this train since it ${lastPlace} at ${hhmm(pos.since)}. ` +
      `It was due at ${next!.name} by ${hhmm(dueIso!)}, so it's not shown on the map` +
      (finished ? ', and by the timetable it has finished its journey.' : '.');
  } else {
    if (nowMs - since <= LOST_NO_TIMETABLE_MS) return false;
    message = `Irish Rail hasn't reported this train since it ${lastPlace} at ${hhmm(pos.since)}, so it's not shown on the map.`;
  }
  train.issues = train.issues.filter((i) => i.kind !== 'stale');
  train.issues.push({ kind: 'lost', message });
  train.position = null;
  return true;
}

/** Times for the hop a train is currently on, derived from its movements. */
const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);

/** When the live feed reported a train at places that aren't on the map, by normalised name. */
export type SeenPlaces = ReadonlyMap<string, string>;
/** Where an off-map place is, as learned from other trains' timetables (PlaceBook.locate). */
export type LocatePlace = (name: string) => { from: string; to: string; frac: number } | null;

/**
 * Passing times for everywhere a train runs through without stopping between
 * `from` and `to`: the stations it skips, and the timing points and junctions
 * that aren't on the map at all (Killucan, Cherryville Junction, Mosney…).
 * Each gets the actual time once Irish Rail reports it (in the timetable, or
 * as a "Departed X" in the live feed: `seen`), otherwise the expected time,
 * otherwise the scheduled time shifted by how late the train is running.
 *
 * An off-map point is placed between the map nodes either side of it, as far
 * along as its timetabled time says (a train passing Killucan 9 minutes into
 * a 24-minute Enfield–Mullingar run is drawn 3/8 of the way along).
 */
function waypointsBetween(train: Train, stops: StopTime[], from: StopTime, to: StopTime | undefined, seen?: SeenPlaces, locate?: LocatePlace): Waypoint[] {
  if (!to || to.order <= from.order) return [];
  const pathList = train.position?.path ?? [];
  const path = new Set(pathList);
  const lateMs = Number.isFinite(ms(to.expectedArrival) - ms(to.scheduledArrival))
    ? ms(to.expectedArrival) - ms(to.scheduledArrival)
    : (train.lateMins ?? 0) * 60_000;
  const sched = (s: StopTime, leaving: boolean) =>
    ms(leaving ? s.scheduledDeparture ?? s.scheduledArrival : s.scheduledArrival ?? s.scheduledDeparture);
  const onPath = (s: StopTime) => !!s.nodeId && path.has(s.nodeId);
  const span = stops.filter((s) => s.order >= from.order && s.order <= to.order);
  const out: Waypoint[] = [];
  const listed = new Set(span.map((s) => normaliseName(s.name)));
  for (const s of span) {
    // Skipped stations (timing) and anything not on the map, whatever Irish Rail calls it.
    if (s.order === from.order || s.order === to.order || (s.kind !== 'timing' && s.nodeId)) continue;
    const seenAt = seen?.get(normaliseName(s.name));
    const actual = s.actualDeparture ?? s.actualArrival ?? seenAt ?? null;
    const expected = s.expectedDeparture ?? s.expectedArrival;
    const scheduled = s.scheduledDeparture ?? s.scheduledArrival;
    const at = actual ?? expected ?? (scheduled && Number.isFinite(ms(scheduled)) ? new Date(ms(scheduled) + lateMs).toISOString() : null);
    if (!at) continue;
    if (onPath(s)) { out.push({ nodeId: s.nodeId!, at, actual: !!actual }); continue; }
    // Not on the map: between the nearest map nodes either side, by timetable.
    const before = [...span].reverse().find((x) => x.order < s.order && onPath(x));
    const after = span.find((x) => x.order > s.order && onPath(x));
    if (!before || !after || pathList.indexOf(after.nodeId!) <= pathList.indexOf(before.nodeId!)) continue;
    const t0 = sched(before, true), t1 = sched(after, false), tp = sched(s, true);
    if (![t0, t1, tp].every(Number.isFinite) || t1 <= t0) continue;
    const frac = Math.min(0.95, Math.max(0.05, (tp - t0) / (t1 - t0)));
    out.push({ nodeId: before.nodeId!, next: after.nodeId!, frac: Math.round(frac * 1000) / 1000, at, actual: !!actual });
  }
  // Places the live feed reported this train at that its own timetable doesn't
  // list (North Strand Junction is often missing): placed from other trains' timetables.
  for (const [name, at] of seen ?? []) {
    if (listed.has(name)) continue;
    const where = locate?.(name);
    if (!where) continue;
    const i = pathList.indexOf(where.from), j = pathList.indexOf(where.to);
    if (i < 0 || j < 0 || Math.abs(i - j) !== 1) continue; // not on this run
    const [a, b, f] = i < j ? [where.from, where.to, where.frac] : [where.to, where.from, 1 - where.frac];
    if (Date.parse(at) < ms(from.actualDeparture ?? from.scheduledDeparture)) continue; // from an earlier run
    out.push({ nodeId: a, next: b, frac: Math.round(f * 1000) / 1000, at, actual: true });
  }
  // In order along the run (station waypoints sit at their node; others part way after theirs).
  const along = (w: Waypoint) => pathList.indexOf(w.nodeId) + (w.next ? w.frac ?? 0.5 : 0);
  return out.sort((x, y) => along(x) - along(y));
}

export function timingFor(train: Train, stops: StopTime[], seen?: SeenPlaces, locate?: LocatePlace): TrainTiming | null {
  const pos = train.position;
  if (!pos || !stops.length) return null;
  const from = stops.find((s) => s.nodeId === pos.fromId && s.kind !== 'timing');
  if (!from) {
    // Passing a station it doesn't call at: time from when it passed (Irish
    // Rail's actual time if it has one, else when we saw it) to the next call.
    const to = stops.find((s) => s.nodeId === pos.toId && s.kind !== 'timing');
    if (!pos.moving || !to) return null;
    const passed = stops.find((s) => s.nodeId === pos.fromId && s.kind === 'timing' && s.order < to.order);
    return {
      departedAt: passed?.actualDeparture ?? passed?.actualArrival ?? pos.since,
      nextScheduledArrival: to.scheduledArrival,
      nextExpectedArrival: to.expectedArrival,
      scheduledDeparture: null,
      expectedDeparture: null,
      waypoints: passed ? waypointsBetween(train, stops, passed, to, seen, locate) : [],
    };
  }
  // Heading for where its line leaves the map (it doesn't call there): time it by its passing time there.
  const to = stops.find((s) => s.nodeId === pos.toId && s.order > from.order && s.kind !== 'timing')
    ?? stops.find((s) => s.nodeId === pos.toId && s.order > from.order)
    ?? (pos.toId === pos.fromId ? from : undefined);
  return {
    departedAt: pos.moving ? from.actualDeparture : null,
    nextScheduledArrival: to && to !== from ? to.scheduledArrival : null,
    nextExpectedArrival: to && to !== from ? to.expectedArrival : null,
    scheduledDeparture: from.scheduledDeparture,
    expectedDeparture: from.expectedDeparture,
    waypoints: pos.moving && to && to !== from ? waypointsBetween(train, stops, from, to, seen, locate) : [],
  };
}

type Fetcher = (code: string, date: string) => Promise<string | null>;

/**
 * Cache of per-train movements. Fetched in the background when a train
 * departs a station (so the departure time is fresh), and on demand when
 * someone opens a train's panel.
 */
export class MovementsCache {
  private cache = new Map<string, { at: number; stops: StopTime[] }>();
  /** Called with every freshly fetched timetable (the PlaceBook learns from them). */
  onStops?: (stops: StopTime[]) => void;
  private inflight = new Map<string, Promise<StopTime[] | null>>();

  constructor(
    private fetcher: Fetcher,
    private stations: StationIndex,
    private shiftMs: () => number = () => 0,
  ) {}

  private key = (code: string, date: string) => `${date}|${code}`;

  peek(code: string, date: string) {
    return this.cache.get(this.key(code, date));
  }

  async get(code: string, date: string, maxAgeMs = 30_000): Promise<StopTime[] | null> {
    const k = this.key(code, date);
    const hit = this.cache.get(k);
    if (hit && Date.now() - hit.at < maxAgeMs) return hit.stops;
    let p = this.inflight.get(k);
    if (!p) {
      p = (async () => {
        try {
          const xml = await this.fetcher(code, date);
          if (xml == null) return null;
          const stops = parseMovementsXml(xml, this.stations, this.shiftMs());
          this.cache.set(k, { at: Date.now(), stops });
          this.onStops?.(stops);
          return stops;
        } finally {
          this.inflight.delete(k);
        }
      })();
      this.inflight.set(k, p);
    }
    return p.catch(() => hit?.stops ?? null);
  }

  /** Refresh the given trains with limited concurrency. */
  async refresh(items: { code: string; date: string }[], concurrency = 4): Promise<void> {
    const queue = [...items];
    const worker = async () => {
      for (let it = queue.shift(); it; it = queue.shift()) await this.get(it.code, it.date, 0);
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  }

  /** Forget trains no longer running. */
  retain(keys: Set<string>) {
    for (const k of this.cache.keys()) if (!keys.has(k)) this.cache.delete(k);
  }
}
