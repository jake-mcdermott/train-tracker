import type { Network } from '@tt/shared';
import { LINE_GAP, LINE_WIDTH, UNIT, type Geometry } from './geometry.ts';
import { PHOENIX_PARK, renderFurniture, renderScenery } from './scenery.ts';
import { renderWater } from './water.ts';
import { renderMetro, SHOW_METRO } from './metro.ts';
import { el } from './svg.ts';

export { el };

export interface MapLayers {
  svg: SVGSVGElement;
  trains: SVGGElement;
}

export function renderMap(container: HTMLElement, net: Network, geo: Geometry): MapLayers {
  const svg = el('svg', { class: 'map', role: 'img', 'aria-label': 'Dublin rail network' });
  container.appendChild(svg);

  const linesG = el('g', { class: 'lines' }, svg);
  renderScenery(svg, linesG);
  renderWater(svg, linesG);
  renderFurniture(svg, linesG, net.lines.map((l) => l.colour));
  // Draw in reverse network order so the first-listed lines sit on top at crossings.
  for (const line of [...net.lines].reverse()) {
    const g = el('g', { class: `line line-${line.id}`, 'data-line': line.id }, linesG);
    for (const d of geo.linePaths.get(line.id) ?? []) {
      el('path', { d, stroke: line.colour, 'stroke-width': LINE_WIDTH, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g);
    }
  }

  drawPhoenixParkTunnel(linesG, net, geo);

  const stationsG = el('g', { class: 'stations' }, svg);
  const labelsG = el('g', { class: 'labels' }, svg);
  if (SHOW_METRO) renderMetro(svg, linesG, stationsG); // the planned MetroLink, under the live network
  const labelsLayer = labelsG;
  const colourOf = new Map(net.lines.map((l) => [l.id, l.colour]));

  // Where a line carries on beyond the map: a dashed stub in the line's colour and a "To …" sign.
  const onward = el('g', { class: 'onward' }, linesG);
  for (const gw of net.gateways) {
    if (gw.quiet) continue;
    const node = net.nodes[gw.node];
    const seg = [...geo.segments.values()].find((sg) => sg.from === gw.node || sg.to === gw.node);
    if (!node || !seg) continue;
    const other = net.nodes[seg.from === gw.node ? seg.to : seg.from]!;
    const len = Math.hypot(node.x - other.x, node.y - other.y) || 1;
    const dir = { x: (node.x - other.x) / len, y: (node.y - other.y) / len };
    const c = { x: node.x * UNIT, y: node.y * UNIT };
    const colour = colourOf.get(seg.order[0]!) ?? '#16181d';
    const a0 = { x: c.x + dir.x * 10, y: c.y + dir.y * 10 };
    const a1 = { x: c.x + dir.x * 46, y: c.y + dir.y * 46 };
    el('path', {
      d: `M${a0.x.toFixed(1)} ${a0.y.toFixed(1)} L${a1.x.toFixed(1)} ${a1.y.toFixed(1)}`,
      stroke: colour, 'stroke-width': LINE_WIDTH, 'stroke-dasharray': '7 5', fill: 'none', class: 'onward-stub',
    }, onward);
    const tp = { x: a1.x + dir.x * 10, y: a1.y + dir.y * 10 };
    const anchor = dir.x > 0.3 ? 'start' : dir.x < -0.3 ? 'end' : 'middle';
    const dy = dir.y < -0.3 ? -2 : dir.y > 0.3 ? 11 : 4.5;
    const t = el('text', { x: tp.x.toFixed(1), y: (tp.y + dy).toFixed(1), 'text-anchor': anchor, class: 'onward-label' }, labelsLayer);
    t.textContent = gw.label;
  }

  for (const s of geo.stations) {
    const g = el('g', {
      class: `station${s.interchange ? ' interchange' : ''}`,
      transform: `translate(${s.centre.x.toFixed(1)} ${s.centre.y.toFixed(1)})`,
      'data-code': s.station.id,
    }, stationsG);
    el('title', {}, g).textContent = `${s.station.apiName} (${s.station.id})`;
    // A bigger, invisible target than the small marker, so it's easy to point at.
    el('path', { class: 'hit', d: 'M-11 0a11 11 0 1 0 22 0a11 11 0 1 0 -22 0' }, g);

    if (s.interchange || s.width > 1) {
      const h = 12;
      const w = (s.width - 1) * LINE_GAP + h;
      el('rect', { x: -w / 2, y: -h / 2, width: w, height: h, rx: h / 2, transform: `rotate(${s.angle.toFixed(1)})` }, g);
    } else {
      el('circle', { r: 4.5, stroke: colourOf.get(s.lineIds[0]!) ?? '#111' }, g);
    }

    const t = el('text', { x: s.label.x.toFixed(1), y: s.label.y.toFixed(1), 'text-anchor': s.label.anchor, class: 'label', 'data-code': s.station.id }, labelsG);
    s.label.lines.forEach((ln, i) => {
      const span = el('tspan', { x: s.label.x.toFixed(1), dy: i === 0 ? 0 : s.label.baselineShift }, t);
      span.textContent = ln;
    });
  }

  const trains = el('g', { class: 'trains' }, svg);
  return { svg, trains };
}

/**
 * White chevrons along a route, pointing the way the train travels (the
 * route path runs origin → destination). Evenly spaced, clear of the ends.
 */
const ARROW_SPACING = 40;
function drawDirectionArrows(layer: SVGGElement, path: SVGPathElement) {
  const total = path.getTotalLength();
  if (total < ARROW_SPACING) return;
  const arrows = el('g', { class: 'route-arrows' }, layer);
  const n = Math.floor((total - 20) / ARROW_SPACING);
  const start = (total - (n - 1) * ARROW_SPACING) / 2;
  for (let i = 0; i < n; i++) {
    const l = start + i * ARROW_SPACING;
    const a = path.getPointAtLength(Math.max(0, l - 2));
    const b = path.getPointAtLength(Math.min(total, l + 2));
    const p = path.getPointAtLength(l);
    const deg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
    // Sized to sit inside the 7px route line (±1.9 + half the 1.4 stroke < 3.5).
    el('path', { d: 'M-1.4 -1.9 L1 0 L-1.4 1.9', transform: `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)}) rotate(${deg.toFixed(0)})` }, arrows);
  }
}

/**
 * The Glasnevin → Islandbridge link runs in the Phoenix Park Tunnel: mark the
 * part of that segment inside the park with a dashed white centre line.
 */
function drawPhoenixParkTunnel(layer: SVGGElement, net: Network, geo: Geometry) {
  const a = net.nodes['J_GLN'], b = net.nodes['J_PPT'];
  if (!a || !b) return;
  const p = PHOENIX_PARK;
  const g = el('g', { class: 'tunnel' }, layer);
  // Dash the red line's own drawn path (same offset strand, same rounded
  // corners) only where it runs under the park. The stretch is measured along
  // the path and filled with a whole number of dashes, so both ends finish on
  // a complete dash just inside the park's edge.
  const inPark = (pt: DOMPoint) =>
    pt.x > p.x0 * UNIT && pt.x < p.x1 * UNIT && pt.y > p.y0 * UNIT && pt.y < p.y1 * UNIT;
  for (const line of net.lines) {
    if (!geo.lineUsesSegment(line.id, 'J_GLN', 'J_PPT')) continue;
    for (const d of geo.linePaths.get(line.id) ?? []) {
      const path = el('path', { d, class: 'tunnel-dash' }, g);
      const total = path.getTotalLength();
      let from = -1, to = -1;
      for (let l = 0; l <= total; l += 1) {
        if (inPark(path.getPointAtLength(l))) { if (from < 0) from = l; to = l; }
      }
      if (from < 0 || to - from < 20) { path.remove(); continue; }
      const INSET = 3, DASH = 5, GAP = 4;
      const start = from + INSET, len = to - INSET - start;
      const n = Math.max(1, Math.round((len + GAP) / (DASH + GAP)));
      const k = (len + GAP) / (n * (DASH + GAP)); // stretch the pattern to fit exactly
      const pattern = [0, start];
      for (let i = 0; i < n; i++) pattern.push(DASH * k, i < n - 1 ? GAP * k : total);
      path.setAttribute('stroke-dasharray', pattern.map((v) => v.toFixed(2)).join(' '));
    }
  }
  el('title', {}, g).textContent = 'Phoenix Park Tunnel';

  // Label alongside the diagonal, on its south-east side, inside the park.
  const tAt = (y: number) => (y - a.y) / (b.y - a.y);
  const t0 = Math.max(0, Math.min(tAt(p.y0), tAt(p.y1))), t1 = Math.min(1, Math.max(tAt(p.y0), tAt(p.y1)));
  const tm = t0 + (t1 - t0) * 0.36; // up the straight part, clear of the bend
  const mid = { x: (a.x + (b.x - a.x) * tm) * UNIT, y: (a.y + (b.y - a.y) * tm) * UNIT };
  let deg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
  if (deg > 90) deg -= 180;
  if (deg < -90) deg += 180;
  const lx = (mid.x + 13).toFixed(1), ly = (mid.y + 13).toFixed(1);
  const t = el('text', { x: lx, y: ly, class: 'tunnel-label', 'text-anchor': 'middle', transform: `rotate(${deg.toFixed(0)} ${lx} ${ly})` }, g);
  t.textContent = 'Phoenix Park Tunnel';
}

export interface RouteFocus {
  d: string;
  colour: string;
  nodes: Set<string>;
  /** Stops the train calls at (null = unknown, treat all route stations as calls). */
  calls: Set<string> | null;
  /** Stations already behind the train on this journey (drawn greyed). */
  passed: Set<string>;
  /** More of the route in other colours (a journey with a change: the second train's line). */
  more?: { d: string; colour: string }[];
}

/**
 * Focus mode: draw one train's route on top and fade everything else
 * (all lines, stations/labels off the route, other trains — see style.css).
 * Stations the train passes without stopping are half-faded. Pass null to clear.
 */
let routeClearTimer: number | undefined;

export function setRouteFocus(svg: SVGSVGElement, focus: RouteFocus | null) {
  svg.classList.toggle('focus', focus != null);
  let layer = svg.querySelector<SVGGElement>('g.route');
  if (!layer) {
    layer = el('g', { class: 'route' });
    svg.insertBefore(layer, svg.querySelector('g.stations'));
  }
  // Clearing: leave the highlighted route in place while the other lines fade
  // back in (CSS fades it out after them), then remove it. Removing it at once
  // let the route dip to the faded lines underneath, which read as a flash.
  clearTimeout(routeClearTimer);
  if (!focus) {
    const l = layer;
    routeClearTimer = window.setTimeout(() => { if (!svg.classList.contains('focus')) l.replaceChildren(); }, 700);
  } else {
    layer.replaceChildren();
  }
  if (focus) {
    for (const part of [{ d: focus.d, colour: focus.colour }, ...(focus.more ?? [])]) {
      if (!part.d) continue;
      const path = el('path', { d: part.d, stroke: part.colour, 'stroke-width': LINE_WIDTH + 1, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, layer);
      drawDirectionArrows(layer, path);
    }
  }
  svg.querySelectorAll<SVGElement>('.station, .label').forEach((e) => {
    const code = e.dataset.code ?? '';
    const on = !!focus && focus.nodes.has(code);
    e.classList.toggle('on-route', on);
    e.classList.toggle('passed-through', on && !!focus!.calls && !focus!.calls.has(code));
    e.classList.toggle('behind', on && focus!.passed.has(code));
  });
}
