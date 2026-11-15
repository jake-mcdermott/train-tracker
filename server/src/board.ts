import type { BoardEntry, StationBoard, StopKind } from '@tt/shared';
import { readdir, readFile } from 'node:fs/promises';
import { parseRecords } from './irishRail.ts';
import { dublinToIso, hourOf } from './time.ts';

const KIND: Record<string, StopKind> = { O: 'origin', S: 'stop', T: 'timing', D: 'destination' };

/** Expected times more than this far ahead of schedule are dropped (same glitch as A904). */
const EARLY_LIMIT_MS = 10 * 60_000;

const num = (s: string | undefined) => {
  if (s == null || s.trim() === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/**
 * getStationDataByCodeXML_WithNumMins → BoardEntry[]. Observed fields per row:
 * Servertime, Traincode, Stationfullname, Stationcode, Querytime, Traindate,
 * Origin, Destination, Origintime, Destinationtime, Status, Lastlocation,
 * Duein, Late, Exparrival, Expdepart, Scharrival, Schdepart, Direction,
 * Traintype, Locationtype (O/S/T/D). Times are "HH:MM"; "00:00" = none.
 */
export function parseStationBoardXml(xml: string, shiftMs = 0): { name: string; entries: BoardEntry[] } {
  const rows = parseRecords(xml, 'objStationData');
  const entries = rows.map((r): BoardEntry => {
    const date = r.Traindate ?? '';
    const originHour = hourOf(r.Origintime) ?? 12;
    const t = (hm: string | undefined) => {
      if (!hm || hm === '00:00') return null;
      const h = hourOf(hm);
      const iso = dublinToIso(date, hm, originHour >= 18 && h != null && h < 6 ? 1 : 0);
      return iso && shiftMs ? new Date(Date.parse(iso) + shiftMs).toISOString() : iso;
    };
    const e: BoardEntry = {
      trainCode: (r.Traincode ?? '').trim(),
      date,
      origin: r.Origin ?? '',
      destination: r.Destination ?? '',
      originTime: r.Origintime || null,
      destinationTime: r.Destinationtime || null,
      status: r.Status ?? '',
      lastLocation: r.Lastlocation || null,
      dueInMins: num(r.Duein),
      lateMins: num(r.Late),
      scheduledArrival: t(r.Scharrival),
      scheduledDeparture: t(r.Schdepart),
      expectedArrival: t(r.Exparrival),
      expectedDeparture: t(r.Expdepart),
      direction: r.Direction ?? '',
      trainType: r.Traintype ?? '',
      kind: KIND[r.Locationtype ?? ''] ?? 'stop',
      suspect: false,
    };
    const early = (exp: string | null, sch: string | null) => !!exp && !!sch && Date.parse(sch) - Date.parse(exp) > EARLY_LIMIT_MS;
    if (early(e.expectedArrival, e.scheduledArrival)) { e.expectedArrival = null; e.suspect = true; }
    if (early(e.expectedDeparture, e.scheduledDeparture)) { e.expectedDeparture = null; e.suspect = true; }
    if (e.lateMins != null && e.lateMins < -10) { e.lateMins = null; e.suspect = true; }
    return e;
  });
  const when = (e: BoardEntry) =>
    Date.parse(e.expectedDeparture ?? e.expectedArrival ?? e.scheduledDeparture ?? e.scheduledArrival ?? '') || Infinity;
  entries.sort((a, b) => when(a) - when(b));
  return { name: rows[0]?.Stationfullname ?? '', entries };
}

type Fetcher = (code: string) => Promise<string | null>;

/** Short-lived per-station cache so many viewers share one upstream call. */
export class BoardCache {
  private cache = new Map<string, { at: number; board: StationBoard }>();
  private inflight = new Map<string, Promise<StationBoard | null>>();

  /**
   * ttlMs: younger than this, a board is just returned. staleMs: younger than this, it's
   * returned at once and a fresh one fetched behind it for next time, so opening a station
   * seen in the last minute never waits on Irish Rail. Older: wait for the fetch.
   */
  constructor(private fetcher: Fetcher, private minutes: number, private shiftMs: () => number = () => 0, private ttlMs = 20_000, private staleMs = 60_000) {}

  async get(code: string, fallbackName: string): Promise<StationBoard | null> {
    const hit = this.cache.get(code);
    const age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < this.ttlMs) return hit.board;
    const p = this.refresh(code, fallbackName);
    if (hit && age < this.staleMs) {
      p.catch(() => {});
      return hit.board;
    }
    return p.catch(() => hit?.board ?? null);
  }

  /** Fetch a station's board (once, however many ask at the same time). */
  private refresh(code: string, fallbackName: string): Promise<StationBoard | null> {
    let p = this.inflight.get(code);
    if (!p) {
      p = (async () => {
        try {
          const xml = await this.fetcher(code);
          if (xml == null) return null;
          const { name, entries } = parseStationBoardXml(xml, this.shiftMs());
          const board: StationBoard = { code, name: name || fallbackName, fetchedAt: new Date().toISOString(), minutes: this.minutes, entries };
          this.cache.set(code, { at: Date.now(), board });
          // Keep the cache from growing without bound.
          if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value!);
          return board;
        } finally {
          this.inflight.delete(code);
        }
      })();
      this.inflight.set(code, p);
    }
    return p;
  }
}

/**
 * Fixture mode has no station feed, so build one from the sample timetables
 * (fixtures/movements/*.xml): every train that hasn't yet left the station.
 */
export async function fixtureBoardXml(dir: URL, code: string): Promise<string> {
  const hm = (t: string | undefined) => (t && t !== '00:00:00' ? t.slice(0, 5) : '00:00');
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const mins = (a?: string, b?: string) =>
    a && b && a !== '00:00:00' && b !== '00:00:00' ? Math.round((Date.parse(`1970-01-01T${a}Z`) - Date.parse(`1970-01-01T${b}Z`)) / 60000) : '';
  const rows: string[] = [];
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.xml'))) {
    const stops = parseRecords(await readFile(new URL(f, dir), 'utf8'), 'objTrainMovements');
    const here = stops.find((r) => r.LocationCode?.trim() === code && r.LocationType !== 'T' && !r.Departure);
    if (!here) continue;
    const first = stops[0]!, last = stops.at(-1)!;
    rows.push(`<objStationData><Traincode>${here.TrainCode}</Traincode><Stationfullname>${esc(here.LocationFullName ?? '')}</Stationfullname>
      <Traindate>${here.TrainDate}</Traindate><Origin>${esc(first.LocationFullName ?? '')}</Origin><Destination>${esc(last.LocationFullName ?? '')}</Destination>
      <Origintime>${hm(first.ScheduledDeparture)}</Origintime><Destinationtime>${hm(last.ScheduledArrival)}</Destinationtime>
      <Status>En Route</Status><Lastlocation></Lastlocation><Duein></Duein>
      <Late>${mins(here.ExpectedArrival, here.ScheduledArrival) || mins(here.ExpectedDeparture, here.ScheduledDeparture)}</Late>
      <Exparrival>${hm(here.ExpectedArrival)}</Exparrival><Expdepart>${hm(here.ExpectedDeparture)}</Expdepart>
      <Scharrival>${hm(here.ScheduledArrival)}</Scharrival><Schdepart>${hm(here.ScheduledDeparture)}</Schdepart>
      <Direction></Direction><Traintype>${here.TrainCode?.startsWith('E') ? 'DART' : 'Train'}</Traintype><Locationtype>${here.LocationType}</Locationtype></objStationData>`);
  }
  return `<ArrayOfObjStationData>${rows.join('')}</ArrayOfObjStationData>`;
}
