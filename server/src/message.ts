import type { TrainActivity } from '@tt/shared';

/**
 * Parses Irish Rail's free-text PublicMessage. Observed formats
 * (lines separated by a literal "\n" in the XML):
 *
 *   N: "E956\nDun Laoghaire to Howth\nExpected Departure 09:48"
 *   R: "E857\n09:33 - Dun Laoghaire to Malahide (4 mins late)\nDeparted Seapoint next stop Blackrock"
 *   R: "E856\n09:03 - Dun Laoghaire to Malahide (0 mins late)\nArrived Harmonstown next stop Raheny"
 *   T: "E409\n08:46 - Howth to Dun Laoghaire(2 mins late)\nTERMINATED Dun Laoghaire at 09:41"
 */
export interface ParsedMessage {
  origin: string | null;
  destination: string | null;
  originTime: string | null;
  lateMins: number | null;
  activity: TrainActivity;
}

const ROUTE_RE = /^(?:(\d{1,2}:\d{2})\s*-\s*)?(.+?)\s+to\s+(.+?)\s*(?:\((-?\d+)\s*mins?\s+late\))?$/i;
const EXPECTED_RE = /^Expected Departure\s+(\d{1,2}:\d{2})/i;
const MOVING_RE = /^(Departed|Arrived)\s+(.+?)\s+next stop\s+(.+)$/i;
const TERMINATED_RE = /^TERMINATED\s+(.+?)\s+at\s+(\d{1,2}:\d{2})/i;

export function splitMessage(msg: string): string[] {
  return msg.split(/\\n|\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export function parsePublicMessage(msg: string): ParsedMessage {
  const [, routeLine = '', statusLine = ''] = splitMessage(msg);
  const out: ParsedMessage = { origin: null, destination: null, originTime: null, lateMins: null, activity: { kind: 'unknown' } };

  const r = ROUTE_RE.exec(routeLine);
  if (r) {
    out.originTime = r[1] ?? null;
    out.origin = r[2]!.trim();
    out.destination = r[3]!.trim();
    out.lateMins = r[4] != null ? Number(r[4]) : null;
  }

  let m: RegExpExecArray | null;
  if ((m = EXPECTED_RE.exec(statusLine)) && out.origin) {
    out.activity = { kind: 'expected', at: out.origin, departureTime: m[1]! };
  } else if ((m = MOVING_RE.exec(statusLine))) {
    out.activity = m[1]!.toLowerCase() === 'departed'
      ? { kind: 'departed', from: m[2]!.trim(), next: m[3]!.trim() }
      : { kind: 'arrived', at: m[2]!.trim(), next: m[3]!.trim() };
  } else if ((m = TERMINATED_RE.exec(statusLine))) {
    out.activity = { kind: 'terminated', at: m[1]!.trim(), time: m[2]! };
  }
  return out;
}
