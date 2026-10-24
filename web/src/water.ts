import { stretchY } from '@tt/shared';
import { pathD, UNIT, type Pt } from './geometry.ts';
import { el } from './svg.ts';
import { LAND_CLIP_ID } from './scenery.ts';

/**
 * Dublin Bay, the Irish Sea and the Liffey, drawn in the same grid units as
 * the network (see shared/src/network.ts) and kept octilinear so the coast
 * reads as part of the diagram, Hong Kong MTR-style.
 *
 * The coast is set back from the coastal lines far enough that station
 * labels (which sit on the seaward side) stay on land.
 */
const FAR = 60;

// Clockwise around the water. Coast lines used:
//   north coast   x = 10.5           (east of the Northern line)
//   Clontarf      x + y = 4.6        (south-east of the DART labels)
//   south coast   y = x - 3          (north-east of the DART labels)
//   Killiney→     x = 20.5
const SEA_GRID: [number, number][] = [
  [10.5, -FAR],
  [10.5, -10.75],          // Baldoyle / north of Howth peninsula
  [16.5, -10.75],
  [17.5, -9.75],           // Howth Head
  [17.5, -7.75],
  [16.5, -6.75],
  [11.35, -6.75],          // south shore of the peninsula (Sutton)
  // The Liffey is part of the sea shape, so it widens smoothly into the bay.
  [6.4, -1.8],             // coast bends in towards the river mouth…
  [4.4, 0.3],              // …and the estuary narrows (rounded by pathD)
  [2.4, 0.65],             // north quay
  [-8.5, 0.65],            // up-river to Islandbridge…
  [-8.5, 0.95],            // …round the end…
  [2.4, 0.95],             // south quay
  [4.4, 1.35],
  [6.6, 3.6],              // back onto the south coast line (Sandymount Strand)
  [20.5, 17.5],            // Dalkey
  [20.5, FAR],
  [FAR, FAR],
  [FAR, -FAR],
];

/** Laid out on the compact grid, then stretched with the network (see stretchY). */
const stretch = (pts: [number, number][]): [number, number][] => pts.map(([x, y]) => [x, stretchY(y)]);
const SEA = stretch(SEA_GRID);

/** Wave glyphs in open water (grid units). */
const WAVES: [number, number][] = stretch([
  [8.6, -1.6], [11.5, 2.5], [14.2, -3.2], [16.5, 7.5], [19.5, 3.2], [21.5, -2.5],
  [22.5, 11], [22.5, 19], [22, 27], [21.5, 31.5],
  [13.2, -13.5], [14.5, -20.5], [13.5, -26], [19.5, -16], [21.5, -23], [21.5, -9.5],
]);
const WAVE_COLOUR = '#bfd5e7';

/** Ripple lines: distance from the coast (px) and colour — outermost first, fading out to sea. */
const RIPPLES: [number, string][] = [
  [46, '#e9f1f8'],
  [28, '#dde9f3'],
  [13, '#d3e3f0'],
];

const LABELS: { x: number; y: number; text: string; size: number }[] = [
  { x: 10.2, y: stretchY(1.2), text: 'Dublin Bay', size: 15 },
  { x: 21, y: stretchY(4.5), text: 'Irish Sea', size: 18 },
  { x: -3.4, y: 0.8, text: 'River Liffey', size: 10 },
];

const px = ([x, y]: [number, number]): Pt => ({ x: x * UNIT, y: y * UNIT });

export function renderWater(svg: SVGSVGElement, before: Element) {
  // Clipped to the land card so the sea stops at the map's edge.
  const g = el('g', { class: 'water', 'aria-hidden': 'true', 'clip-path': `url(#${LAND_CLIP_ID})` });
  svg.insertBefore(g, before);

  el('path', { class: 'sea', d: pathD(SEA.map(px), 60, true) }, g);

  // Coastal ripples: faint lines following the coast out into the sea, like
  // contour lines on an old chart. Each ring is a wide stroke of the coast in
  // ripple colour with a slightly narrower stroke of water colour on top,
  // leaving a hairline at that distance; all clipped to the sea itself.
  // The rings run straight past the river mouth (estuary points left out):
  // following both banks of the funnel would squeeze them into a spike.
  const coast = stretch(SEA_GRID.filter(([x, y]) => !(x < 6 && y > -1 && y < 2)));
  const seaD = pathD(coast.map(px), 60, true);
  const defs = el('defs', {}, g);
  el('path', { d: seaD }, el('clipPath', { id: 'sea-clip' }, defs));
  const ripples = el('g', { class: 'ripples', 'clip-path': 'url(#sea-clip)' }, g);
  for (const [dist, colour] of RIPPLES) {
    el('path', { d: seaD, fill: 'none', stroke: colour, 'stroke-width': dist * 2 + 1.2, 'stroke-linejoin': 'round' }, ripples);
    el('path', { d: seaD, fill: 'none', stroke: 'var(--water)', 'stroke-width': dist * 2 - 1.2, 'stroke-linejoin': 'round' }, ripples);
  }

  drawBayFeatures(g);

  // Waves: two short offset rows of crests. Drawn as ordinary paths with the
  // colour set right on them (not <use> copies, which some browsers render
  // without the stylesheet — that's what turned them into black blobs).
  const crest = 'q3.5 -3.2 7 0 t7 0 t7 0';
  const waves = el('g', { class: 'waves' }, g);
  for (const [wx, wy] of WAVES) {
    const p = px([wx, wy]);
    const attrs = { fill: 'none', stroke: WAVE_COLOUR, 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    el('path', { ...attrs, d: `M${(p.x - 10.5).toFixed(1)} ${(p.y - 2.5).toFixed(1)} ${crest}` }, waves);
    el('path', { ...attrs, d: `M${(p.x - 7).toFixed(1)} ${(p.y + 4).toFixed(1)} ${crest}` }, waves);
  }

  for (const l of LABELS) {
    const p = px([l.x, l.y]);
    const t = el('text', { x: p.x, y: p.y + l.size * 0.35, class: 'water-label', 'font-size': l.size, 'text-anchor': 'middle' }, g);
    t.textContent = l.text;
  }
}

/**
 * The Poolbeg chimneys on the south side of the Liffey mouth.
 * Colours come from CSS (with inline fallbacks), so both themes work.
 */
const POOLBEG: [number, number] = [5.15, stretchY(2.55)];

function drawBayFeatures(parent: SVGGElement) {
  const g = el('g', { class: 'bay-features' }, parent);
  // Poolbeg: two tall, red-and-white banded chimneys standing on the shore.
  const p = px(POOLBEG);
  for (const dx of [-5, 5]) {
    const c = el('g', { transform: `translate(${p.x + dx} ${p.y})` }, g);
    el('path', { class: 'chimney', d: 'M-2.6 0 L-1.8 -34 L1.8 -34 L2.6 0 Z', fill: '#c8553d' }, c);
    for (const y of [-29, -19, -9]) el('rect', { class: 'band', x: -2.4, y, width: 4.8, height: 4, fill: '#ffffff' }, c);
  }
  const lbl = el('text', { class: 'feature-label', fill: '#a39068', x: p.x, y: p.y + 11, 'text-anchor': 'middle' }, g);
  lbl.textContent = 'Poolbeg';
}
