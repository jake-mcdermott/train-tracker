import { inflateRawSync } from 'node:zlib';
import { normaliseName, type ConnectionLeg, type ConnectionOption, type JourneyOption, type Network, type StopTime, type TimetableDeparture } from '@tt/shared';
import { dublinToIso } from './time.ts';

/**
 * The published Irish Rail timetable (GTFS, from the National Transport
 * Authority, CC BY 4.0). Irish Rail's live station boards only look 90
 * minutes ahead, so journeys further out come from here.
 */
export const GTFS_URL = 'https://www.transportforireland.ie/transitData/Data/GTFS_Irish_Rail.zip';

/** Time allowed to change trains (walking to another platform at a busy station). */
export const MIN_CHANGE_MS = 4 * 60_000;
/** Longest wait for a connecting train that's still worth suggesting. */
const MAX_WAIT_MS = 75 * 60_000;

/** Timetable stops further than this from every map station are ignored. */
const MATCH_METRES = 600;
/** A stop whose name matches a map station is that station if it's at least this close (our positions are approximate). */
const NAME_MATCH_METRES = 15_000;

interface TripStop { station: string; arr: number; dep: number; board: boolean; alight: boolean }
interface Trip { service: string; code: string; headsign: string; stops: TripStop[] }

export class Timetable {
  private trips: Trip[] = [];
  /** station id → [trip index, stop index] */
  private at = new Map<string, [number, number][]>();
  /** Irish Rail train code → trip indexes (a code runs on several days, under different trips). */
  private byCode = new Map<string, number[]>();
  private weekly = new Map<string, { days: boolean[]; from: string; to: string }>();
  private added = new Map<string, Set<string>>();
  private removed = new Map<string, Set<string>>();
  loadedAt: number | null = null;
  /** Last day the timetable covers (YYYYMMDD), for the health check. */
  validUntil: string | null = null;

  constructor(private net: Network) {}

  get size() { return this.trips.length; }

  /** Load from a GTFS zip. Throws if it isn't one. */
  load(zip: Buffer) {
    const files = unzip(zip, ['stops.txt', 'trips.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt']);
    if (!files['stop_times.txt'] || !files['trips.txt'] || !files['stops.txt']) throw new Error('not a GTFS zip');

    // Timetable stop → map station: by name ("Cork (Kent)" is Cork, "Dublin Connolly"
    // is Connolly) when it's in the right area, else the nearest within MATCH_METRES.
    const stations = Object.values(this.net.nodes).filter((n) => n.kind === 'station' && n.lat != null && n.lon != null) as
      { id: string; lat: number; lon: number; apiName: string; label?: string }[];
    const named = new Map<string, (typeof stations)[number]>();
    for (const st of stations) {
      named.set(normaliseName(st.apiName), st);
      if (st.label) named.set(normaliseName(st.label.replace(/\n/g, ' ')), st);
    }
    const stationOf = new Map<string, string>();
    for (const s of csv(files['stops.txt'])) {
      const lat = Number(s.stop_lat), lon = Number(s.stop_lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const name = s.stop_name ?? '';
      const byName = [name, name.replace(/\s*\(.*\)\s*/g, ' ')]
        .map((n) => named.get(normaliseName(n)))
        .find((st) => st && metres(lat, lon, st.lat, st.lon) < NAME_MATCH_METRES);
      if (byName) { stationOf.set(s.stop_id!, byName.id); continue; }
      let best: string | null = null, bestM = MATCH_METRES;
      for (const st of stations) {
        const m = metres(lat, lon, st.lat, st.lon);
        if (m < bestM) { bestM = m; best = st.id; }
      }
      if (best) stationOf.set(s.stop_id!, best);
    }

    const weekly = new Map<string, { days: boolean[]; from: string; to: string }>();
    let until = '';
    for (const c of csv(files['calendar.txt'] ?? '')) {
      const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map((d) => c[d] === '1');
      weekly.set(c.service_id!, { days, from: c.start_date!, to: c.end_date! });
      if (c.end_date! > until) until = c.end_date!;
    }
    const added = new Map<string, Set<string>>(), removed = new Map<string, Set<string>>();
    for (const c of csv(files['calendar_dates.txt'] ?? '')) {
      const into = c.exception_type === '1' ? added : removed;
      if (!into.has(c.date!)) into.set(c.date!, new Set());
      into.get(c.date!)!.add(c.service_id!);
      if (c.exception_type === '1' && c.date! > until) until = c.date!;
    }

    const tripIdx = new Map<string, number>();
    const trips: Trip[] = [];
    for (const t of csv(files['trips.txt'])) {
      tripIdx.set(t.trip_id!, trips.length);
      trips.push({ service: t.service_id!, code: (t.trip_short_name ?? '').trim(), headsign: (t.trip_headsign ?? '').trim(), stops: [] });
    }
    const seq: number[][] = trips.map(() => []);
    for (const r of csv(files['stop_times.txt'])) {
      const i = tripIdx.get(r.trip_id!);
      const station = stationOf.get(r.stop_id!);
      if (i == null || !station) continue;
      const arr = secs(r.arrival_time), dep = secs(r.departure_time);
      if (arr == null && dep == null) continue;
      trips[i]!.stops.push({ station, arr: arr ?? dep!, dep: dep ?? arr!, board: r.pickup_type !== '1', alight: r.drop_off_type !== '1' });
      seq[i]!.push(Number(r.stop_sequence));
    }
    const at = new Map<string, [number, number][]>();
    trips.forEach((t, i) => {
      // stop_times.txt isn't guaranteed to be in order.
      const order = t.stops.map((_, k) => k).sort((a, b) => seq[i]![a]! - seq[i]![b]!);
      t.stops = order.map((k) => t.stops[k]!);
      t.stops.forEach((s, k) => {
        if (!at.has(s.station)) at.set(s.station, []);
        at.get(s.station)!.push([i, k]);
      });
    });

    const byCode = new Map<string, number[]>();
    trips.forEach((t, i) => { if (t.code) byCode.set(t.code, [...(byCode.get(t.code) ?? []), i]); });

    Object.assign(this, { trips, at, byCode, weekly, added, removed, loadedAt: Date.now(), validUntil: until || null });
  }

  /**
   * Direct trains from one station to another leaving between two instants,
   * soonest first. A train must be timetabled to pick up at the first and set
   * down at the second.
   */
  journeys(fromId: string, toId: string, afterMs: number, untilMs: number): JourneyOption[] {
    const out: JourneyOption[] = [];
    const here = this.at.get(fromId) ?? [];
    // Service days that could have trains in the window (GTFS times run past 24:00).
    for (const day of serviceDays(afterMs, untilMs)) {
      const running = (service: string) => this.runs(service, day.ymd);
      for (const [ti, si] of here) {
        const t = this.trips[ti]!, a = t.stops[si]!;
        if (!a.board || !running(t.service)) continue;
        const leaves = day.noonMs - 12 * 3600_000 + a.dep * 1000;
        if (leaves < afterMs || leaves > untilMs) continue;
        const b = t.stops.slice(si + 1).find((s) => s.station === toId && s.alight);
        if (!b) continue;
        const arrives = day.noonMs - 12 * 3600_000 + b.arr * 1000;
        const last = t.stops[t.stops.length - 1]!;
        const dep = new Date(leaves).toISOString(), arr = new Date(arrives).toISOString();
        out.push({
          trainCode: t.code, date: day.trainDate,
          origin: this.nameOf(t.stops[0]!.station), destination: t.headsign || this.nameOf(last.station),
          trainType: '', departs: dep, scheduledDeparture: dep, arrives: arr, scheduledArrival: arr,
          lateMins: null, minutes: Math.round((arrives - leaves) / 60_000), timetabled: true,
        });
      }
    }
    out.sort((x, y) => Date.parse(x.departs!) - Date.parse(y.departs!));
    // The same train can appear under two trip ids (e.g. a timetable change mid-week).
    return out.filter((j, i) => i === 0 || j.departs !== out[i - 1]!.departs || j.destination !== out[i - 1]!.destination);
  }

  /**
   * Trains leaving a station between two instants, soonest first: ones
   * timetabled to pick up there that don't end their journey there.
   */
  departures(stationId: string, afterMs: number, untilMs: number): TimetableDeparture[] {
    const out: TimetableDeparture[] = [];
    for (const day of serviceDays(afterMs, untilMs)) {
      for (const [ti, si] of this.at.get(stationId) ?? []) {
        const t = this.trips[ti]!, a = t.stops[si]!;
        if (!a.board || si === t.stops.length - 1 || !this.runs(t.service, day.ymd)) continue;
        const start = day.noonMs - 12 * 3600_000;
        const leaves = start + a.dep * 1000;
        if (leaves < afterMs || leaves > untilMs) continue;
        out.push({
          trainCode: t.code, date: day.trainDate,
          origin: this.nameOf(t.stops[0]!.station), destination: t.headsign || this.nameOf(t.stops.at(-1)!.station),
          originTime: hhmm.format(new Date(start + t.stops[0]!.dep * 1000)), departs: new Date(leaves).toISOString(),
        });
      }
    }
    out.sort((x, y) => Date.parse(x.departs) - Date.parse(y.departs));
    // The same train can appear under two trip ids (e.g. a timetable change mid-week).
    return out.filter((j, i) => i === 0 || j.departs !== out[i - 1]!.departs || j.destination !== out[i - 1]!.destination);
  }

  /**
   * Journeys from one station to another with one change of train, leaving
   * between two instants: for each train out of `fromId`, the best way on to
   * `toId` (earliest arrival) from any station it calls at, allowing at least
   * `minChangeMs` to change. Journeys beaten by another (one leaving no earlier
   * and arriving no later) are dropped, so detours never show.
   *
   * Same arrival: for the same second train, change at the first station where
   * you can catch it, rather than riding on and coming back through that
   * station on it (Clonsilla to Malahide was changing at Grand Canal Dock for a
   * DART that passes Connolly ten minutes later). Between different second
   * trains, the shorter wait.
   */
  connections(fromId: string, toId: string, afterMs: number, untilMs: number, minChangeMs = MIN_CHANGE_MS): ConnectionOption[] {
    const days = serviceDays(afterMs, untilMs + MAX_WAIT_MS + 6 * 3600_000);
    const best: ConnectionOption[] = [];
    // Which trips set down at the destination, and at which of their stops (worked out once).
    const reaches = new Map<number, number>();
    for (const [ti, si] of this.at.get(toId) ?? []) if (this.trips[ti]!.stops[si]!.alight) reaches.set(ti, Math.max(reaches.get(ti) ?? -1, si));
    for (const day of days) {
      const start = day.noonMs - 12 * 3600_000;
      for (const [ti, si] of this.at.get(fromId) ?? []) {
        const t1 = this.trips[ti]!, a = t1.stops[si]!;
        if (!a.board || !this.runs(t1.service, day.ymd)) continue;
        const leaves = start + a.dep * 1000;
        if (leaves < afterMs || leaves > untilMs) continue;
        // A train that goes there itself is a direct train, not a change.
        if ((reaches.get(ti) ?? -1) > si) continue;
        let pick: ConnectionOption | null = null;
        let pickTrain = '';
        for (let k = si + 1; k < t1.stops.length; k++) {
          const x = t1.stops[k]!;
          if (!x.alight || x.station === fromId) continue;
          const atX = start + x.arr * 1000;
          for (const [tj, sj] of this.at.get(x.station) ?? []) {
            const ci = reaches.get(tj) ?? -1;
            if (ci <= sj || tj === ti) continue;
            const t2 = this.trips[tj]!, b = t2.stops[sj]!, c = t2.stops[ci]!;
            if ((t2.code && t2.code === t1.code) || !b.board) continue;
            // The second train can run on this service day or the next (changing after midnight).
            for (const d2 of days) {
              if (d2.noonMs < day.noonMs || d2.noonMs - day.noonMs > 36 * 3600_000 || !this.runs(t2.service, d2.ymd)) continue;
              const start2 = d2.noonMs - 12 * 3600_000;
              const out = start2 + b.dep * 1000;
              if (out < atX + minChangeMs || out > atX + MAX_WAIT_MS) continue;
              const arrives = start2 + c.arr * 1000;
              // Earliest arrival. Same arrival: the same second train is kept where it was
              // first caught (stations come in order, so that's the earliest change); a
              // different one only for a shorter wait.
              const train2 = `${tj}|${d2.ymd}`;
              if (pick) {
                const pickArr = Date.parse(pick.arrives);
                if (arrives > pickArr) continue;
                if (arrives === pickArr && (train2 === pickTrain || out - atX >= pick.changeMins * 60_000)) continue;
              }
              pickTrain = train2;
              pick = {
                legs: [
                  this.leg(t1, si, k, start, day.trainDate, fromId, x.station),
                  this.leg(t2, sj, ci, start2, d2.trainDate, x.station, toId),
                ],
                via: x.station, changeMins: Math.round((out - atX) / 60_000),
                departs: new Date(leaves).toISOString(), arrives: new Date(arrives).toISOString(),
                minutes: Math.round((arrives - leaves) / 60_000), timetabled: true,
              };
            }
          }
        }
        if (pick) best.push(pick);
      }
    }
    // Keep only journeys nothing beats: none leaves no earlier and arrives no later.
    const ms = (iso: string) => Date.parse(iso);
    const kept = best.filter((j) => !best.some((o) => o !== j
      && ms(o.departs) >= ms(j.departs) && ms(o.arrives) <= ms(j.arrives)
      && (ms(o.departs) > ms(j.departs) || ms(o.arrives) < ms(j.arrives) || o.changeMins < j.changeMins)));
    kept.sort((x, y) => ms(x.departs) - ms(y.departs) || ms(x.arrives) - ms(y.arrives));
    // The same pair of trains can appear twice (a trip listed under two ids).
    return kept.filter((j, i) => i === 0 || j.departs !== kept[i - 1]!.departs || j.arrives !== kept[i - 1]!.arrives);
  }

  private leg(t: Trip, i: number, j: number, start: number, trainDate: string, from: string, to: string): ConnectionLeg {
    const dep = new Date(start + t.stops[i]!.dep * 1000).toISOString(), arr = new Date(start + t.stops[j]!.arr * 1000).toISOString();
    return {
      trainCode: t.code, date: trainDate, origin: this.nameOf(t.stops[0]!.station),
      destination: t.headsign || this.nameOf(t.stops.at(-1)!.station), trainType: '',
      departs: dep, scheduledDeparture: dep, arrives: arr, scheduledArrival: arr, lateMins: null,
      minutes: Math.round((Date.parse(arr) - Date.parse(dep)) / 60_000), timetabled: true, from, to,
    };
  }

  /** The timetabled trip for a train code on a day (Irish Rail's date, "01 Nov 2026"), if it runs then. */
  private tripOn(code: string, trainDate: string): Trip | undefined {
    const ymd = ymdOf(trainDate);
    if (!ymd) return undefined;
    return (this.byCode.get(code.trim().toUpperCase()) ?? []).map((i) => this.trips[i]!).find((t) => this.runs(t.service, ymd));
  }

  /** Whether this train is timetabled to run on this day. */
  knows(code: string, trainDate: string): boolean {
    return !!this.tripOn(code, trainDate);
  }

  /**
   * A timetabled train's stops on the map, with scheduled times only: for a
   * train that isn't running yet when Irish Rail has no stop list for it.
   * (Stops off the map aren't kept in the timetable.)
   */
  stopsFor(code: string, trainDate: string): StopTime[] | null {
    const t = this.tripOn(code, trainDate);
    const noon = Date.parse(dublinToIso(trainDate, '12:00:00') ?? '');
    if (!t || !t.stops.length || !Number.isFinite(noon)) return null;
    const iso = (secs: number) => new Date(noon - 12 * 3600_000 + secs * 1000).toISOString();
    const last = t.stops.length - 1;
    return t.stops.map((s, k): StopTime => ({
      code: s.station, name: this.nameOf(s.station), order: k + 1,
      kind: k === 0 ? 'origin' : k === last ? 'destination' : 'stop',
      scheduledArrival: k === 0 ? null : iso(s.arr), scheduledDeparture: k === last ? null : iso(s.dep),
      expectedArrival: null, expectedDeparture: null, actualArrival: null, actualDeparture: null,
      stopType: null, nodeId: s.station, suspect: false,
    }));
  }

  private runs(service: string, ymd: string): boolean {
    if (this.removed.get(ymd)?.has(service)) return false;
    if (this.added.get(ymd)?.has(service)) return true;
    const w = this.weekly.get(service);
    if (!w || ymd < w.from || ymd > w.to) return false;
    const y = +ymd.slice(0, 4), m = +ymd.slice(4, 6) - 1, d = +ymd.slice(6, 8);
    return w.days[(new Date(Date.UTC(y, m, d)).getUTCDay() + 6) % 7]!;
  }

  private nameOf(id: string) {
    const n = this.net.nodes[id];
    return n && n.kind === 'station' ? (n.label ?? n.apiName).replace(/\n/g, ' ') : id;
  }
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dublinDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' });
const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** When the railway's day ends (03:00 Irish time; late trains run past midnight): the next one after `nowMs`. */
export function endOfServiceDay(nowMs: number): number {
  for (let k = 0; k < 3; k++) {
    const [y, m, d] = dublinDate.format(new Date(nowMs + k * 86400_000)).split('-');
    const end = Date.parse(dublinToIso(`${d} ${MON[Number(m) - 1]} ${y}`, '03:00:00')!);
    if (end > nowMs) return end;
  }
  return nowMs + 24 * 3600_000;
}

/** Irish calendar days from the day before `fromMs` to the day of `toMs`. */
function serviceDays(fromMs: number, toMs: number) {
  const days: { ymd: string; trainDate: string; noonMs: number }[] = [];
  const [y, m, d] = dublinDate.format(new Date(fromMs - 86400_000)).split('-').map(Number) as [number, number, number];
  for (let k = 0; ; k++) {
    const dt = new Date(Date.UTC(y, m - 1, d + k));
    const trainDate = `${String(dt.getUTCDate()).padStart(2, '0')} ${MON[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
    // GTFS times count from "noon minus 12 hours", which stays right across a clock change.
    const noonMs = Date.parse(dublinToIso(trainDate, '12:00:00')!);
    if (noonMs - 12 * 3600_000 > toMs) break;
    days.push({ ymd: dt.toISOString().slice(0, 10).replace(/-/g, ''), trainDate, noonMs });
  }
  return days;
}

/** "01 Nov 2026" → "20261101". */
function ymdOf(trainDate: string): string | null {
  const m = /^(\d{1,2})\s+([A-Za-z]{3})\w*\s+(\d{4})$/.exec(trainDate.trim());
  const mon = m ? MON.findIndex((x) => x.toLowerCase() === m[2]!.toLowerCase()) : -1;
  return m && mon >= 0 ? `${m[3]}${String(mon + 1).padStart(2, '0')}${m[1]!.padStart(2, '0')}` : null;
}

function secs(hms: string | undefined): number | null {
  const m = /^\s*(\d{1,2}):(\d{2}):(\d{2})\s*$/.exec(hms ?? '');
  return m ? +m[1]! * 3600 + +m[2]! * 60 + +m[3]! : null;
}

function metres(lat1: number, lon1: number, lat2: number, lon2: number) {
  const r = Math.PI / 180;
  const x = (lon2 - lon1) * r * Math.cos(((lat1 + lat2) / 2) * r), y = (lat2 - lat1) * r;
  return Math.hypot(x, y) * 6_371_000;
}

/** CSV with a header row → objects. Handles quoted fields and a UTF-8 BOM. */
export function csv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false;
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  if (!head) return [];
  const keys = head.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

/** Just enough of the zip format to read the named files (stored or deflated). */
export function unzip(buf: Buffer, want: string[]): Record<string, string> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: Record<string, string> = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip directory');
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen).replace(/^.*\//, '');
    p += 46 + nameLen + extraLen + commentLen;
    if (!want.includes(name)) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    out[name] = (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  }
  return out;
}
