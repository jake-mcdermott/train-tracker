import type { Network, Train } from '@tt/shared';
import { toPx, UNIT, type Geometry, type Pt } from './geometry.ts';
import { destinationNode } from './route.ts';

/**
 * Where to draw a train right now.
 *
 * Best case (timing from getTrainMovementsXML): move from the actual
 * departure time at X to the expected arrival at Y.
 * Fallback (movements not fetched yet): constant schematic speed from the
 * moment the server first saw the departure.
 * Either way, hold just short of Y until Irish Rail reports the arrival.
 */
const SECONDS_PER_UNIT = 70; // ≈ DART pace on the schematic grid
const MIN_HOP_SECONDS = 45;
const MAX_PROGRESS = 0.95;
/** Moving trains hold just outside the station marker until the arrival is reported. */
const HOLD_SHORT_PX = 15;
/** Just-departed trains start just outside the station marker. */
const LEAVE_PX = 15;
/**
 * A train doesn't pass a station it skips until Irish Rail reports it passing:
 * it waits just short of it, for up to this long after the estimated passing
 * time (some places are never reported), then carries on at the same pace.
 */
const PASS_GRACE_MS = 90_000;

/** Tie-break order when several lines cover a train's route equally well. */
const PREFERENCE: Record<Train['service'], string[]> = {
  dart: ['dart'],
  commuter: ['northern', 'western', 'kildare', 'southeastern', 'dart'],
  intercity: ['northern', 'kildare', 'western', 'southeastern', 'dart'],
  other: ['northern', 'western', 'kildare', 'southeastern', 'dart'],
};

/**
 * Which drawn line a train rides on: the line covering most of its journey
 * (`route` = on-map nodes from origin to destination), so a Maynooth train
 * waiting at Connolly sits on the purple strand, not next to the DARTs.
 * DARTs always ride the DART line; other services only fall back to it.
 */
export function pickLine(net: Network, geo: Geometry, t: Train, route: string[] | null): string | null {
  const hop = t.position?.path ?? [];
  const order = PREFERENCE[t.service];
  const segs = (nodes: string[]) => nodes.slice(1).map((n, i) => [nodes[i]!, n] as const);
  const routeSegs = segs(route && route.length > 1 ? route : hop);
  const hopSegs = segs(hop);
  let best: string | null = null;
  let bestScore = -Infinity;
  for (const line of net.lines) {
    const pref = order.indexOf(line.id);
    if (pref < 0) continue;
    const covers = (ss: (readonly [string, string])[]) => ss.filter(([a, b]) => geo.lineUsesSegment(line.id, a, b)).length;
    // Must-have: the current hop. Then: as much of the journey as possible. Then: preference.
    const touchesStation = hop.length === 1 && [...geo.segments.values()].some((s) => (s.from === hop[0] || s.to === hop[0]) && s.order.includes(line.id));
    const score = (covers(hopSegs) + (touchesStation ? 1 : 0)) * 10_000 + covers(routeSegs) * 10 - pref;
    if (score > bestScore) { bestScore = score; best = line.id; }
  }
  return best ?? net.lines[0]?.id ?? null;
}

/**
 * Irish Rail often reports arrival at a terminus (Heuston, Connolly…) late,
 * or only as "terminated". Once a train is this far past its expected arrival
 * at its final stop, treat it as arrived rather than parked outside.
 */
const TERMINUS_GRACE_MS = 60_000;

/** The station a train is effectively in right now, or null if it's between stations. */
export function stoppedAt(net: Network, t: Train, nowMs: number): string | null {
  const pos = t.position;
  if (!pos) return null;
  if (!pos.moving) return pos.fromId;
  if (pos.toId === destinationNode(net, t)) {
    const arr = t.timing?.nextExpectedArrival ?? t.timing?.nextScheduledArrival;
    if (arr && nowMs - Date.parse(arr) > TERMINUS_GRACE_MS) return pos.toId;
  }
  return null;
}

/** How long ago a train reached the end of its journey (its destination), or
 * null if it hasn't. Irish Rail can take a while to mark these "terminated". */
export function finishedMsAgo(net: Network, t: Train, nowMs: number): number | null {
  const pos = t.position;
  const dest = destinationNode(net, t);
  if (!pos || !dest) return null;
  if (!pos.moving) {
    // Reported "arrived" at its destination (not a train waiting to leave from it).
    return pos.fromId === dest && t.activity.kind === 'arrived' ? nowMs - Date.parse(pos.since) : null;
  }
  if (pos.toId !== dest) return null;
  const arr = t.timing?.nextExpectedArrival ?? t.timing?.nextScheduledArrival;
  const ago = arr ? nowMs - Date.parse(arr) - TERMINUS_GRACE_MS : -1;
  return ago > 0 ? ago : null;
}

/** The station a train should be drawn in, if any (incl. ones only ever reported at one place). */
export function stationOf(net: Network, t: Train, nowMs: number): string | null {
  const pos = t.position;
  if (!pos) return null;
  return stoppedAt(net, t, nowMs) ?? (pos.path.length === 1 ? pos.fromId : null);
}

export function progressFor(t: Train, nowMs: number, geoPathUnits: number): number {
  if (!t.position?.moving) return 0;
  const clamp = (x: number) => Math.min(MAX_PROGRESS, Math.max(0, x));
  const dep = t.timing?.departedAt ? Date.parse(t.timing.departedAt) : NaN;
  const arrIso = t.timing?.nextExpectedArrival ?? t.timing?.nextScheduledArrival;
  const arr = arrIso ? Date.parse(arrIso) : NaN;
  if (Number.isFinite(dep) && Number.isFinite(arr)) {
    return clamp((nowMs - dep) / Math.max(MIN_HOP_SECONDS * 1000, arr - dep));
  }
  const elapsed = (nowMs - Date.parse(t.position.since)) / 1000;
  return clamp(elapsed / Math.max(MIN_HOP_SECONDS, geoPathUnits * SECONDS_PER_UNIT));
}

/**
 * How far along its current run (px) a moving train should be drawn.
 *
 * With passing times for the stations it skips (timing.waypoints, from the
 * server), the run is paced piece by piece: departure → each skipped station
 * at its passing time → the next stop. A passing time Irish Rail has actually
 * reported pins the train exactly; an estimated one just shapes the speed, so
 * the train never stops at a station it doesn't call at. Without waypoints,
 * it's the plain straight-line estimate (progressFor).
 */
function travelledFor(t: Train, nowMs: number, path: string[], cum: number[], total: number): number {
  const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
  const dep = ms(t.timing?.departedAt);
  const arr = ms(t.timing?.nextExpectedArrival ?? t.timing?.nextScheduledArrival);
  const wps = t.timing?.waypoints ?? [];
  if (!t.position?.moving || !wps.length || !Number.isFinite(dep) || !Number.isFinite(arr) || arr <= dep) {
    return progressFor(t, nowMs, total / UNIT) * total;
  }
  // Knots of (distance along the run, time), increasing in both.
  const knots: { d: number; t: number }[] = [{ d: 0, t: dep }];
  // Time spent waiting at unreported passing points, which pushes back the rest of the run.
  let shift = 0;
  for (const w of wps) {
    const i = path.indexOf(w.nodeId);
    const tw = ms(w.at) + shift;
    const last = knots[knots.length - 1]!;
    if (w.next != null) {
      // A place that isn't on the map (Killucan, Cherryville Junction…), part way between two nodes.
      const j = path.indexOf(w.next);
      if (i < 0 || j <= i || !Number.isFinite(tw) || tw <= last.t || tw >= arr + shift) continue;
      const d = cum[i]! + (cum[j]! - cum[i]!) * (w.frac ?? 0.5);
      if (d <= last.d || d >= total) continue;
      // Only shapes the pace: these places aren't always reported, so never wait at one.
      knots.push({ d, t: tw });
      continue;
    }
    if (i <= 0 || i >= path.length - 1 || !Number.isFinite(tw) || tw <= last.t || tw >= arr + shift || cum[i]! <= last.d) continue;
    if (!w.actual && nowMs > tw) {
      // Due past here, but Irish Rail hasn't said it has: wait just short of it.
      const wait = Math.min(nowMs - tw, PASS_GRACE_MS);
      const short = Math.max(last.d, cum[i]! - HOLD_SHORT_PX);
      knots.push({ d: short, t: tw }, { d: short, t: tw + wait });
      shift += wait;
      knots.push({ d: cum[i]!, t: tw + wait + 1 });
      continue;
    }
    knots.push({ d: cum[i]!, t: tw });
  }
  knots.push({ d: total, t: Math.max(arr + shift, dep + MIN_HOP_SECONDS * 1000) });
  if (nowMs <= dep) return 0;
  for (let k = 1; k < knots.length; k++) {
    const a = knots[k - 1]!, b = knots[k]!;
    if (nowMs <= b.t) return b.t > a.t ? a.d + ((b.d - a.d) * (nowMs - a.t)) / (b.t - a.t) : a.d;
  }
  return total * MAX_PROGRESS;
}

/** Per train: the hop's target station, how far was still to go, and where on which path it was drawn. */
const lastRun = new Map<string, { toId: string; remaining: number; path: string[]; travelled: number; point: TrainPoint | null }>();
/** When a train started staying put on its old run (see trainPoint), so it can't stay put for ever. */
const pinned = new Map<string, number>();
const pinnedSince = (code: string, nowMs: number) => {
  if (!pinned.has(code)) pinned.set(code, nowMs);
  return pinned.get(code)!;
};
/** Forget trains that have left the map. */
export function forgetTrains(live: Set<string>) {
  for (const code of lastRun.keys()) if (!live.has(code)) lastRun.delete(code);
  for (const code of pinned.keys()) if (!live.has(code)) pinned.delete(code);
}

export interface TrainPoint extends Pt {
  /** Unit direction of the track here. */
  dir: Pt;
  /** Unit vector pointing away from the nearby station along this train's leg (for spacing out crowds). */
  out: Pt;
}

export function trainPoint(net: Network, geo: Geometry, t: Train, lineId: string | null, nowMs: number, route: string[] | null = null): TrainPoint | null {
  const pos = t.position;
  if (!pos) return null;
  const neg = (p: Pt): Pt => ({ x: -p.x, y: -p.y });
  const pts = pos.path.map((id) => toPx(net.nodes[id]!));
  const unit = (a: Pt, b: Pt): Pt => { const l = Math.hypot(b.x - a.x, b.y - a.y) || 1; return { x: (b.x - a.x) / l, y: (b.y - a.y) / l }; };
  /** Offset onto this line's strand; where the line doesn't run, fall back to the segment's own first strand. */
  const strand = (a: string, b: string): Pt => {
    const own = lineId ? geo.offsetOn(lineId, a, b) : null;
    if (own) return own;
    const seg = geo.segments.get(a < b ? `${a}|${b}` : `${b}|${a}`);
    return (seg && geo.offsetOn(seg.order[0]!, a, b)) ?? { x: 0, y: 0 };
  };

  const inStation = stationOf(net, t, nowMs);
  if (inStation) lastRun.delete(t.code);
  if (inStation) {
    // In the station: every train is drawn at the station's centre (several
    // trains there share one marker + count badge), facing the way it's going.
    const st = geo.stationById.get(inStation);
    const here = st?.centre ?? pts[0]!;
    // Travel direction: towards the next node, or from the node it came from.
    const i = pos.path.indexOf(inStation);
    const r = route ? route.indexOf(inStation) : -1;
    let travel: Pt | null = null;
    if (i >= 0 && i < pts.length - 1) travel = unit(here, pts[i + 1]!);
    else if (i > 0) travel = unit(pts[i - 1]!, here);
    else if (route && r > 0) travel = unit(toPx(net.nodes[route[r - 1]!]!), here);
    else if (route && r >= 0 && r < route.length - 1) travel = unit(here, toPx(net.nodes[route[r + 1]!]!));
    if (!st) return { ...here, dir: travel ?? { x: 1, y: 0 }, out: { x: 1, y: 0 } };
    // Snap to the track's direction through the station, pointing the way of travel.
    let along = { x: -st.axis.y, y: st.axis.x };
    if (travel && along.x * travel.x + along.y * travel.y < 0) along = neg(along);
    return { ...here, dir: along, out: along };
  }

  const lens = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i]!.x, p.y - pts[i]!.y));
  const total = lens.reduce((a, b) => a + b, 0);
  const cum = [0];
  for (const L of lens) cum.push(cum[cum.length - 1]! + L);
  let target = Math.min(travelledFor(t, nowMs, pos.path, cum, total), total * MAX_PROGRESS, total - HOLD_SHORT_PX);
  target = Math.max(target, Math.min(LEAVE_PX, total / 2)); // just departed: start at the station edge
  // Never move backwards: while a train is heading for the same station, the
  // distance still to go only ever shrinks. Later expected times, a timetable
  // replacing the rough estimate, or a "passed X" report that restarts the hop
  // would otherwise pull it back; instead it holds until the estimate catches up.
  const prev = lastRun.get(t.code);
  if (prev && prev.toId === pos.toId && total - target > prev.remaining) target = Math.max(0, total - prev.remaining);
  // A new report can restart the run from a place behind where the train is
  // drawn (a late "passed X"). If the new run follows the old one's track from
  // there, keep it where it was until the estimate catches up: no snapping back.
  if (prev && prev.toId !== pos.toId) {
    const j = prev.path.indexOf(pos.fromId);
    const sameWay = j >= 0 && (pos.path.length < 2 || prev.path[j + 1] === pos.path[1]);
    if (sameWay) {
      const old = prev.path.map((id) => toPx(net.nodes[id]!));
      let before = 0;
      for (let k = 1; k <= j; k++) before += Math.hypot(old[k]!.x - old[k - 1]!.x, old[k]!.y - old[k - 1]!.y);
      const ahead = prev.travelled - before;
      // Already drawn at or past this run's end: stay put on the old run until the new one catches up.
      if (prev.point && ahead >= total - HOLD_SHORT_PX && nowMs - pinnedSince(t.code, nowMs) < PASS_GRACE_MS) return prev.point;
      if (ahead > target) target = Math.min(ahead, total - HOLD_SHORT_PX);
    }
  }
  pinned.delete(t.code);
  const run = { toId: pos.toId, remaining: total - target, path: pos.path, travelled: target, point: null as TrainPoint | null };
  lastRun.set(t.code, run);
  for (let i = 0; i < lens.length; i++) {
    const L = lens[i]!;
    if (target <= L || i === lens.length - 1) {
      const f = L ? Math.min(1, target / L) : 0;
      const a = pts[i]!, b = pts[i + 1]!;
      const off = strand(pos.path[i]!, pos.path[i + 1]!);
      const dir = unit(a, b);
      // Away from whichever end is nearer.
      const nearEnd = target + lens.slice(0, i).reduce((x, y) => x + y, 0) > total / 2 ? neg(dir) : dir;
      run.point = { x: a.x + (b.x - a.x) * f + off.x, y: a.y + (b.y - a.y) * f + off.y, dir, out: nearEnd };
      return run.point;
    }
    target -= L;
  }
  return { ...pts[0]!, dir: { x: 1, y: 0 }, out: { x: 1, y: 0 } };
}
