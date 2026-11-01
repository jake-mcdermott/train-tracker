import { stretchY } from '@tt/shared';
import { UNIT } from './geometry.ts';
import { SHOW_METRO } from './metro.ts';
import { el } from './svg.ts';

/**
 * Land-side context for the schematic: the land "card" the map sits on
 * (which bounds the map and clips the sea), Phoenix Park, the Dublin and
 * Wicklow Mountains, and Dublin Airport. All in network grid units and kept
 * deliberately quiet so the lines stay the focus.
 */

/** The land card, in grid units. Everything outside is the neutral surround. */
export const FRAME = { minX: -31.75, minY: -30.2, maxX: 24, maxY: 34 }; // top raised for Dundalk
export const FRAME_PX = {
  minX: FRAME.minX * UNIT, minY: FRAME.minY * UNIT, maxX: FRAME.maxX * UNIT, maxY: FRAME.maxY * UNIT,
};
const FRAME_RADIUS = 48;
export const LAND_CLIP_ID = 'land-clip';

/** Scenery is laid out on the same compact grid as the network, then stretched with it. */
const S = <T extends [number, number, ...unknown[]]>(pts: T[]): T[] => pts.map(([x, y, ...rest]) => [x, stretchY(y), ...rest] as unknown as T);

/** [x, y, scale] — peaks are placed west of the DART coast, clear of station labels. */
const DUBLIN_MOUNTAINS: [number, number, number][] = S([
  [-6, 12, 1.2], [-4.4, 11.2, 1.6], [-2.6, 12, 1.3], [-1, 11.6, 1.0],
  [-3.5, 13.6, 1.1], [-5.4, 14.2, 0.9], [-1.6, 13.8, 1.2],
]);
const WICKLOW_MOUNTAINS: [number, number, number][] = S([
  [7, 24, 1.4], [9, 23.4, 1.8], [11, 24.4, 1.3], [12.8, 23.8, 1.1],
  [8.2, 26, 1.2], [10.4, 26.4, 1.5], [12.4, 26.2, 1.0], [9.4, 28.2, 1.1], [11.6, 28.4, 1.3],
]);

/** Phoenix Park sits between the Maynooth line and the Liffey; the Phoenix Park Tunnel runs beneath it. */
export const PHOENIX_PARK = { x0: -9.7, y0: stretchY(-1.45), x1: -3.9, y1: stretchY(0.05) };

const AIRPORT = { x: 3, y: stretchY(-12.2) };

/**
 * Heritage landmarks beyond the suburbs, drawn as small hand-made glyphs in
 * the scenery colours: Maynooth University and Glendalough (in the Wicklow
 * Mountains). The 'mound' (Newgrange) and 'hill' (Hill of Tara) glyphs are
 * kept for reuse.
 */
const LANDMARKS: { x: number; y: number; name: string; glyph: 'mound' | 'hill' | 'tower' | 'college' }[] = [
  { x: -23, y: stretchY(-5.9), name: 'Maynooth University', glyph: 'college' }, // just north of Maynooth station
  { x: 5.4, y: stretchY(27.4), name: 'Glendalough', glyph: 'tower' },
];

/** Stadiums, next to the stations you'd use for them. */
const STADIUMS: { x: number; y: number; name: string }[] = [
  // Between Drumcondra and Connolly (nudged up, above Drumcondra's name, when the MetroLink is shown).
  SHOW_METRO ? { x: -0.2, y: stretchY(-2.6), name: 'Croke Park' } : { x: 0.1, y: stretchY(-1.95), name: 'Croke Park' },
  { x: 3.15, y: stretchY(7.05), name: 'Aviva Stadium' }, // beside Lansdowne Road
];

/**
 * The M50 ring road, roughly where it really crosses the railways: at Navan
 * Road Parkway, between Park West and Clondalkin, south of Dundrum, and on
 * to Shankill. Grid units, octilinear.
 */
const M50: [number, number][] = S([
  // Out past Navan Road Parkway (inside the ring) to cross the Maynooth line
  // west of it, then back in to cross the Kildare line east of Clondalkin.
  [1.5, -8.5], [-7.1, -8.5], [-12, -3.6], [-12, -1.6], [-10.4, 0], [-10.4, 3.6], [-7.5, 6.5], [-0.5, 6.5], [13, 20],
]);
const M50_SHIELDS: [number, number][] = S([[-3.5, -8.5], [-9.4, -6.2], [5.5, 12.5]]);

/** District names, HK MTR-style: quiet, spaced capitals in the empty land. */
const DISTRICTS: [number, number, string][] = S([
  [2.5, -15.4, 'Swords'],
  [SHOW_METRO ? -5.2 : -4, -6.8, 'Finglas'], // moved west, clear of the MetroLink, when it's shown
  [-11.6, -7.9, 'Blanchardstown'],
  [-15.5, -0.9, 'Lucan'],
  [-9.6, 8.8, 'Tallaght'],
  [-9.2, 19.9, 'Blessington'],
]);

// Material Icons "flight" glyph (Apache 2.0), 24×24 box.
const PLANE = 'M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z';

const px = (v: number) => v * UNIT;

export function renderScenery(svg: SVGSVGElement, before: Element) {
  const g = el('g', { class: 'scenery', 'aria-hidden': 'true' });
  svg.insertBefore(g, before);

  // Land card + a clip path so the sea stops at its edge.
  const frame = {
    x: px(FRAME.minX), y: px(FRAME.minY),
    width: px(FRAME.maxX - FRAME.minX), height: px(FRAME.maxY - FRAME.minY),
    rx: FRAME_RADIUS,
  };
  const defs = el('defs', {}, g);
  el('rect', frame, el('clipPath', { id: LAND_CLIP_ID }, defs));
  el('rect', { ...frame, class: 'land' }, g);

  // M50 (drawn first so parks and labels sit on top)
  const road = el('g', { class: 'm50' }, g);
  const d = 'M' + M50.map(([x, y]) => `${px(x)} ${px(y)}`).join(' L');
  el('path', { d, class: 'road-casing' }, road);
  el('path', { d, class: 'road' }, road);
  for (const [x, y] of M50_SHIELDS) {
    const sh = el('g', { class: 'shield', transform: `translate(${px(x)} ${px(y)})` }, road);
    el('rect', { x: -12, y: -6.5, width: 24, height: 13, rx: 3 }, sh);
    el('text', { y: 3, 'text-anchor': 'middle' }, sh).textContent = 'M50';
  }

  for (const [x, y, name] of DISTRICTS) label(g, x, y, name.toUpperCase(), 'district', 9.5);


  // Phoenix Park
  const p = PHOENIX_PARK;
  el('rect', {
    class: 'park', x: px(p.x0), y: px(p.y0), width: px(p.x1 - p.x0), height: px(p.y1 - p.y0), rx: 18,
  }, g);
  label(g, p.x0 + 2, (p.y0 + p.y1) / 2, 'Phoenix Park', 'park-label', 10);

  // Mountains: each peak has a lit and a shaded face.
  const peaks = el('g', { class: 'mountains' }, g);
  for (const [x, y, s] of [...DUBLIN_MOUNTAINS, ...WICKLOW_MOUNTAINS]) {
    const w = 25 * s, h = 22 * s;
    const peak = el('g', { transform: `translate(${px(x).toFixed(1)} ${px(y).toFixed(1)})` }, peaks);
    el('path', { class: 'lit', d: `M${-w} 0 L0 ${-h} L0 0 Z` }, peak);
    el('path', { class: 'shade', d: `M0 ${-h} L${w} 0 L0 0 Z` }, peak);
  }
  label(g, -3.4, stretchY(15.6), 'Dublin Mountains', 'scenery-label', 14);
  label(g, 9.8, stretchY(30), 'Wicklow Mountains', 'scenery-label', 14);

  // Landmarks (colours inline as a fallback; CSS supplies both themes).
  for (const lm of LANDMARKS) {
    const lg = el('g', { class: `landmark lm-${lm.glyph}`, transform: `translate(${px(lm.x)} ${px(lm.y)}) scale(1.7)` }, g);
    if (lm.glyph === 'mound') {
      // Newgrange: a low grassy mound with its white quartz facade.
      el('path', { class: 'lm-body', d: 'M-15 0 Q-13 -10 0 -10.5 Q13 -10 15 0 Z', fill: '#dadccb' }, lg);
      el('path', { class: 'lm-quartz', d: 'M-10.5 -1.2 Q-9 -6.4 0 -6.8 Q9 -6.4 10.5 -1.2', fill: 'none', stroke: '#ffffff', 'stroke-width': 2.6, 'stroke-linecap': 'round' }, lg);
      el('rect', { class: 'lm-ink', x: -1.4, y: -4.6, width: 2.8, height: 4.6, rx: 0.6, fill: '#9da291' }, lg);
    } else if (lm.glyph === 'hill') {
      // Hill of Tara: a gentle hill with the Lia Fáil standing on top.
      el('path', { class: 'lm-body', d: 'M-16 0 Q-6 -9 0 -9 Q6 -9 16 0 Z', fill: '#e7e8dc' }, lg);
      el('rect', { class: 'lm-ink', x: -1.3, y: -15.5, width: 2.6, height: 7.5, rx: 1.3, fill: '#9da291' }, lg);
    } else if (lm.glyph === 'college') {
      // Maynooth University: a long Gothic college range with a central spire.
      el('path', { class: 'lm-body', d: 'M-14 0 V-6.5 L-11 -9 L-8 -6.5 L-5 -9 L-2 -6.5 H2 L5 -9 L8 -6.5 L11 -9 L14 -6.5 V0 Z', fill: '#dadccb' }, lg);
      el('path', { class: 'lm-ink', d: 'M-2.4 0 V-11 L0 -19 L2.4 -11 V0 Z', fill: '#9da291' }, lg);
      for (const x of [-10, -6, 6, 10]) el('rect', { class: 'lm-door', x: x - 0.7, y: -4.5, width: 1.4, height: 2.6, rx: 0.7, fill: '#f7f6f1' }, lg);
    } else {
      // Glendalough: the round tower with its conical cap and raised doorway.
      el('path', { class: 'lm-ink', d: 'M-3.4 0 L-2.8 -19 L0 -25 L2.8 -19 L3.4 0 Z', fill: '#9da291' }, lg);
      el('rect', { class: 'lm-door', x: -0.9, y: -11, width: 1.8, height: 3, rx: 0.9, fill: '#f7f6f1' }, lg);
      el('path', { class: 'lm-body', d: 'M-12 0.5 Q0 -3 12 0.5 Z', fill: '#dadccb' }, lg);
    }
    label(g, lm.x, lm.y + 0.55, lm.name, 'scenery-label landmark-label', 11);
  }

  // The Spire on O'Connell Street, just north of the Liffey and west of Connolly.
  // Placed on the final layout: it sits in the gap the city-centre stretch opened.
  {
    const SPIRE = { x: -1.9, y: 0.12 };
    const sg = el('g', { class: 'landmark lm-spire', transform: `translate(${px(SPIRE.x)} ${px(SPIRE.y)})` }, g);
    el('path', { class: 'lm-ink', d: 'M-1.6 0 L0 -34 L1.6 0 Z', fill: '#9da291' }, sg);
    el('rect', { class: 'lm-body', x: -4, y: -1.2, width: 8, height: 2.4, rx: 1.2, fill: '#dadccb' }, sg);
    // With the MetroLink shown, its O'Connell Street station beside it gives the name instead.
    if (!SHOW_METRO) el('text', { class: 'scenery-label landmark-label', x: px(SPIRE.x), y: px(SPIRE.y) + 11, 'font-size': 9.5, 'text-anchor': 'middle' }, g).textContent = "O'Connell St";
  }

  // Stadiums: a bowl of stands around a pitch.
  // Just the names, where the grounds are (no stadium drawing).
  for (const st of STADIUMS) label(g, st.x, st.y + 0.3, st.name, 'scenery-label stadium-label', 9.5);

  // Dublin Airport
  const a = el('g', { class: 'airport', transform: `translate(${px(AIRPORT.x)} ${px(AIRPORT.y)})` }, g);
  el('rect', { x: -12, y: -12, width: 24, height: 24, rx: 6 }, a);
  el('path', { d: PLANE, transform: 'translate(-9 -9) scale(0.75)' }, a);
  label(g, AIRPORT.x, AIRPORT.y + 0.75, 'Dublin Airport', 'scenery-label', 11);
}

function label(g: SVGGElement, x: number, y: number, text: string, cls: string, size: number) {
  const t = el('text', { x: px(x), y: px(y) + size * 0.35, class: cls, 'font-size': size, 'text-anchor': 'middle' }, g);
  t.textContent = text;
}

/**
 * Map furniture, drawn over land and sea: the title, centred along the top
 * of the map, with the line colours as a key strip.
 */
// Centred in the open space between the Sligo line and the Northern line's names.
const TITLE_AT = { x: -10.5, y: FRAME.minY + 1.8 };

export function renderFurniture(svg: SVGSVGElement, before: Element, lineColours: string[]) {
  const g = el('g', { class: 'furniture', 'aria-hidden': 'true' });
  svg.insertBefore(g, before);

  // The title, as a printed map has it: the name in the jake.ie header's style (Jake McDermott / trains), and a strip of the line
  // colours ruled under it.
  const tb = el('g', { class: 'title-block', transform: `translate(${px(TITLE_AT.x)} ${px(TITLE_AT.y)}) scale(2.5)` }, g);
  const title = el('text', { class: 'tb-title', x: 0, y: 40, 'text-anchor': 'middle' }, tb);
  el('tspan', { class: 'tb-home' }, title).textContent = 'Jake McDermott';
  el('tspan', { class: 'tb-sep', dx: 7 }, title).textContent = '/';
  el('tspan', { class: 'tb-here', dx: 7 }, title).textContent = 'trains';
  const strip = el('g', { class: 'tb-strip' }, tb);
  const colours = lineColours.length ? lineColours : ['#888'];
  const bars = colours.map((c) => el('rect', { y: 50, height: 3.2, rx: 1.6, fill: c }, strip));

  // Fit the colour strip to the title once the fonts are in.
  const fit = () => {
    let tw: number;
    try { tw = (title as SVGTextElement).getBBox().width; } catch { return; }
    if (!tw) return;
    const gap = 3, w = (tw - gap * (bars.length - 1)) / bars.length;
    bars.forEach((b, i) => { b.setAttribute('x', String(-tw / 2 + i * (w + gap))); b.setAttribute('width', String(w)); });
  };
  fit();
  void document.fonts?.ready.then(fit);

}
