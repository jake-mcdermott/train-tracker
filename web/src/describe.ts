import type { Network, Train } from '@tt/shared';
import { SERVICE_LABEL, shortName } from './format.ts';
import { stoppedAt } from './trainPosition.ts';

/** Plain-English labels for a train, shared by the hover label, the chooser and the panel. */

export function isEnterprise(t: Train): boolean {
  return /belfast/i.test(`${t.origin ?? ''} ${t.destination ?? ''}`);
}

export function trainKind(t: Train): string {
  return isEnterprise(t) ? 'Enterprise' : SERVICE_LABEL[t.service];
}

/** "Commuter to Maynooth". */
export function trainTitle(t: Train): string {
  return `${trainKind(t)} to ${shortName(t.destination ?? '?')}`;
}

function ago(iso: string | null | undefined, now: number): string {
  if (!iso) return '';
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  return m <= 0 ? ' just now' : ` ${m} min ago`;
}

const norm = (s: string) => shortName(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Whether the train stops at a place Irish Rail names. With the train's
 * timetable, it must be one of its calls; without it, it must at least be a
 * station on the map (timing points and junctions aren't).
 */
function callsAt(net: Network, place: string, calls?: readonly string[]): boolean {
  const p = norm(place);
  if (calls) return calls.some((c) => norm(c) === p);
  return Object.values(net.nodes).some((n) => n.kind === 'station' && (norm(n.apiName) === p || norm((n.label ?? '').replace(/\n/g, ' ')) === p));
}

/** The last thing we know happened: "Left Adamstown 3 min ago", "Passed Harmonstown 1 min ago". */
export function lastEvent(net: Network, t: Train, now: number, calls?: readonly string[]): string {
  const a = t.activity;
  const since = t.position?.since;
  switch (a.kind) {
    case 'departed':
      if (t.position && stoppedAt(net, t, now) === t.position.toId) return `Arriving at ${shortName(a.next)}`;
      // Irish Rail says "Departed" for places a train only runs through (Killucan,
      // junctions): "Left" only where it actually stops, "Passed" anywhere else.
      if (!callsAt(net, a.from, calls)) return `Passed ${shortName(a.from)}`;
      return `Left ${shortName(a.from)}${ago(t.timing?.departedAt ?? since, now)}`;
    case 'passed':
      return `Passed ${shortName(a.at)}${ago(since, now)}`;
    case 'arrived':
      return `Arrived at ${shortName(a.at)}${ago(since, now)}`;
    case 'expected':
      return `Leaves ${shortName(a.at)} at ${a.departureTime}`;
    case 'terminated':
      return `Arrived at ${shortName(a.at)}`;
    default:
      return '';
  }
}

/**
 * Which kind of train is most likely working a service, for the panel photo.
 * The Irish Rail feed doesn't say which train is used, so this goes by route:
 *  - DART services: DART electric units
 *  - Belfast: the Enterprise
 *  - Dublin–Cork intercity: the Mark 4 sets (the only route they work)
 *  - every other intercity, and Kildare / Portlaoise and Rosslare commuters:
 *    22000 Class InterCity railcars
 *  - other commuters (Maynooth, M3 Parkway, Northern line, Phoenix Park
 *    tunnel): 29000 Class railcars
 */
export type Stock = 'dart' | '29000' | '22000' | 'mk4' | 'enterprise';

export const STOCK_NAME: Record<Stock, string> = {
  dart: 'DART',
  '29000': '29000 Class',
  '22000': '22000 Class InterCity',
  mk4: 'Mark 4',
  enterprise: 'Enterprise',
};

/**
 * Commuter routes worked only by 22000s (per Wikipedia's Commuter fleet table):
 * Kildare / Portlaoise (Heuston side, and via the Phoenix Park Tunnel) and
 * Rosslare. Gorey is 29000s. Northern (Dundalk/Drogheda) and Western
 * (Maynooth/Longford/M3) get both, but mostly 29000s, so they default to that.
 * (The train code letter says nothing reliable about the stock.)
 */
const ICR_COMMUTER = /heuston|portlaoise|kildare|newbridge|sallins|hazelhatch|carlow|athy|rosslare|wexford|enniscorthy/i;

export function stockFor(t: Train): Stock {
  const ends = `${t.origin ?? ''} ${t.destination ?? ''}`;
  if (t.service === 'dart') return 'dart';
  if (isEnterprise(t)) return 'enterprise';
  if (t.service === 'intercity' || t.service === 'other') return /cork/i.test(ends) && /dublin|heuston/i.test(ends) ? 'mk4' : '22000';
  if (ICR_COMMUTER.test(ends)) return '22000';
  return '29000';
}
