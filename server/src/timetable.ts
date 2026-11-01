import { inflateRawSync } from 'node:zlib';
import { normaliseName, type JourneyOption, type Network } from '@tt/shared';
import { dublinToIso } from './time.ts';

/**
 * The published Irish Rail timetable (GTFS, from the National Transport
 * Authority, CC BY 4.0). Irish Rail's live station boards only look 90
 * minutes ahead, so journeys further out come from here.
 */
export const GTFS_URL = 'https://www.transportforireland.ie/transitData/Data/GTFS_Irish_Rail.zip';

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

    Object.assign(this, { trips, at, weekly, added, removed, loadedAt: Date.now(), validUntil: until || null });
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
