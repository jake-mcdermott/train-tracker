import type { JunctionNode, LabelSide, Line, Network, NetworkNode, StationNode } from './types.ts';

/**
 * Hand-laid schematic of the Dublin suburban network.
 *
 * Grid origin is Dublin Connolly. Station codes, names and lat/lon come from
 * getAllStationsXML. Layout rules:
 *   - every segment is horizontal, vertical or exactly 45°
 *   - labels sit on the side away from the line (see LabelSide)
 * To extend the map, add nodes here and append ids to a line's paths;
 * `validateNetwork` (run in tests) will catch non-octilinear segments.
 */

/**
 * City-centre breathing room. The layout below is drawn on a compact grid;
 * stretchY then opens extra height along two horizontal cuts, one each side of
 * the Liffey: everything north moves up, everything south moves down. Only
 * vertical segments cross the cuts (Connolly–Tara and the Phoenix Park Tunnel
 * link), so every line stays octilinear. Scenery uses the same function so it
 * stays in step. This leaves room for the Luas through the centre later.
 */
export const CITY_STRETCH = { northCut: 0.4, southCut: 1.1, north: 1, south: 1 };
export function stretchY(y: number): number {
  const c = CITY_STRETCH;
  return y < c.northCut ? y - c.north : y > c.southCut ? y + c.south : y;
}

function st(
  id: string,
  apiName: string,
  x: number,
  y: number,
  labelSide: LabelSide,
  lat: number,
  lon: number,
  extra: { label?: string; altCodes?: string[] } = {},
): StationNode {
  return { kind: 'station', id, apiName, x, y: stretchY(y), labelSide, lat, lon, ...extra };
}

function jn(id: string, name: string, x: number, y: number): JunctionNode {
  return { kind: 'junction', id, name, x, y: stretchY(y) };
}

const nodeList: NetworkNode[] = [
  // ── City centre ────────────────────────────────────────────────
  st('CNLLY', 'Dublin Connolly', 0, 0, 'w', 53.3531, -6.24591, { label: 'Connolly' }),
  st('TARA', 'Tara Street', 0, 2, 'w', 53.347, -6.25425),
  st('PERSE', 'Dublin Pearse', 1.5, 3.5, 'ne', 53.3433, -6.24829, { label: 'Pearse' }),
  st('DCKLS', 'Docklands', 1, 0, 'e', 53.3509, -6.23929),
  st('HSTON', 'Dublin Heuston', -5, 2, 's', 53.3464, -6.29461, { label: 'Heuston' }),

  // ── Docklands link (bends only) ───────────────────────────────
  jn('J_DCK1', 'Docklands link', 1, -2),
  jn('J_DCK2', 'Docklands link', 0, -3),

  // ── Coast south: DART / South Eastern ─────────────────────────
  st('GCDK', 'Grand Canal Dock', 3, 5, 'ne', 53.3397, -6.23773),
  st('LDWNE', 'Lansdowne Road', 4.25, 6.25, 'ne', 53.3347, -6.22979),
  st('SMONT', 'Sandymount', 5.5, 7.5, 'ne', 53.3281, -6.22116),
  st('SIDNY', 'Sydney Parade', 6.75, 8.75, 'ne', 53.3206, -6.21112),
  st('BTSTN', 'Booterstown', 8, 10, 'ne', 53.3099, -6.19498),
  st('BROCK', 'Blackrock', 9.25, 11.25, 'ne', 53.3027, -6.17833),
  st('SEAPT', 'Seapoint', 10.5, 12.5, 'ne', 53.2991, -6.16512),
  st('SHILL', 'Salthill and Monkstown', 11.75, 13.75, 'ne', 53.2954, -6.15206, { label: 'Salthill &\nMonkstown' }),
  st('DLERY', 'Dun Laoghaire', 13, 15, 'ne', 53.2951, -6.13498, { label: 'Dún Laoghaire' }),
  st('SCOVE', 'Sandycove', 14.25, 16.25, 'ne', 53.2878, -6.12712),
  st('GLGRY', 'Glenageary', 15.5, 17.5, 'ne', 53.2812, -6.12289),
  st('DLKEY', 'Dalkey', 16.75, 18.75, 'e', 53.2756, -6.10333),
  st('KILNY', 'Killiney', 16.75, 20.25, 'e', 53.2557, -6.11317),
  st('SKILL', 'Shankill', 16.75, 21.75, 'e', 53.2364, -6.11691),
  st('WBROK', 'Woodbrook', 16.75, 23.25, 'e', 53.22, -6.1101),
  st('BRAY', 'Bray', 16.75, 24.75, 'e', 53.2043, -6.10046, { label: 'Bray Daly' }),
  st('GSTNS', 'Greystones', 16.75, 26.75, 'e', 53.1442, -6.06085),

  // ── North-east: DART / Northern ───────────────────────────────
  st('CTARF', 'Clontarf Road', 2, -2, 'se', 53.3629, -6.22753),
  st('KLSTR', 'Killester', 3.25, -3.25, 'se', 53.373, -6.20442),
  st('HTOWN', 'Harmonstown', 4.5, -4.5, 'se', 53.3786, -6.19131),
  st('RAHNY', 'Raheny', 5.75, -5.75, 'se', 53.3815, -6.17699),
  st('KBRCK', 'Kilbarrack', 7, -7, 'se', 53.387, -6.16163),
  st('HWTHJ', 'Howth Junction', 8.25, -8.25, 'nw', 53.3909, -6.15672, { label: 'Howth Junction\n& Donaghmede' }),
  st('BYSDE', 'Bayside', 10.25, -8.25, 's', 53.3917, -6.13678),
  st('SUTTN', 'Sutton', 12.25, -8.25, 's', 53.392, -6.11448),
  st('HOWTH', 'Howth', 14.25, -8.25, 's', 53.3891, -6.07401),
  st('GRGRD', 'Clongriffin', 8.25, -9.75, 'w', 53.4032, -6.14839),
  st('PMNCK', 'Portmarnock', 8.25, -11.25, 'w', 53.4169, -6.1512),
  st('MHIDE', 'Malahide', 8.25, -12.75, 'w', 53.4509, -6.15649),
  st('DBATE', 'Donabate', 8.25, -14.5, 'w', 53.4855, -6.15134),
  st('RLUSK', 'Rush and Lusk', 8.25, -16.25, 'w', 53.5201, -6.1439, { label: 'Rush & Lusk' }),
  st('SKRES', 'Skerries', 8.25, -18, 'w', 53.5741, -6.11933),
  st('BBRGN', 'Balbriggan', 8.25, -19.75, 'w', 53.6118, -6.18226),
  st('GSTON', 'Gormanston', 8.25, -21.5, 'w', 53.638, -6.21705),
  st('LTOWN', 'Laytown', 8.25, -23.25, 'w', 53.6794, -6.24253),
  st('DGHDA', 'Drogheda', 8.25, -25, 'w', 53.712, -6.33538),
  st('DDALK', 'Dundalk', 8.25, -26.75, 'w', 54.002, -6.413),

  // ── West: Maynooth & M3 Parkway ───────────────────────────────
  st('DCDRA', 'Drumcondra', -1.5, -1.5, 'w', 53.3632, -6.25908),
  jn('J_GLN', 'Glasnevin Junction', -3, -3),
  st('BBRDG', 'Broombridge', -5, -3, 'n', 53.3725, -6.29869),
  st('PELTN', 'Pelletstown', -7, -3, 's', 53.3752, -6.31388),
  st('ASHTN', 'Ashtown', -9, -3, 'n', 53.3755, -6.33135),
  st('PHNPK', 'Navan Road Parkway', -11, -3, 's', 53.3777, -6.34591, { label: 'Navan Road\nParkway' }),
  st('CNOCK', 'Castleknock', -13, -3, 'n', 53.3816, -6.37149),
  st('CMINE', 'Coolmine', -15, -3, 's', 53.3776, -6.39072),
  st('CLSLA', 'Clonsilla', -16.75, -3, 's', 53.3831, -6.4242),
  // The M3 Parkway branch peels off west of Clonsilla in one sweeping curve, then runs north.
  jn('J_M3', 'Clonsilla Junction', -17.5, -3),
  jn('J_M3B', 'M3 branch bend', -18.75, -4.25),
  st('LXCON', 'Leixlip (Confey)', -19, -3, 's', 53.3743, -6.48624, { label: 'Leixlip\n(Confey)' }),
  st('LXLSA', 'Leixlip (Louisa Bridge)', -21, -3, 's', 53.3704, -6.50598, { label: 'Leixlip\n(Louisa Bridge)' }),
  st('MYNTH', 'Maynooth', -23, -3, 'n', 53.378, -6.58993),
  st('KCOCK', 'Kilcock', -24.4, -3, 's', 53.4043, -6.67892),
  // Beyond Kilcock the line turns north up the empty west of the map to Longford and
  // Sligo (live coverage is good all the way): two 45° turns, not a right angle.
  jn('J_KCK', 'Kilcock bend', -25.5, -3),
  jn('J_KCK2', 'Kilcock bend (north)', -26.25, -3.75),
  st('ENFLD', 'Enfield', -26.25, -5, 'w', 53.4155, -6.8336),
  st('MLGAR', 'Mullingar', -26.25, -7.5, 'w', 53.5255, -7.3378),
  st('ETOWN', 'Edgeworthstown', -26.25, -10, 'w', 53.6886, -7.6026),
  st('LFORD', 'Longford', -26.25, -12.5, 'w', 53.7245, -7.795),
  st('DRMOD', 'Dromod', -26.25, -15, 'w', 53.8577, -7.9175),
  st('CKOSH', 'Carrick on Shannon', -26.25, -17.5, 'w', 53.9369, -8.0928, { label: 'Carrick on\nShannon' }),
  // On to Sligo. Codes for stations not yet seen in a live feed are confirmed
  // against Irish Rail's station list when the server starts (learnCodes).
  st('BOYLE', 'Boyle', -26.25, -20, 'w', 53.9675, -8.299),
  st('BMOTE', 'Ballymote', -26.25, -22.5, 'w', 54.0895, -8.5197),
  st('CLNEY', 'Collooney', -26.25, -25, 'w', 54.1874, -8.4931),
  st('SLIGO', 'Sligo', -26.25, -27.5, 'w', 54.272, -8.4826),
  st('HAFLD', 'Hansfield', -18.75, -5.75, 'e', 53.3853, -6.44205),
  st('DBYNE', 'Dunboyne', -18.75, -7, 'e', 53.4175, -6.46483),
  st('M3WAY', 'M3 Parkway', -18.75, -8.25, 'e', 53.4349, -6.46898),

  // ── South-west: Kildare (Heuston + Phoenix Park Tunnel) ───────
  // The Phoenix Park Tunnel runs diagonally under the park to its south edge,
  // then straight down across the Liffey to Islandbridge, just west of Heuston.
  jn('J_PPT', 'Phoenix Park Tunnel (south portal)', -6, 0),
  jn('J_PPS', 'Phoenix Park Tunnel link bend', -6, 1.25),
  // Merges into the Kildare line at 45°, heading west.
  jn('J_ISL', 'Islandbridge Junction', -6.75, 2),
  st('CHORC', 'Park West and Cherry Orchard', -9.5, 2, 'n', 53.334, -6.37868, {
    label: 'Park West &\nCherry Orchard',
    altCodes: ['PWESS', 'PWESF'],
  }),
  st('CLDKN', 'Clondalkin', -11.5, 2, 's', 53.3334, -6.40628, { label: 'Clondalkin /\nFonthill', altCodes: ['CLONF', 'CLONS'] }),
  st('KISHO', 'Kishoge', -13.3, 2, 'n', 53.3345, -6.43038, { altCodes: ['KISHF', 'KISHS'] }),
  st('ADMTN', 'Adamstown', -15, 2, 's', 53.3353, -6.45233, { altCodes: ['ADAMF', 'ADAMS'] }),
  // Hazelhatch sits on the straight, just east of the bend down to Sallins
  // (a station on the corner itself ends up off the line's rounded curve).
  jn('J_HZL', 'Hazelhatch bend', -17.5, 2),
  st('HZLCH', 'Hazelhatch', -16.6, 2, 'n', 53.3223, -6.52356, { label: 'Hazelhatch &\nCelbridge', altCodes: ['HAZES', 'HAZEF'] }),
  st('SALNS', 'Sallins', -19, 3.5, 'se', 53.2469, -6.66386, { label: 'Sallins &\nNaas' }),
  st('NBRGE', 'Newbridge', -20.5, 5, 'se', 53.1855, -6.80807),
  st('KDARE', 'Kildare', -22, 6.5, 'se', 53.163, -6.90802),
  // Just past Kildare, Cherryville Junction: the Waterford line (Athy, Carlow,
  // Kilkenny) branches off south. Monasterevin and Portarlington are named on
  // the other side of the line, leaving room for it.
  jn('J_CHV', 'Cherryville Junction', -22.5, 7),
  jn('J_WFD', 'Waterford line (map edge)', -22.5, 7.9),
  st('MONVN', 'Monasterevin', -23, 7.5, 'nw', 53.1386, -7.0608),
  st('PTRTN', 'Portarlington', -24, 8.5, 'nw', 53.1461, -7.1817),
  // Past Portarlington the line splits as the real one does: the Cork line runs
  // straight on to Portlaoise, the Athlone line curves off west.
  jn('J_PTG', 'Portarlington Junction', -25, 9.5),
  jn('J_ATH', 'Athlone line (map edge)', -26, 9.5),
  st('PTLSE', 'Portlaoise', -26, 10.5, 'e', 53.0367, -7.3019),
  // Past Portlaoise, where the Cork line leaves the map (like the Athlone and
  // Waterford lines): trains to and from Cork, Limerick and Kerry run along it.
  jn('J_CRK', 'Cork line (map edge)', -26.6, 11.1),
];

const CITY_LOOP = ['CNLLY', 'TARA', 'PERSE'];
const NORTH_EAST = ['HWTHJ', 'KBRCK', 'RAHNY', 'HTOWN', 'KLSTR', 'CTARF', 'CNLLY'];
const COAST_SOUTH = [
  'GCDK', 'LDWNE', 'SMONT', 'SIDNY', 'BTSTN', 'BROCK', 'SEAPT', 'SHILL', 'DLERY',
  'SCOVE', 'GLGRY', 'DLKEY', 'KILNY', 'SKILL', 'WBROK', 'BRAY', 'GSTNS',
];
const MAYNOOTH_WEST = [
  'J_GLN', 'BBRDG', 'PELTN', 'ASHTN', 'PHNPK', 'CNOCK', 'CMINE', 'CLSLA', 'J_M3',
  'LXCON', 'LXLSA', 'MYNTH', 'KCOCK', 'J_KCK', 'J_KCK2', 'ENFLD', 'MLGAR', 'ETOWN', 'LFORD', 'DRMOD', 'CKOSH',
  'BOYLE', 'BMOTE', 'CLNEY', 'SLIGO',
];
const KILDARE_WEST = ['J_ISL', 'CHORC', 'CLDKN', 'KISHO', 'ADMTN', 'HZLCH', 'J_HZL', 'SALNS', 'NBRGE', 'KDARE', 'J_CHV', 'MONVN', 'PTRTN', 'J_PTG', 'PTLSE', 'J_CRK'];

/**
 * Line order matters: on shared track, lines are laid side by side in this
 * order (see web/src/geometry.ts), so keep it stable to avoid crossings.
 */
const lines: Line[] = [
  {
    id: 'dart',
    name: 'DART',
    colour: '#2f9e44',
    paths: [
      ['MHIDE', 'PMNCK', 'GRGRD', ...NORTH_EAST, 'TARA', 'PERSE', ...COAST_SOUTH],
      // Carried on round to Kilbarrack, the way Howth trains go, so the join is one curve, not a T.
      ['HOWTH', 'SUTTN', 'BYSDE', 'HWTHJ', 'KBRCK'],
    ],
  },
  {
    id: 'northern',
    name: 'Northern Commuter',
    colour: '#e8590c',
    paths: [['DDALK', 'DGHDA', 'LTOWN', 'GSTON', 'BBRGN', 'SKRES', 'RLUSK', 'DBATE', 'MHIDE', 'PMNCK', 'GRGRD', ...NORTH_EAST, 'TARA', 'PERSE', 'GCDK']],
  },
  {
    id: 'southeastern',
    name: 'South Eastern Commuter',
    colour: '#1971c2',
    paths: [[...CITY_LOOP, ...COAST_SOUTH]],
  },
  {
    id: 'western',
    name: 'Maynooth, M3 & Sligo',
    colour: '#862e9c',
    paths: [
      [...[...CITY_LOOP].reverse(), 'DCDRA', ...MAYNOOTH_WEST],
      ['CLSLA', 'J_M3', 'J_M3B', 'HAFLD', 'DBYNE', 'M3WAY'],
      // Docklands trains continue west (to M3 Parkway), so run the branch through the junction for a clean merge.
      ['DCKLS', 'J_DCK1', 'J_DCK2', 'J_GLN', 'BBRDG'],
    ],
  },
  {
    id: 'kildare',
    name: 'Kildare (South Western)',
    colour: '#c92a2a',
    paths: [
      ['HSTON', ...KILDARE_WEST],
      ['PTRTN', 'J_PTG', 'J_ATH'], // to Tullamore, Athlone & Galway
      ['KDARE', 'J_CHV', 'J_WFD'], // to Carlow, Kilkenny & Waterford
      ['GCDK', ...[...CITY_LOOP].reverse(), 'DCDRA', 'J_GLN', 'J_PPT', 'J_PPS', 'J_ISL', 'CHORC'], // on to Park West, so it curves into the line
    ],
  },
];

/**
 * Off-map places (as Irish Rail names them in messages and timetables) and
 * the map node where their trains enter/leave. Extend as new names turn up.
 */
const gateways: Network['gateways'] = [
  {
    node: 'DDALK', // Belfast line
    label: 'To Belfast',
    places: ['Newry', 'Portadown', 'Lurgan', 'Lisburn', 'Belfast', 'Belfast Grand Central', 'Belfast Lanyon Place'],
  },
  {
    node: 'J_CRK', // Cork, Limerick and Kerry, past Portlaoise
    label: 'To Cork & Limerick',
    places: [
      'Lisduff', 'Ballybrophy', 'Templemore', 'Thurles', 'Limerick Junction', 'Charleville',
      'Mallow', 'Cork', 'Kent', 'Killarney', 'Killarney Junction', 'Tralee', 'Limerick', 'Ennis', 'Nenagh', 'Roscrea',
    ],
  },
  {
    node: 'J_WFD', // Waterford line, from Cherryville Junction
    label: 'To Carlow & Waterford',
    places: ['Athy', 'Carlow', 'Muine Bheag', 'Bagenalstown', 'Kilkenny', 'Thomastown', 'Waterford'],
  },
  {
    node: 'J_ATH', // Galway and Mayo lines, splitting from the Cork line at Portarlington
    label: 'To Athlone & Galway',
    places: [
      'Tullamore', 'Clara', 'Athlone', 'Athlone Midland Yard', 'Ballinasloe', 'Woodlawn', 'Attymon', 'Athenry', 'Oranmore', 'Galway',
      'Roscommon', 'Castlerea', 'Ballyhaunis', 'Claremorris', 'Manulla Junction', 'Castlebar', 'Westport', 'Foxford', 'Ballina',
    ],
  },
  {
    node: 'GSTNS', // Rosslare line (live positions aren't reliable past Greystones)
    label: 'To Wicklow & Rosslare',
    places: ['Kilcoole', 'Wicklow', 'Rathdrum', 'Arklow', 'Gorey', 'Enniscorthy', 'Wexford', 'Rosslare Strand', 'Rosslare Europort'],
  },
];

export const network: Network = {
  nodes: Object.fromEntries(nodeList.map((n) => [n.id, n])),
  lines,
  gateways,
};
