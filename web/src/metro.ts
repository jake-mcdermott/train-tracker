/**
 * MetroLink, the planned Swords–Charlemont metro: drawn "for fun" as a hollow
 * line, the way tube maps show a line that's being built. It isn't part of the
 * live network (no trains, nothing to click), just a picture of what's coming.
 *
 * Stations as approved (Railway Order, 2026), north to south. Interchanges:
 * Glasnevin (Maynooth & Kildare lines) and Tara Street (DART & commuter).
 * Coordinates are network grid units, as drawn (already stretched; see
 * stretchY in shared/src/network.ts).
 */
import { UNIT, LINE_WIDTH } from './geometry.ts';
import { el } from './svg.ts';

/**
 * Turn the MetroLink on or off. Everything it needs follows this switch: the
 * line and stations (render.ts), its row in the key (main.ts), and the small
 * moves that make room for it — Drumcondra's name to the east of its dot
 * (main.ts), Croke Park and the Finglas label nudged, and the Spire's
 * "O'Connell St" label dropped (scenery.ts).
 */
export const SHOW_METRO = false;

export const METRO_COLOUR = '#00a19a';
export const METRO_NAME = 'MetroLink (planned)';

/** The line's corners, north to south. */
const ROUTE: [number, number][] = [
  [1, -16.8],   // Estuary
  [1, -12.6],   // bend below the airport
  [-3, -8.6],   // bend above Northwood
  [-3, 0],      // bend below O'Connell Street
  [0, 3],       // Tara Street
  [0, 5.8],     // Charlemont
];

type Side = 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
const STATIONS: { name: string; x: number; y: number; side: Side; interchange?: boolean }[] = [
  { name: 'Estuary', x: 1, y: -16.8, side: 'w' },
  { name: 'Seatown', x: 1, y: -15.9, side: 'w' },
  { name: 'Swords Central', x: 1, y: -15.0, side: 'w' },
  { name: 'Fosterstown', x: 1, y: -14.1, side: 'w' },
  { name: 'Airport', x: 1, y: -13.2, side: 'w' },
  { name: 'Dardistown', x: -1, y: -10.6, side: 'se' },
  { name: 'Northwood', x: -3, y: -8.0, side: 'e' },
  { name: 'Ballymun', x: -3, y: -7.0, side: 'e' },
  { name: 'Collins Avenue', x: -3, y: -6.0, side: 'e' },
  { name: 'Griffith Park', x: -3, y: -5.0, side: 'e' },
  { name: 'Glasnevin', x: -3, y: -4, side: 'ne', interchange: true },
  { name: 'Mater', x: -3, y: -1.8, side: 'e' },
  { name: "O'Connell Street", x: -3, y: -0.55, side: 'w' },
  // Tara Street: the metro passes under the existing station's marker.
  { name: "St Stephen's Green", x: 0, y: 4.4, side: 'w' },
  { name: 'Charlemont', x: 0, y: 5.8, side: 'w' },
];

const R = 18; // corner radius, px

/** A polyline with rounded corners, like the other lines. */
function roundedPath(pts: [number, number][]): string {
  const p = pts.map(([x, y]) => ({ x: x * UNIT, y: y * UNIT }));
  let d = `M${p[0]!.x} ${p[0]!.y}`;
  for (let i = 1; i < p.length - 1; i++) {
    const a = p[i - 1]!, b = p[i]!, c = p[i + 1]!;
    const l1 = Math.hypot(b.x - a.x, b.y - a.y), l2 = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(R, l1 / 2, l2 / 2);
    const s = { x: b.x - ((b.x - a.x) / l1) * r, y: b.y - ((b.y - a.y) / l1) * r };
    const e = { x: b.x + ((c.x - b.x) / l2) * r, y: b.y + ((c.y - b.y) / l2) * r };
    d += ` L${s.x.toFixed(1)} ${s.y.toFixed(1)} Q${b.x} ${b.y} ${e.x.toFixed(1)} ${e.y.toFixed(1)}`;
  }
  const last = p[p.length - 1]!;
  return d + ` L${last.x} ${last.y}`;
}

const D = Math.SQRT1_2;
const SIDE: Record<Side, { x: number; y: number; anchor: string }> = {
  e: { x: 1, y: 0, anchor: 'start' }, w: { x: -1, y: 0, anchor: 'end' },
  ne: { x: D, y: -D, anchor: 'start' }, nw: { x: -D, y: -D, anchor: 'end' },
  se: { x: D, y: D, anchor: 'start' }, sw: { x: -D, y: D, anchor: 'end' },
};

/** The line goes under the national rail lines (`linesLayer`); its stations and names above them. */
export function renderMetro(svg: SVGSVGElement, linesLayer: Element, labelsLayer: Element) {
  const line = el('g', { class: 'metro metro-line', 'aria-hidden': 'true' });
  svg.insertBefore(line, linesLayer);
  const d = roundedPath(ROUTE);
  // Hollow: the line's colour as a casing, the land showing through the middle.
  el('path', { d, class: 'metro-casing', stroke: METRO_COLOUR, 'stroke-width': LINE_WIDTH, fill: 'none', 'stroke-linejoin': 'round' }, line);
  el('path', { d, class: 'metro-core', 'stroke-width': LINE_WIDTH - 3, fill: 'none', 'stroke-linejoin': 'round' }, line);

  const marks = el('g', { class: 'metro metro-stations', 'aria-hidden': 'true' });
  svg.insertBefore(marks, labelsLayer);
  for (const s of STATIONS) {
    const c = { x: s.x * UNIT, y: s.y * UNIT };
    el('circle', { cx: c.x, cy: c.y, r: s.interchange ? 6 : 4, class: s.interchange ? 'metro-ix' : 'metro-stop', stroke: METRO_COLOUR }, marks);
    const v = SIDE[s.side];
    const dist = (s.interchange ? 6 : 4) + 7;
    const ty = c.y + v.y * dist + (v.y < -0.1 ? -1 : v.y > 0.1 ? 9 : 4);
    const t = el('text', { x: c.x + v.x * dist, y: ty, 'text-anchor': v.anchor, class: 'metro-label' }, marks);
    t.textContent = s.name;
  }
}
