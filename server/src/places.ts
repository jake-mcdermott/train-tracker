import { normaliseName } from '@tt/shared';
import type { StopTime } from '@tt/shared';

/**
 * Every place Irish Rail reports trains at that isn't a station on the map:
 * junctions, timing points, closed stations (Killucan, Cherryville Junction,
 * Mosney, North Strand Junction, HSTNW…).
 *
 * Learned as the server runs, from two sources:
 *  - timetables (getTrainMovementsXML): a timing point listed between two map
 *    stations is placed between them, as far along as its timetabled time says.
 *    Many trains' timetables give many readings; the average is kept.
 *  - the live feed: "Departed North Strand Junction next stop Connolly" names a
 *    place even when no timetable lists it (counted, and placed once a
 *    timetable does).
 *
 * Positioning uses it for places a train's own timetable leaves out. The full
 * list is at /trains/api/places.
 */
export interface PlaceInfo {
  name: string;
  codes: string[];
  /** Where it is: between map nodes `from` and `to`, `frac` of the way along. */
  between: { from: string; to: string; frac: number } | null;
  /** How many timetables placed it (the average of their readings is `frac`). */
  timetableReadings: number;
  /** How many times the live feed reported a train there. */
  feedReports: number;
  lastSeen: string;
}

interface Entry {
  name: string;
  codes: Set<string>;
  readings: Map<string, { n: number; sum: number }>; // per "from|to"
  feedReports: number;
  lastSeen: string;
}

const ms = (iso: string | null) => (iso ? Date.parse(iso) : NaN);

export class PlaceBook {
  private places = new Map<string, Entry>();

  private entry(name: string): Entry {
    const k = normaliseName(name);
    let e = this.places.get(k);
    if (!e) this.places.set(k, (e = { name, codes: new Set(), readings: new Map(), feedReports: 0, lastSeen: new Date().toISOString() }));
    return e;
  }

  /** Learn the off-map points in one train's timetable. */
  learnFromTimetable(stops: StopTime[]) {
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i]!;
      if (s.nodeId) continue;
      // The map nodes either side of it in this train's run.
      let b = i - 1; while (b >= 0 && !stops[b]!.nodeId) b--;
      let a = i + 1; while (a < stops.length && !stops[a]!.nodeId) a++;
      const before = stops[b], after = stops[a];
      if (!before || !after || before.nodeId === after.nodeId) continue; // off the map, or at its edge
      const t0 = ms(before.scheduledDeparture ?? before.scheduledArrival);
      const t1 = ms(after.scheduledArrival ?? after.scheduledDeparture);
      const tp = ms(s.scheduledDeparture ?? s.scheduledArrival);
      if (![t0, t1, tp].every(Number.isFinite) || t1 <= t0 || tp < t0 || tp > t1) continue;
      const e = this.entry(s.name);
      if (s.code) e.codes.add(s.code);
      e.lastSeen = new Date().toISOString();
      // Store in a canonical direction, so trains both ways agree.
      const [from, to, f] = before.nodeId! < after.nodeId! ? [before.nodeId!, after.nodeId!, (tp - t0) / (t1 - t0)] : [after.nodeId!, before.nodeId!, (t1 - tp) / (t1 - t0)];
      const r = e.readings.get(`${from}|${to}`) ?? { n: 0, sum: 0 };
      if (r.n < 1000) { r.n++; r.sum += f; }
      e.readings.set(`${from}|${to}`, r);
    }
  }

  /** The live feed reported a train at this off-map place. */
  noteFeed(name: string) {
    const e = this.entry(name);
    e.feedReports++;
    e.lastSeen = new Date().toISOString();
  }

  /** Where a named place is, if any timetable has placed it. */
  locate(name: string): { from: string; to: string; frac: number } | null {
    const e = this.places.get(normaliseName(name));
    return e ? best(e) : null;
  }

  list(): PlaceInfo[] {
    return [...this.places.values()]
      .map((e) => ({
        name: e.name, codes: [...e.codes].sort(), between: best(e),
        timetableReadings: [...e.readings.values()].reduce((n, r) => n + r.n, 0),
        feedReports: e.feedReports, lastSeen: e.lastSeen,
      }))
      .sort((x, y) => (y.feedReports + y.timetableReadings) - (x.feedReports + x.timetableReadings) || x.name.localeCompare(y.name));
  }
}

/** The pair of nodes most timetables put it between, and the average position there. */
function best(e: Entry): PlaceInfo['between'] {
  let top: [string, { n: number; sum: number }] | null = null;
  for (const kv of e.readings) if (!top || kv[1].n > top[1].n) top = kv;
  if (!top) return null;
  const [from, to] = top[0].split('|') as [string, string];
  return { from, to, frac: Math.round((top[1].sum / top[1].n) * 1000) / 1000 };
}
