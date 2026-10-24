import { segmentKey } from '@tt/shared';
import type { Network, NetworkNode, StationNode } from '@tt/shared';

/**
 * Turns the abstract network into drawable geometry:
 *  - lines sharing track are drawn side by side ("bundles"), ordered per
 *    segment so that lines don't cross where they diverge
 *  - corners are rounded, tube-map style
 *  - station markers span the bundle they sit on
 */

export const UNIT = 40; // px per grid unit
export const LINE_WIDTH = 6;
export const LINE_GAP = 7; // centre-to-centre spacing of parallel lines
const CORNER_RADIUS = 30; // rounder bends (each is capped at half its shorter side)

export interface Pt { x: number; y: number }

const add = (a: Pt, b: Pt): Pt => ({ x: a.x + b.x, y: a.y + b.y });
const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const mul = (a: Pt, k: number): Pt => ({ x: a.x * k, y: a.y * k });
const len = (a: Pt) => Math.hypot(a.x, a.y);
const norm = (a: Pt): Pt => { const l = len(a) || 1; return { x: a.x / l, y: a.y / l }; };
const cross = (a: Pt, b: Pt) => a.x * b.y - a.y * b.x;
const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;

export const toPx = (n: NetworkNode): Pt => ({ x: n.x * UNIT, y: n.y * UNIT });

interface SegmentInfo {
  key: string;
  /** Canonical direction: as travelled by the first line (in network order) using it. */
  from: string;
  to: string;
  /** Unit normal of the canonical direction (points to the right in screen space). */
  normal: Pt;
  /** Line ids, ordered from most-negative to most-positive offset. */
  order: string[];
}

export interface Geometry {
  segments: Map<string, SegmentInfo>;
  /** SVG path `d` strings per line id. */
  linePaths: Map<string, string[]>;
  stations: StationMarker[];
  stationById: Map<string, StationMarker>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /** Perpendicular offset (px) of `lineId` on segment a–b, in a→b's right-hand frame. */
  offsetOn(lineId: string, a: string, b: string): Pt | null;
  lineUsesSegment(lineId: string, a: string, b: string): boolean;
  /** SVG path along a node route (e.g. one train's journey), on `preferLine`'s strand where possible. */
  routePath(nodes: string[], preferLine: string | null): string;
}

export interface StationMarker {
  station: StationNode;
  centre: Pt;
  /** Number of parallel lines through the station (pill length). */
  width: number;
  /** Angle (deg) of the pill's long axis. */
  angle: number;
  lineIds: string[];
  interchange: boolean;
  /** Unit vector along the pill's long axis (across the bundle). */
  axis: Pt;
  /** Line ids in strand order along `axis` on the station's main bundle. */
  slots: string[];
  label: { x: number; y: number; anchor: 'start' | 'middle' | 'end'; lines: string[]; baselineShift: number };
}

export function buildGeometry(net: Network): Geometry {
  const N = net.nodes;
  const lineIndex = new Map(net.lines.map((l, i) => [l.id, i]));

  // Per-line adjacency, remembering which path each edge came from.
  const lineAdj = new Map<string, Map<string, string[]>>();
  for (const line of net.lines) {
    const adj = new Map<string, string[]>();
    const link = (a: string, b: string) => {
      const arr = adj.get(a) ?? [];
      if (!arr.includes(b)) arr.push(b);
      adj.set(a, arr);
    };
    for (const p of line.paths) for (let i = 0; i < p.length - 1; i++) { link(p[i]!, p[i + 1]!); link(p[i + 1]!, p[i]!); }
    lineAdj.set(line.id, adj);
  }

  // Collect segments with canonical direction from the first line that uses them.
  const segments = new Map<string, SegmentInfo>();
  for (const line of net.lines) {
    for (const p of line.paths) {
      for (let i = 0; i < p.length - 1; i++) {
        const a = p[i]!, b = p[i + 1]!;
        const key = segmentKey(a, b);
        let seg = segments.get(key);
        if (!seg) {
          const d = norm(sub(toPx(N[b]!), toPx(N[a]!)));
          seg = { key, from: a, to: b, normal: { x: -d.y, y: d.x }, order: [] };
          segments.set(key, seg);
        }
        if (!seg.order.includes(line.id)) seg.order.push(line.id);
      }
    }
  }

  /** Where does `lineId` go after prev→cur? Prefers the straightest continuation. */
  const nextOn = (lineId: string, prev: string, cur: string): string | null => {
    const opts = (lineAdj.get(lineId)!.get(cur) ?? []).filter((n) => n !== prev);
    if (opts.length <= 1) return opts[0] ?? null;
    const dIn = norm(sub(toPx(N[cur]!), toPx(N[prev]!)));
    return opts.reduce((best, n) =>
      dot(dIn, norm(sub(toPx(N[n]!), toPx(N[cur]!)))) > dot(dIn, norm(sub(toPx(N[best]!), toPx(N[cur]!)))) ? n : best);
  };

  /** Signed turn angle at cur (prev→cur→next), positive = clockwise on screen (right). */
  const turn = (prev: string, cur: string, next: string) => {
    const a = sub(toPx(N[cur]!), toPx(N[prev]!));
    const b = sub(toPx(N[next]!), toPx(N[cur]!));
    return Math.atan2(cross(a, b), dot(a, b));
  };

  /** Follow both lines from a segment until they split; the one turning right sits right. */
  const divergence = (l1: string, l2: string, from: string, to: string): number => {
    for (const [prev0, cur0, sign] of [[from, to, 1], [to, from, -1]] as const) {
      let prev: string = prev0, cur: string = cur0;
      for (let guard = 0; guard < 200; guard++) {
        const n1 = nextOn(l1, prev, cur);
        const n2 = nextOn(l2, prev, cur);
        if (!n1 || !n2) break;
        if (n1 !== n2) {
          const diff = turn(prev, cur, n1) - turn(prev, cur, n2);
          if (Math.abs(diff) > 1e-6) return sign * diff;
          break;
        }
        prev = cur; cur = n1;
      }
    }
    return 0;
  };

  for (const seg of segments.values()) {
    seg.order.sort((l1, l2) => divergence(l1, l2, seg.from, seg.to) || lineIndex.get(l1)! - lineIndex.get(l2)!);
  }

  const slotOffset = (lineId: string, seg: SegmentInfo): Pt | null => {
    const k = seg.order.indexOf(lineId);
    if (k < 0) return null;
    const off = (k - (seg.order.length - 1) / 2) * LINE_GAP;
    return mul(seg.normal, off); // normal is canonical; the offset is a fixed screen-space vector
  };

  /**
   * A line that leaves a bundle at a junction partway along a straight (the
   * Maynooth line above Drumcondra, where the tunnel line peels off) keeps its
   * lane until its next bend, instead of stepping sideways to the centre: no
   * wiggle. Only across junctions, so it's still centred on station markers.
   */
  const keptLane = new Map<string, Pt>();
  for (const seg of segments.values()) {
    if (seg.order.length !== 1) continue;
    const lineId = seg.order[0]!;
    const d = norm(sub(toPx(N[seg.to]!), toPx(N[seg.from]!)));
    for (const end of [seg.from, seg.to]) {
      if (N[end]!.kind !== 'junction') continue;
      const other = end === seg.from ? seg.to : seg.from;
      if (N[other]!.kind === 'station') continue; // keep station markers centred on their line
      for (const nb of segments.values()) {
        if (nb === seg || nb.order.length < 2 || !nb.order.includes(lineId) || (nb.from !== end && nb.to !== end)) continue;
        const e = norm(sub(toPx(N[nb.to]!), toPx(N[nb.from]!)));
        if (Math.abs(cross(d, e)) > 1e-6) continue; // must carry straight on
        keptLane.set(`${lineId}|${seg.key}`, slotOffset(lineId, nb)!);
      }
    }
  }

  const offsetOn = (lineId: string, a: string, b: string): Pt | null => {
    const seg = segments.get(segmentKey(a, b));
    if (!seg) return null;
    return keptLane.get(`${lineId}|${seg.key}`) ?? slotOffset(lineId, seg);
  };

  // ── Line paths ────────────────────────────────────────────────
  const linePaths = new Map<string, string[]>();
  for (const line of net.lines) {
    linePaths.set(line.id, line.paths.map((p) => pathD(offsetPolyline(p, (a, b) => offsetOn(line.id, a, b)!))));
  }

  function offsetPolyline(p: string[], offsetFor: (a: string, b: string) => Pt): Pt[] {
    const pts: Pt[] = [];
    if (p.length < 2) return pts;
    const segs = p.slice(0, -1).map((a, i) => {
      const b = p[i + 1]!;
      const off = offsetFor(a, b);
      return { A: add(toPx(N[a]!), off), B: add(toPx(N[b]!), off) };
    });
    segs.forEach((s, i) => {
      if (i === 0) { pts.push(s.A); return; }
      const prev = segs[i - 1]!;
      const d1 = sub(prev.B, prev.A), d2 = sub(s.B, s.A);
      const c = cross(d1, d2);
      if (Math.abs(c) < 1e-6) {
        // Collinear: either continuous, or the line changes slot (another line
        // joins or ends here, so the bundle re-centres).
        if (len(sub(prev.B, s.A)) > 0.5) {
          if (N[p[i]!]!.kind === 'station') {
            // At a station: step across right at the station, where its marker hides it.
            pts.push(prev.B, s.A);
          } else {
            // Out in the open (a junction): ease the step over a short distance instead.
            const u = norm(d1);
            const ease = Math.min(14, len(d1) / 2, len(d2) / 2);
            pts.push(sub(prev.B, mul(u, ease)), add(s.A, mul(u, ease)));
          }
        }
        return;
      }
      const t = cross(sub(s.A, prev.A), d2) / c;
      pts.push(add(prev.A, mul(d1, t)));
    });
    pts.push(segs[segs.length - 1]!.B);
    return pts;
  }

  // ── Stations ──────────────────────────────────────────────────
  const stations: StationMarker[] = [];
  for (const node of Object.values(N)) {
    if (node.kind !== 'station') continue;
    const incident = [...segments.values()].filter((s) => s.from === node.id || s.to === node.id);
    const main = incident.reduce((a, b) => (b.order.length > a.order.length ? b : a), incident[0]!);
    const lineIds = [...new Set(incident.flatMap((s) => s.order))];
    const width = main.order.length;
    // Long axis of the pill runs across the bundle (along the normal).
    const angle = (Math.atan2(main.normal.y, main.normal.x) * 180) / Math.PI;
    const interchange = lineIds.length > 1;
    stations.push({
      station: node,
      centre: toPx(node),
      width,
      angle,
      lineIds: lineIds.sort((a, b) => lineIndex.get(a)! - lineIndex.get(b)!),
      interchange,
      axis: main.normal,
      slots: [...main.order],
      label: placeLabel(node, ((width - 1) * LINE_GAP) / 2),
    });
  }

  const xs = Object.values(N).map((n) => n.x * UNIT);
  const ys = Object.values(N).map((n) => n.y * UNIT);
  return {
    segments,
    linePaths,
    stations,
    stationById: new Map(stations.map((s) => [s.station.id, s])),
    bounds: { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) },
    offsetOn,
    routePath(nodes, preferLine) {
      // Ride the preferred line's strand; where it doesn't run, use whichever line owns the segment.
      return pathD(offsetPolyline(nodes, (a, b) => {
        const seg = segments.get(segmentKey(a, b));
        return (preferLine && offsetOn(preferLine, a, b)) || (seg && offsetOn(seg.order[0]!, a, b)) || { x: 0, y: 0 };
      }));
    },
    lineUsesSegment: (lineId, a, b) => segments.get(segmentKey(a, b))?.order.includes(lineId) ?? false,
  };
}

/** Polyline → SVG path with rounded corners. `closed` rounds every corner of a polygon. */
export function pathD(pts: Pt[], radius = CORNER_RADIUS, closed = false): string {
  if (pts.length < 2) return '';
  const f = (p: Pt) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
  const n = pts.length;
  const corner = (i: number) => {
    const p0 = pts[(i - 1 + n) % n]!, p1 = pts[i]!, p2 = pts[(i + 1) % n]!;
    const inV = sub(p1, p0), outV = sub(p2, p1);
    if (Math.abs(cross(norm(inV), norm(outV))) < 1e-3) return { a: p1, b: p1, q: false };
    // Each bend may use up to half of each side (the other half belongs to the
    // next bend), or most of a side that ends the line (no bend there to share with).
    const share = (side: number, end: boolean) => side * (end ? 0.8 : 0.5);
    const r = Math.min(radius, share(len(inV), !closed && i === 1), share(len(outV), !closed && i === n - 2));
    return { a: sub(p1, mul(norm(inV), r)), b: add(p1, mul(norm(outV), r)), q: true };
  };
  if (closed) {
    const c0 = corner(0);
    let d = `M${f(c0.b)}`;
    for (let i = 1; i <= n; i++) {
      const c = corner(i % n);
      d += c.q ? ` L${f(c.a)} Q${f(pts[i % n]!)} ${f(c.b)}` : ` L${f(c.a)}`;
    }
    return d + ' Z';
  }
  let d = `M${f(pts[0]!)}`;
  for (let i = 1; i < n - 1; i++) {
    const c = corner(i);
    d += c.q ? ` L${f(c.a)} Q${f(pts[i]!)} ${f(c.b)}` : ` L${f(pts[i]!)}`;
  }
  return d + ` L${f(pts[n - 1]!)}`;
}

const SIDE_VEC: Record<StationNode['labelSide'], Pt> = {
  n: { x: 0, y: -1 }, s: { x: 0, y: 1 }, e: { x: 1, y: 0 }, w: { x: -1, y: 0 },
  ne: { x: Math.SQRT1_2, y: -Math.SQRT1_2 }, nw: { x: -Math.SQRT1_2, y: -Math.SQRT1_2 },
  se: { x: Math.SQRT1_2, y: Math.SQRT1_2 }, sw: { x: -Math.SQRT1_2, y: Math.SQRT1_2 },
};

export const LABEL_SIZE = 13;
export const LABEL_LEADING = 15;

function placeLabel(s: StationNode, halfBundle: number): StationMarker['label'] {
  const v = SIDE_VEC[s.labelSide];
  const dist = halfBundle + 11;
  const p = add(toPx(s), mul(v, dist));
  const lines = (s.label ?? s.apiName).split('\n');
  const anchor = v.x > 0.1 ? 'start' : v.x < -0.1 ? 'end' : 'middle';
  const block = (lines.length - 1) * LABEL_LEADING;
  // y of the first baseline: grow upward for north labels, downward for south, centred otherwise.
  let firstBaseline: number;
  if (v.y < -0.1) firstBaseline = p.y - block - 2;
  else if (v.y > 0.1) firstBaseline = p.y + LABEL_SIZE * 0.75 + 2;
  else firstBaseline = p.y + LABEL_SIZE * 0.35 - block / 2;
  return { x: p.x, y: firstBaseline, anchor, lines, baselineShift: LABEL_LEADING };
}
