import { buildGraph, buildStationIndex, shortestPath } from '@tt/shared';
import type { Network, StopTime, Train } from '@tt/shared';

export interface TrainRoute {
  /** Every network node the train runs through, in order (on-map part only). */
  nodes: string[];
  /** Nodes it actually calls at; null when unknown (no timetable yet). */
  calls: Set<string> | null;
}

/**
 * The on-map journey for one train.
 *
 * With a timetable: the stops it calls at, joined by shortest paths (so
 * express runs and branches come out right).
 * Without: origin → current hop → destination. Off-map places map to the
 * gateway they enter by (Belfast → Connolly becomes Drogheda → Connolly).
 */
export function routeFor(net: Network, t: Train, stops: StopTime[] | undefined): TrainRoute | null {
  const graph = graphFor(net);
  const idx = indexFor(net);
  let waypoints: string[];
  let calls: Set<string> | null = null;

  // Off-map ends join the map at a gateway (Sligo → Kilcock, Cork → Kildare…).
  const at = (name: string | null | undefined) => (name ? idx.place(name) : undefined);
  const all = stops ?? [];
  const onMap = all.filter((s) => s.nodeId);
  if (onMap.length >= 2 || (onMap.length >= 1 && all.length >= 2)) {
    waypoints = [
      all[0]!.nodeId ? undefined : at(all[0]!.name),
      ...onMap.map((s) => s.nodeId!), // includes passing (timing) points, for the right path
      all.at(-1)!.nodeId ? undefined : at(all.at(-1)!.name),
    ].filter((x): x is string => !!x);
    calls = new Set(onMap.filter((s) => s.kind !== 'timing').map((s) => s.nodeId!));
  } else {
    if (!t.position) return null;
    waypoints = [at(t.origin), t.position.fromId, t.position.toId, at(t.destination)].filter((x): x is string => !!x);
  }
  waypoints = waypoints.filter((w, i) => w !== waypoints[i - 1]);

  const nodes: string[] = [waypoints[0]!];
  for (let i = 1; i < waypoints.length; i++) {
    const leg = shortestPath(graph, waypoints[i - 1]!, waypoints[i]!);
    if (leg) nodes.push(...leg.slice(1));
  }
  return { nodes, calls };
}

// The network is static, so build these once.
let cache: { net: Network; graph: ReturnType<typeof buildGraph>; idx: ReturnType<typeof buildStationIndex> } | null = null;
function ensure(net: Network) {
  if (!cache || cache.net !== net) cache = { net, graph: buildGraph(net), idx: buildStationIndex(net) };
  return cache;
}
const graphFor = (net: Network) => ensure(net).graph;
const indexFor = (net: Network) => ensure(net).idx;

/** The map station a train terminates at, if its destination is on the map. */
export function destinationNode(net: Network, t: Train): string | undefined {
  return t.destination ? indexFor(net).byName(t.destination)?.id : undefined;
}
