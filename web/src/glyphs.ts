/**
 * The map's own symbols, shared with the panels so a train or a station looks
 * the same wherever it appears.
 */

/**
 * How a station shows it has a train in it:
 *  - 'indicator': the station marker fills in, like a platform indicator, with
 *    a small arrow pointing the way the train will go (or, with several, how
 *    many there are);
 *  - 'train': the train itself sits on the station;
 *  - 'lamp': the station turns yellow (the original).
 */
export const STATION_TRAINS = 'indicator' as 'indicator' | 'train' | 'lamp';
/** Trains a little bigger, with a thin outer edge (all but the original look). */
export const TRAINS_ON_STATIONS = STATION_TRAINS !== 'lamp';

/** A running train: a pointed arrow facing its direction of travel (points right at 0°). */
export const TRAIN_PATH = 'M-7 -5H2.2Q3.4 -5 4.3 -4.2L8.4 -0.8Q9.3 0 8.4 0.8L4.3 4.2Q3.4 5 2.2 5H-7Q-9 5 -9 3V-3Q-9 -5 -7 -5Z';
export const TRAIN_SHAPE = `<path class="body arrow" d="${TRAIN_PATH}"/>`;
/** Inside a station marker with one train in it: the train's own shape, small (points right at 0°). */
export const INDICATOR_SCALE = 0.55;
export const INDICATOR_ARROW = TRAIN_PATH;
/** A train in a station: hidden (the station fills yellow instead); kept so the marker can switch back to it. */
export const STOPPED_SHAPE = '<circle class="body dot" r="3"/>';

/** The train arrow as a standalone icon, pointing `deg` degrees (90 = down). */
export const trainIcon = (deg = 0, cls = '') =>
  `<svg class="glyph-train ${cls}" viewBox="-11 -11 22 22" width="22" height="22" aria-hidden="true"><path d="${TRAIN_PATH}" transform="rotate(${deg})"/></svg>`;

/**
 * A station marker as drawn on the map: a white circle with a dark outline, or
 * a pill for interchanges and termini. `lit` = a train is in it (filled yellow).
 */
export function stationIcon(opts: { pill?: boolean; lit?: boolean; cls?: string } = {}) {
  const shape = opts.pill
    ? '<rect x="-10" y="-6" width="20" height="12" rx="6"/>'
    : '<circle r="5.5"/>';
  return `<svg class="glyph-station${opts.lit ? ' lit' : ''} ${opts.cls ?? ''}" viewBox="-12 -8 24 16" width="24" height="16" aria-hidden="true">${shape}</svg>`;
}

/** Close button glyph, drawn to match the share icon's stroke. */
export const CLOSE_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>';

/**
 * The map key's "Trains" entries (main.ts), also used by the intro cards
 * (intro.ts): the same small pictures wherever they're explained.
 */
const legendMarker = (inner: string) => `<svg class="legend-marker" viewBox="-13 -8 26 16" width="52" height="32" aria-hidden="true">${inner}</svg>`;
const OCCUPIED = `<g class="station occupied"><rect x="-11" y="-6" width="22" height="12" rx="6"/></g>`;
const COUNT = (n: number) => `<g class="badge" transform="translate(9 -4)"><circle r="5.5"/><text y="3" text-anchor="middle">${n}</text></g>`;
// Sized to sit inside the legend's 16-unit-high rows.
const mini = (x: number, deg: number, k = INDICATOR_SCALE) => `<path class="ind-arrow" d="${INDICATOR_ARROW}" transform="translate(${x} 0) rotate(${deg}) scale(${k})"/>`;
export const LEGEND_TRAINS: { marker: string; label: string }[] = STATION_TRAINS === 'indicator'
  ? [
      { marker: legendMarker(`<g class="train">${TRAIN_SHAPE}</g>`), label: 'Train on its way' },
      { marker: legendMarker(`<g class="station"><circle r="6.6"/>${mini(0, 0, 0.5)}</g>`), label: 'Train in a station, and the way it’s going' },
      { marker: legendMarker(`<g class="station"><rect x="-8.5" y="-6.5" width="17" height="13" rx="6.5"/>${mini(-2.9, -90, 0.48)}${mini(2.9, 90, 0.48)}<g class="ind-badge" transform="translate(9.5 -5.5)"><circle r="4.2"/><text y="2.5" text-anchor="middle">2</text></g></g>`), label: 'Several in a station. Tap to choose' },
    ]
  : TRAINS_ON_STATIONS
  ? [
      { marker: legendMarker(`<g class="train">${TRAIN_SHAPE}</g>`), label: 'A train. In a station, it takes the station’s place' },
      { marker: legendMarker(`<g class="train">${TRAIN_SHAPE}</g>${COUNT(3)}`), label: 'Several trains in a station. Tap to choose' },
    ]
  : [
      { marker: legendMarker(`<g class="train">${TRAIN_SHAPE}</g>`), label: 'Train en-route' },
      { marker: legendMarker(OCCUPIED), label: 'Train in a station' },
      { marker: legendMarker(`${OCCUPIED}${COUNT(2)}`), label: 'More than one. Tap to choose' },
    ];

/** Alarm bell (24×24 box): the train panel's button, and the badge on a station with an alarm. */
export const BELL_PATH = 'M12 3.5a5.5 5.5 0 0 0-5.5 5.5v3.6L4.8 15.6a.8.8 0 0 0 .7 1.2h13a.8.8 0 0 0 .7-1.2l-1.7-3V9A5.5 5.5 0 0 0 12 3.5zM9.8 19a2.3 2.3 0 0 0 4.4 0';
export const BELL_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${BELL_PATH}"/></svg>`;
