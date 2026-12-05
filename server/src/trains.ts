import { buildGraph, buildStationIndex, network, normaliseName, shortestPath } from '@tt/shared';
import type { Train, TrainActivity, TrainIssue, TrainStatus } from '@tt/shared';
import type { RawTrainPosition } from './irishRail.ts';
import { parsePublicMessage } from './message.ts';
import { dublinToIso } from './time.ts';

/** Sanity thresholds. Passenger trains don't depart early, and rarely arrive >10 min early. */
export const SANITY = {
  /** A running train whose origin departure is still this far in the future is a bogus report. */
  beforeScheduleMs: 5 * 60_000,
  /** Reported lateness below this (minutes) is treated as implausible. */
  earliestPlausibleMins: -10,
  /** "Departed X, next Y" unchanged for this long = the feed has stopped updating the train. */
  staleMs: 20 * 60_000,
  /** A train that hasn't started yet is shown (at its first station) from this long before it leaves. */
  showWaitingMs: 30 * 60_000,
};

const graph = buildGraph(network);
export const stations = buildStationIndex(network);
/** Junctions drawn on the map, by name ("Cherryville Junction"): trains are reported at some of them. */
const junctions = new Map(Object.values(network.nodes).filter((n) => n.kind === 'junction').map((n) => [normaliseName(n.name), n.id]));
const junctionNamed = (name: string) => junctions.get(normaliseName(name));
/** How many stations lie strictly between two map nodes along the line. */
function stationsBetween(from: string, to: string): number {
  const path = shortestPath(graph, from, to);
  return path ? path.slice(1, -1).filter((id) => network.nodes[id]?.kind === 'station').length : Infinity;
}

function serviceFor(code: string): Train['service'] {
  switch (code[0]) {
    case 'E': return 'dart';
    case 'P':
    case 'D': return 'commuter';
    case 'A':
    case 'B': return 'intercity';
    default: return 'other';
  }
}

/** A train reported further than this from every map station is off the map. */
const OFF_MAP_KM = 15;

function num(s: string): number | null {
  const n = Number(s);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

/**
 * Remembers when each train entered its current state, so the client can
 * interpolate between stations. Kept in memory; the recorder (next phase)
 * will persist the same transitions to build lateness distributions.
 */
export class StateTracker {
  private seen = new Map<string, { key: string; since: string }>();
  /** The last mapped station each train was reported at or leaving. */
  private lastStation = new Map<string, string>();
  private unknown = new Set<string>();
  /** Per train: when it was first reported at each place that isn't on the map (normalised name → ISO). */
  private passedPlaces = new Map<string, Map<string, string>>();
  /** Trains that have left the map (their last map station was forgotten): they don't come back on from their origin. */
  private leftMap = new Set<string>();
  /** When each train dropped out of the feed (it's forgotten once it has been gone `graceMs`). */
  private missingSince = new Map<string, number>();
  /**
   * How long a train missing from the feed is remembered: long enough to cover
   * the feed dropping a running train for a poll or two (see hold.ts), so it
   * carries on from where it was when it comes back.
   */
  graceMs = 3 * 60_000;
  /** Called each time a train is first reported at an off-map place (feeds the PlaceBook). */
  onPlaceReport?: (name: string) => void;
  /** Called once per place name Irish Rail uses that isn't on the map (e.g. a junction). */
  onUnknownPlace?: (name: string) => void;

  rememberStation(trainKey: string, id: string) { this.lastStation.set(trainKey, id); }
  lastStationOf(trainKey: string) { return this.lastStation.get(trainKey); }
  /** It has left the map: its last map station no longer says where it is. */
  forgetStation(trainKey: string) { this.lastStation.delete(trainKey); this.leftMap.add(trainKey); }
  hasLeftMap(trainKey: string) { return this.leftMap.has(trainKey); }
  /** First time the feed put this train at an off-map place (a junction, a timing point). */
  notePassed(trainKey: string, place: string, now: string) {
    let m = this.passedPlaces.get(trainKey);
    if (!m) this.passedPlaces.set(trainKey, (m = new Map()));
    const k = normaliseName(place);
    if (k && !m.has(k)) { m.set(k, now); this.onPlaceReport?.(place); }
  }
  passedOf(trainKey: string): ReadonlyMap<string, string> | undefined { return this.passedPlaces.get(trainKey); }
  noteUnknown(name: string) {
    if (!name || this.unknown.has(name)) return;
    this.unknown.add(name);
    this.onUnknownPlace?.(name);
  }

  since(trainKey: string, stateKey: string, now: string): string {
    const prev = this.seen.get(trainKey);
    if (prev && prev.key === stateKey) return prev.since;
    this.seen.set(trainKey, { key: stateKey, since: now });
    return now;
  }

  /** Forget trains that have been missing from the feed for longer than `graceMs`. */
  retain(trainKeys: Set<string>, nowMs = Date.now()) {
    for (const k of trainKeys) this.missingSince.delete(k);
    const known = new Set([...this.seen.keys(), ...this.lastStation.keys(), ...this.passedPlaces.keys(), ...this.leftMap]);
    for (const k of known) {
      if (trainKeys.has(k)) continue;
      const since = this.missingSince.get(k) ?? nowMs;
      this.missingSince.set(k, since);
      if (nowMs - since < this.graceMs) continue;
      this.seen.delete(k); this.lastStation.delete(k); this.passedPlaces.delete(k); this.leftMap.delete(k); this.missingSince.delete(k);
    }
  }
}

/**
 * @param now        wall-clock time of this poll (for state tracking)
 * @param serviceNow the instant to compare timetables against — same as `now`
 *                   except in fixture mode, where the sample's clock is used
 */
export function normaliseTrains(
  raw: RawTrainPosition[],
  tracker: StateTracker,
  now = new Date().toISOString(),
  serviceNow = Date.parse(now),
): Train[] {
  const keys = new Set<string>();
  const trains = raw.map((r): Train => {
    const code = r.TrainCode.trim();
    const parsed = parsePublicMessage(r.PublicMessage ?? '');
    const lat = num(r.TrainLatitude);
    const lon = num(r.TrainLongitude);
    const key = `${r.TrainDate}|${code}`;
    keys.add(key);

    const resolve = (name: string) => stations.byName(name)?.id;
    // Heading somewhere off the map (Ballybrophy, Tullamore…): towards the map
    // node its line leaves by (Portlaoise, the Athlone line's edge…), so a
    // non-stop run out of Heuston is shown all the way there.
    const towards = (name: string, from: string | undefined) => {
      const id = resolve(name) ?? stations.place(name);
      return id && id !== from ? id : undefined;
    };
    const issues: TrainIssue[] = [];
    const reportedActivity = parsed.activity;
    let a: TrainActivity = reportedActivity;
    let lateMins = parsed.lateMins;

    // ── Sanity checks on what Irish Rail reported ──
    const originDep = parsed.originTime ? dublinToIso(r.TrainDate, parsed.originTime) : null;
    const running = a.kind === 'departed' || a.kind === 'arrived';
    if (running && originDep && Date.parse(originDep) - serviceNow > SANITY.beforeScheduleMs && parsed.origin) {
      const said = a.kind === 'departed' ? `departed ${a.from}` : a.kind === 'arrived' ? `arrived at ${a.at}` : 'running';
      issues.push({
        kind: 'before-schedule',
        message: `Irish Rail reports this train ${said}, but it isn't due to leave ${parsed.origin} until ${parsed.originTime}. ` +
          `That's almost certainly a tracking glitch (often the empty train being moved), so it's shown waiting at ${parsed.origin} ` +
          `from ${SANITY.showWaitingMs / 60_000} minutes before it leaves.`,
      });
      a = { kind: 'expected', at: parsed.origin, departureTime: parsed.originTime! };
      lateMins = null;
    } else if (lateMins != null && lateMins < SANITY.earliestPlausibleMins) {
      issues.push({
        kind: 'implausible-early',
        message: `Reported ${-lateMins} min early. Passenger trains don't run that early, so this lateness figure is being ignored.`,
      });
      lateMins = null;
    }

    let fromId: string | undefined;
    let toId: string | undefined;
    let moving = false;
    let stateKind: string = a.kind;
    // Irish Rail also reports trains at places that aren't stations: junctions
    // and timing points (seen between Drumcondra and Connolly). The train didn't
    // vanish, so it carries on along the stretch it was on: from the last station
    // it was at towards its next stop, as one continuous run (so its progress
    // along the line isn't reset). Seen live: "North Strand Junction" (between
    // Drumcondra and Connolly) and "Inchicore Advance Starter" (near Heuston).
    const carryOn = (unknownPlace: string, nextName: string) => {
      // No map station yet. It has just left its first one before we saw it
      // leave (D416, 3 Nov: "Arrived North Strand Junction next stop
      // Drumcondra" straight out of Connolly): Irish Rail's position is still
      // that station's. Or it's coming onto the map from an off-map origin
      // (A221 from Cork: "Departed Lisduff next stop Portlaoise"): from where
      // its line comes onto the map. Never for a train that has left the map.
      const fresh = !tracker.lastStationOf(key) && !tracker.hasLeftMap(key);
      const nextOnMap = resolve(nextName);
      const snapped = fresh && lat && lon ? stations.nearest(lat, lon, 1)?.id : undefined;
      const edge = fresh && !snapped && nextOnMap && parsed.origin && !resolve(parsed.origin) ? stations.place(parsed.origin) : undefined;
      if (!edge) {
        // A known place beyond the map's edge (Athy, Tullamore…): it has left the map.
        if (stations.place(unknownPlace)) { tracker.forgetStation(key); return; }
        // Past the last station before an edge, on its way to a stop beyond it (A522,
        // 5 Dec: "Departed Geashill next stop Tullamore", Geashill being a signal a few
        // km past Portarlington): it has left the map too. Only when no station lies
        // between, so a non-stop run out of Heuston that passes a signal stays on.
        const exit = !resolve(nextName) ? stations.place(nextName) : undefined;
        const lastId = tracker.lastStationOf(key);
        if (exit && lastId && lastId !== exit && stationsBetween(lastId, exit) === 0) { tracker.forgetStation(key); return; }
        // Irish Rail's own position for it is nowhere near the map (e.g. "Clonydonnin",
        // a signal between Clara and Athlone): it has left the map too.
        if (lat && lon && !stations.nearest(lat, lon, OFF_MAP_KM)) { tracker.forgetStation(key); return; }
      }
      const last = tracker.lastStationOf(key) ?? snapped ?? edge;
      const next = towards(nextName, last);
      // Only between two mapped stations. Heading somewhere off the map (e.g.
      // Kildare, then "Departed Monasterevin"), the train has left the map.
      if (!last || !next || next === last) return;
      tracker.noteUnknown(unknownPlace);
      // When it got there pins it on the map, once the timetable says where that is.
      tracker.notePassed(key, unknownPlace, now);
      fromId = last; toId = next; moving = true; stateKind = 'departed';
      // Not a stop: it's passing there, on its way to its next stop.
      a = { kind: 'passed', at: unknownPlace, next: nextName };
    };
    if (a.kind === 'departed') {
      const { from, next } = a;
      fromId = resolve(from) ?? junctionNamed(from);
      toId = towards(next, fromId);
      // At a junction on the map (Glasnevin, Islandbridge…): passing, not a stop.
      if (fromId && !resolve(from)) a = { kind: 'passed', at: from, next };
      // Coming onto the map (left Tullamore, next stop Portarlington): in from where its line enters.
      const entry = !fromId && resolve(next) ? stations.place(from) : undefined;
      if (entry && entry !== resolve(next)) { fromId = entry; toId = resolve(next); }
      moving = true;
      if (!fromId) carryOn(from, next);
    } else if (a.kind === 'arrived') {
      fromId = resolve(a.at) ?? junctionNamed(a.at);
      toId = resolve(a.next) ?? fromId;
      if (fromId && !resolve(a.at)) {
        // "Arrived" at a junction on the map: trains don't stop at junctions, so it's
        // passing it, heading for its next stop. (Left standing there, it would be
        // drawn as stopped at a place with no station marker, and so not drawn at all.)
        toId = towards(a.next, fromId) ?? toId;
        moving = toId !== fromId;
        stateKind = 'departed';
        a = { kind: 'passed', at: a.at, next: a.next };
      }
      if (!fromId) carryOn(a.at, a.next);
    } else if (a.kind === 'expected') {
      // Not started yet: shown only at its own first station, and only shortly
      // before it leaves. Irish Rail lists trains hours ahead, often with the
      // position of the depot the empty train is parked in (Inchicore, beside
      // Park West and Clondalkin), so placing them by position, or too early,
      // piles phantom trains up at the nearest stations.
      const dep = dublinToIso(r.TrainDate, a.departureTime);
      const soon = !dep || Date.parse(dep) - serviceNow <= SANITY.showWaitingMs;
      fromId = soon ? resolve(a.at) : undefined;
      toId = fromId;
    } else if (a.kind === 'terminated') {
      fromId = resolve(a.at) ?? (lat && lon ? stations.nearest(lat, lon)?.id : undefined);
      toId = fromId;
    }

    // Waiting at its first station counts too: if the next report is a junction
    // just outside it, the train carries on from there.
    const named = a.kind === 'departed' ? resolve(a.from) : a.kind === 'arrived' || a.kind === 'terminated' ? resolve(a.at) : a.kind === 'expected' ? fromId : undefined;
    if (named) tracker.rememberStation(key, named);

    let position: Train['position'] = null;
    if (fromId && toId) {
      const path = shortestPath(graph, fromId, toId);
      if (path) {
        const since = tracker.since(key, `${stateKind}|${fromId}|${toId}`, now);
        position = { fromId, toId, path, moving, since };
        const stuckMs = Date.parse(now) - Date.parse(since);
        if (moving && stuckMs > SANITY.staleMs) {
          issues.push({
            kind: 'stale',
            message: `No update from Irish Rail for ${Math.round(stuckMs / 60_000)} min, so this position may be out of date.`,
          });
        }
      }
    }

    return {
      code,
      date: r.TrainDate,
      status: (['N', 'R', 'T'].includes(r.TrainStatus) ? r.TrainStatus : 'R') as TrainStatus,
      direction: r.Direction,
      lat,
      lon,
      service: serviceFor(code),
      origin: parsed.origin,
      destination: parsed.destination,
      originTime: parsed.originTime,
      lateMins,
      reportedLateMins: parsed.lateMins,
      activity: a,
      reportedActivity,
      issues,
      position,
      timing: null,
      publicMessage: r.PublicMessage,
    };
  });
  tracker.retain(keys, Date.parse(now));
  return trains;
}

/**
 * Why a train in Irish Rail's feed isn't on the map, in plain words. Shown at
 * /trains/api/hidden, so a train someone expected to see can be explained
 * (and the rule that hid it fixed, if it shouldn't have).
 */
export function hiddenReason(t: Train): string | null {
  if (t.status === 'T') return 'Finished: Irish Rail has marked it terminated.';
  if (t.position) return null;
  if (t.issues.length) return t.issues.map((i) => i.message).join(' ');
  const a = t.activity;
  const onMap = (name: string) => !!stations.byName(name);
  const off = (name: string) => !onMap(name) && !!stations.place(name);
  switch (a.kind) {
    case 'expected':
      return onMap(a.at)
        ? `Not leaving ${a.at} until ${a.departureTime}: shown there from ${SANITY.showWaitingMs / 60_000} minutes before.`
        : `Starts off the map (${a.at}), leaving at ${a.departureTime}.`;
    case 'departed':
      if (onMap(a.from) && !onMap(a.next) && stations.place(a.next) === stations.byName(a.from)?.id) return `Leaving the map: left ${a.from}, next stop ${a.next}.`;
      if (off(a.from) || (!onMap(a.from) && !onMap(a.next))) return `Off the map: left ${a.from}, next stop ${a.next}.`;
      return `Couldn't place it: left ${a.from}, next stop ${a.next}.`;
    case 'arrived':
      return onMap(a.at) ? `Couldn't place it: at ${a.at}, next stop ${a.next}.` : `Off the map: at ${a.at}.`;
    case 'terminated':
      return `Finished at ${a.at}.`;
    default:
      return 'Irish Rail gave no position or activity for it.';
  }
}
