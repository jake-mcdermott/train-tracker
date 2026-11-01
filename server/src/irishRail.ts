/**
 * Thin client for https://api.irishrail.ie/realtime/ (XML over GET).
 * Only the endpoints the app uses so far are wrapped; see README for the rest.
 *
 * The responses are flat lists of <objXxx> records containing only text
 * fields, so a small purpose-built parser is enough — no XML dependency.
 */

const BASE = 'https://api.irishrail.ie/realtime/realtime.asmx';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === '#'
      ? String.fromCodePoint(e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : ENTITIES[e] ?? m);

/** Extract every <recordTag>…</recordTag> as a flat map of child tag → trimmed text. */
export function parseRecords(xml: string, recordTag: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  const rec = new RegExp(`<${recordTag}>([\\s\\S]*?)</${recordTag}>`, 'g');
  const field = /<(\w+)\s*\/>|<(\w+)>([\s\S]*?)<\/\2>/g;
  for (const m of xml.matchAll(rec)) {
    const obj: Record<string, string> = {};
    for (const f of m[1]!.matchAll(field)) {
      if (f[1]) obj[f[1]] = '';
      else obj[f[2]!] = decode(f[3]!.trim());
    }
    out.push(obj);
  }
  return out;
}

export interface RawTrainPosition {
  TrainStatus: string;
  TrainLatitude: string;
  TrainLongitude: string;
  TrainCode: string;
  TrainDate: string;
  PublicMessage: string;
  Direction: string;
}

export function parseCurrentTrainsXml(xml: string): RawTrainPosition[] {
  return parseRecords(xml, 'objTrainPositions') as unknown as RawTrainPosition[];
}

async function getXml(path: string, timeoutMs = 10_000): Promise<string> {
  const res = await fetch(`${BASE}/${path}`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'train-tracker (jake.ie)' },
  });
  if (!res.ok) throw new Error(`Irish Rail ${path}: HTTP ${res.status}`);
  return res.text();
}

export async function fetchCurrentTrains(): Promise<RawTrainPosition[]> {
  return parseCurrentTrainsXml(await getXml('getCurrentTrainsXML'));
}

/** Per-stop schedule + actuals for one train. `date` like "03 Oct 2026". */
export async function fetchTrainMovementsXml(code: string, date: string): Promise<string> {
  const q = new URLSearchParams({ TrainId: code, TrainDate: date });
  return getXml(`getTrainMovementsXML?${q}`);
}

/** Every station Irish Rail knows: its code, name and position. */
export async function fetchAllStations(): Promise<{ code: string; name: string; lat: number; lon: number }[]> {
  return parseRecords(await getXml('getAllStationsXML', 20_000), 'objStation').map((r) => ({
    code: r.StationCode ?? '', name: r.StationDesc ?? '', lat: Number(r.StationLatitude), lon: Number(r.StationLongitude),
  })).filter((s) => s.code);
}

/** Trains due at a station in the next `mins` minutes (5–90). */
export async function fetchStationBoardXml(code: string, mins: number): Promise<string> {
  const q = new URLSearchParams({ StationCode: code, NumMins: String(Math.min(90, Math.max(5, mins))) });
  return getXml(`getStationDataByCodeXML_WithNumMins?${q}`);
}
