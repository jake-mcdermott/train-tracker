import type { Network, NetworkNode, StationNode } from './types.ts';

/** Undirected key for a segment between two nodes, independent of travel direction. */
export function segmentKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export interface Graph {
  /** node id → neighbour id → edge length (grid units) */
  adj: Map<string, Map<string, number>>;
}

export function buildGraph(net: Network): Graph {
  const adj = new Map<string, Map<string, number>>();
  const link = (a: string, b: string, d: number) => {
    if (!adj.has(a)) adj.set(a, new Map());
    adj.get(a)!.set(b, d);
  };
  for (const line of net.lines) {
    for (const path of line.paths) {
      for (let i = 0; i < path.length - 1; i++) {
        const a = net.nodes[path[i]!]!;
        const b = net.nodes[path[i + 1]!]!;
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        link(a.id, b.id, d);
        link(b.id, a.id, d);
      }
    }
  }
  return { adj };
}

/** Dijkstra over the schematic. Returns node ids from → to inclusive, or null. */
export function shortestPath(g: Graph, from: string, to: string): string[] | null {
  if (from === to) return [from];
  if (!g.adj.has(from) || !g.adj.has(to)) return null;
  const dist = new Map<string, number>([[from, 0]]);
  const prev = new Map<string, string>();
  const open = new Set<string>([from]);
  while (open.size) {
    let cur = '';
    let best = Infinity;
    for (const id of open) {
      const d = dist.get(id)!;
      if (d < best) { best = d; cur = id; }
    }
    open.delete(cur);
    if (cur === to) break;
    for (const [nb, w] of g.adj.get(cur)!) {
      const nd = best + w;
      if (nd < (dist.get(nb) ?? Infinity)) {
        dist.set(nb, nd);
        prev.set(nb, cur);
        open.add(nb);
      }
    }
  }
  if (!prev.has(to)) return null;
  const out = [to];
  while (out[0] !== from) out.unshift(prev.get(out[0]!)!);
  return out;
}

/** Loose key for matching station names from free-text API messages. */
export function normaliseName(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(dublin|station)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface StationIndex {
  byCode(code: string): StationNode | undefined;
  byName(name: string): StationNode | undefined;
  /** Map node for any place name: the station itself, or the gateway an off-map place enters by. */
  place(name: string): string | undefined;
  /** Nearest station within `maxKm`, for trains reported only by lat/lon. */
  nearest(lat: number, lon: number, maxKm?: number): StationNode | undefined;
}

export function buildStationIndex(net: Network): StationIndex {
  const stations = Object.values(net.nodes).filter((n): n is StationNode => n.kind === 'station');
  const codes = new Map<string, StationNode>();
  const names = new Map<string, StationNode>();
  for (const s of stations) {
    codes.set(s.id, s);
    for (const c of s.altCodes ?? []) codes.set(c, s);
    names.set(normaliseName(s.apiName), s);
    if (s.label) names.set(normaliseName(s.label.replace(/\n/g, ' ')), s);
  }
  const gateways = new Map<string, string>();
  for (const g of net.gateways ?? []) for (const p of g.places) gateways.set(normaliseName(p), g.node);
  return {
    byCode: (code) => codes.get(code.trim().toUpperCase()),
    byName: (name) => names.get(normaliseName(name)),
    place: (name) => names.get(normaliseName(name))?.id ?? gateways.get(normaliseName(name)),
    nearest(lat, lon, maxKm = 0.4) {
      let best: StationNode | undefined;
      let bestKm = maxKm;
      for (const s of stations) {
        const km = haversineKm(lat, lon, s.lat, s.lon);
        if (km <= bestKm) { bestKm = km; best = s; }
      }
      return best;
    },
  };
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Structural checks: every path node exists and every segment is octilinear.
 * Returns a list of problems (empty = valid).
 */
export function validateNetwork(net: Network): string[] {
  const problems: string[] = [];
  const eps = 1e-9;
  for (const line of net.lines) {
    for (const path of line.paths) {
      for (let i = 0; i < path.length; i++) {
        const id = path[i]!;
        if (!net.nodes[id]) { problems.push(`${line.id}: unknown node ${id}`); continue; }
        if (i === 0) continue;
        const a = net.nodes[path[i - 1]!] as NetworkNode | undefined;
        const b = net.nodes[id]!;
        if (!a) continue;
        const dx = Math.abs(b.x - a.x);
        const dy = Math.abs(b.y - a.y);
        if (dx < eps && dy < eps) problems.push(`${line.id}: zero-length ${a.id}→${b.id}`);
        else if (!(dx < eps || dy < eps || Math.abs(dx - dy) < eps)) {
          problems.push(`${line.id}: ${a.id}→${b.id} is not octilinear (dx=${dx}, dy=${dy})`);
        }
      }
    }
  }
  for (const g of net.gateways ?? []) if (!net.nodes[g.node]) problems.push(`gateway: unknown node ${g.node}`);
  return problems;
}
