import { shortestPath, type BoardEntry, type Graph, type JourneyOption, type StopTime } from '@tt/shared';

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);

/**
 * Whether a train leaving `fromId` (one row of that station's board) is a
 * direct journey to `toId`: its timetable must call at both, `toId` after
 * `fromId`. Passing points ('timing') don't count, so an express that runs
 * straight through the second station isn't offered.
 */
export function journeyFrom(entry: BoardEntry, stops: StopTime[] | null, fromId: string, toId: string): JourneyOption | null {
  if (!stops?.length) return null;
  const a = stops.find((s) => s.nodeId === fromId && s.kind !== 'timing' && s.kind !== 'destination');
  if (!a) return null;
  const b = stops.find((s) => s.nodeId === toId && s.kind !== 'timing' && s.kind !== 'origin' && s.order > a.order);
  if (!b) return null;
  const scheduledDeparture = entry.scheduledDeparture ?? a.scheduledDeparture;
  const departs = entry.expectedDeparture ?? a.expectedDeparture ?? scheduledDeparture;
  const scheduledArrival = b.scheduledArrival ?? b.scheduledDeparture;
  // Irish Rail's expected time at the far station if it has one; otherwise
  // the timetable, pushed back by however late the train is leaving.
  const delayMs = Number.isFinite(ms(departs) - ms(scheduledDeparture)) ? Math.max(0, ms(departs) - ms(scheduledDeparture)) : 0;
  const arrives = b.expectedArrival
    ?? (Number.isFinite(ms(scheduledArrival)) ? new Date(ms(scheduledArrival) + delayMs).toISOString() : null);
  const minutes = Number.isFinite(ms(arrives) - ms(departs)) ? Math.round((ms(arrives) - ms(departs)) / 60_000) : null;
  return {
    trainCode: entry.trainCode, date: entry.date, origin: entry.origin, destination: entry.destination, trainType: entry.trainType,
    departs, scheduledDeparture, arrives, scheduledArrival, lateMins: entry.lateMins, minutes,
  };
}

/**
 * For a train that doesn't stop at `toId`: is it at least heading that way?
 * (Runs straight through it, or its next stop is closer to it on the map.)
 * Only those are worth a "doesn't stop there" note; a train going the other
 * way, or off down another branch, isn't.
 */
export function headsTowards(stops: StopTime[] | null, fromId: string, toId: string, graph: Graph): boolean {
  if (!stops?.length) return false;
  const a = stops.find((s) => s.nodeId === fromId && s.kind !== 'timing');
  if (!a) return false;
  const later = stops.filter((s) => s.order > a.order && s.nodeId);
  if (later.some((s) => s.nodeId === toId)) return true; // passes through without stopping
  if (stops.some((s) => s.order < a.order && s.nodeId === toId)) return false; // been there already
  const next = later[0];
  if (!next) return false;
  const hops = (x: string) => shortestPath(graph, x, toId)?.length ?? Infinity;
  return hops(next.nodeId!) < hops(fromId);
}
