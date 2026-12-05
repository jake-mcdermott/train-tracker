import './fonts/fonts.css'; // self-hosted (npm run fonts)
import './style.css';
import { ALERTS, isLate, network, shownIssues, stretchY, trainDelay, trainName } from '@tt/shared';
import type { StopTime, Train, TrainsResponse } from '@tt/shared';
import { clock, esc, shortName } from './format.ts';
import { delayChip } from './delay.ts';
import { lastEvent, trainKind, trainTitle } from './describe.ts';
import { buildGeometry, LINE_GAP, UNIT } from './geometry.ts';
import { createStationBoard, homeStation, type ScheduledInfo } from './board.ts';
import { createPanel } from './panel.ts';
import { createUpdates } from './updates.ts';
import { attachPanZoom } from './panzoom.ts';
import { FRAME, FRAME_PX } from './scenery.ts';
import { METRO_COLOUR, METRO_NAME, SHOW_METRO } from './metro.ts';
import { el, renderMap, setRouteFocus } from './render.ts';
import { routeFor } from './route.ts';
import { buildGraph, shortestPath } from '@tt/shared';
import { handleBack, readShare, setShareParam, toast } from './share.ts';
import { openIntro } from './intro.ts';
import { finishedMsAgo, forgetTrains, pickLine, stationOf, trainPoint, type TrainPoint } from './trainPosition.ts';
import { api, BASE } from './base.ts';
import { activeAlarms, alarmedStations, clearAlarm, onAlarmsChange, retireAlarms } from './alarm.ts';
import { checkAlarms } from './localAlarm.ts';
import { BELL_PATH, INDICATOR_ARROW, INDICATOR_SCALE, LEGEND_TRAINS, stationIcon, TRAIN_SHAPE, trainIcon } from './glyphs.ts';

/** How often to check for new positions. Cheap: an unchanged snapshot comes back as an empty 304. */
const POLL_MS = 5_000;
const FRAME_MS = 500;

// Home-screen app details. Linked from here (not index.html) so the address
// always matches the page's own, www or not, and the browser doesn't block it.
const manifest = document.createElement('link');
manifest.rel = 'manifest';
manifest.href = `${BASE}manifest.webmanifest`;
document.head.appendChild(manifest);

// Train markers (TRAIN_SHAPE) live in glyphs.ts, shared with the panels.

// With the MetroLink shown, Drumcondra's name moves east of its dot (the metro runs west of it).
if (SHOW_METRO && network.nodes['DCDRA']?.kind === 'station') network.nodes['DCDRA'].labelSide = 'e';
const geo = buildGeometry(network);
const mapEl = document.getElementById('map')!;
const statusEl = document.getElementById('status')!;
const { svg, trains: trainsLayer } = renderMap(mapEl, network, geo);
const pz = attachPanZoom(svg, geo.bounds, 120, FRAME_PX);

// ── Theme ───────────────────────────────────────────────────────
const themeBtn = document.getElementById('theme-toggle')!;
const root = document.documentElement;
function setTheme(theme: 'light' | 'dark', save: boolean) {
  root.dataset.theme = theme;
  themeBtn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  // Saved under jake.ie's key and names ('dark' / 'sakura'), so the choice carries across the site.
  if (save) try { localStorage.setItem('theme', theme === 'dark' ? 'dark' : 'sakura'); } catch { /* private mode: just this visit */ }
}
setTheme(root.dataset.theme === 'dark' ? 'dark' : 'light', false);
themeBtn.onclick = () => setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark', true);
// Follow the system setting until the visitor picks one themselves.
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', (e) => {
  let saved: string | null = null;
  try { saved = localStorage.getItem('theme'); } catch { /* ignore */ }
  if (!saved) setTheme(e.matches ? 'dark' : 'light', false);
});

document.getElementById('zoom-in')!.onclick = () => pz.zoomBy(1.4);
document.getElementById('zoom-out')!.onclick = () => pz.zoomBy(1 / 1.4);
document.getElementById('zoom-fit')!.onclick = () => pz.fit();
// The intro cards' pictures use the real line colours.
const lineColour = (id: string) => network.lines.find((l) => l.id === id)?.colour ?? 'var(--ink)';
const introColours = { dart: lineColour('dart'), commuter: lineColour('northern'), maynooth: lineColour('western'), kildare: lineColour('kildare') };
document.getElementById('zoom-help')!.onclick = () => openIntro(introColours, { force: true });

// ── Legend ──────────────────────────────────────────────────────
// The key and a short note sit inside the map, in the empty land south-west
// of the city (below Kildare, west of Glendalough), like a printed map's key.
// It's HTML in a foreignObject so the text wraps, and it pans/zooms with the map.
const KEY_AT = { x: FRAME.minX + 1.5, y: stretchY(9.9) };
const KEY_W = 15; // grid units
{
  const fo = el('foreignObject', { class: 'map-key-wrap', x: KEY_AT.x * UNIT, y: KEY_AT.y * UNIT, width: KEY_W * UNIT, height: (FRAME.maxY - 1.5 - KEY_AT.y) * UNIT });
  svg.insertBefore(fo, svg.querySelector('.lines'));
  const key = document.createElement('div');
  key.className = 'map-key';
  key.innerHTML = `
    <h2 class="key-title">About this map</h2>
    <p class="key-blurb">A live map of every train around Dublin and out to Sligo, from Irish Rail's <a href="https://api.irishrail.ie/realtime/" target="_blank" rel="noopener">public data</a>. Positions refresh every 15 seconds. Between stations they're estimated from the timetable, so treat them as a close guide.</p>
    <p class="key-blurb">Tap a train to follow it, or a station to see what's leaving next.</p>
    <h3>Lines</h3>
    <ul class="key-lines">${network.lines.map((l) => `<li><span class="swatch" style="background:${l.colour}"></span>${l.name}</li>`).join('')}${SHOW_METRO ? `<li><span class="swatch planned" style="--c:${METRO_COLOUR}"></span>${METRO_NAME}</li>` : ''}</ul>
    <h3>Trains</h3>
    <ul class="key-trains">${LEGEND_TRAINS.map((l) => `<li>${l.marker}${l.label}</li>`).join('')}</ul>
    <p class="key-by">A personal project by <a href="https://jake.ie">Jake McDermott</a></p>`;
  fo.appendChild(key);
  // Sit it at the bottom of the map, the same distance from the edge as on the left.
  const place = () => {
    const h = key.offsetHeight;
    if (!h) return;
    fo.setAttribute('height', String(h));
    fo.setAttribute('y', String((FRAME.maxY - 1.5) * UNIT - h));
  };
  requestAnimationFrame(place);
  void document.fonts?.ready.then(place);
}

// ── Trains ──────────────────────────────────────────────────────
let snapshot: TrainsResponse | null = null;
const markers = new Map<string, SVGGElement>();
const lineFor = new Map<string, string | null>();
const timetables = new Map<string, StopTime[]>();
const routes = new Map<string, string[] | null>();

/** Work out a train's on-map journey and which coloured line it rides. */
function placeTrain(t: Train) {
  const route = t.position ? routeFor(network, t, timetables.get(t.code))?.nodes ?? null : null;
  routes.set(t.code, route);
  lineFor.set(t.code, t.position ? pickLine(network, geo, t, route) : null);
}

/** Highlight the selected train's journey (or clear when code is null). */
function updateFocus(code: string | null) {
  const t = code ? snapshot?.trains.find((x) => x.code === code) : undefined;
  const route = t ? routeFor(network, t, timetables.get(t.code)) : null;
  if (!t || !route) { setRouteFocus(svg, null); return; }
  // Stations behind the train: everything before where it is now (and the station it just left).
  const passed = new Set<string>();
  const pos = t.position;
  const here = pos ? route.nodes.indexOf(pos.fromId) : -1;
  if (here >= 0) {
    const upTo = pos!.moving ? here : here - 1;
    for (let i = 0; i <= upTo; i++) passed.add(route.nodes[i]!);
  }
  const nodes = new Set(route.nodes);
  if (route.nodes.length < 2) {
    setRouteFocus(svg, { d: '', colour: '#000', nodes, calls: route.calls, passed });
    return;
  }
  const lineId = lineFor.get(t.code) ?? null;
  const colour = network.lines.find((l) => l.id === lineId)?.colour ?? '#16181d';
  setRouteFocus(svg, { d: geo.routePath(route.nodes, lineId), colour, nodes, calls: route.calls, passed });
}

/**
 * Trains opened from a station's departures that haven't started yet (not in
 * the live feed): a stand-in Train, "expected" at its first station, until the
 * real one appears in the snapshot and takes over.
 */
const scheduled = new Map<string, Train>();
function scheduledTrain(i: ScheduledInfo): Train {
  const service: Train['service'] = /^E/i.test(i.code) ? 'dart' : /^[PD]/i.test(i.code) ? 'commuter' : /^[AB]/i.test(i.code) ? 'intercity' : 'other';
  const activity = { kind: 'expected' as const, at: i.origin ?? '', departureTime: i.originTime ?? '' };
  return {
    code: i.code, date: i.date, status: 'N', direction: '', lat: null, lon: null, service,
    origin: i.origin, destination: i.destination, originTime: i.originTime, lateMins: null, reportedLateMins: null,
    activity, reportedActivity: activity, issues: [], position: null, timing: null, publicMessage: '',
  };
}

const panel = createPanel({
  root: document.getElementById('panel')!,
  net: network,
  // Running (in the snapshot), else opened from a station's timetable before it started.
  getTrain: (code) => snapshot?.trains.find((t) => t.code === code) ?? scheduled.get(code),
  lineFor: (code) => network.lines.find((l) => l.id === lineFor.get(code)),
  isPill: (id) => { const st = geo.stationById.get(id); return !!st && (st.interchange || st.width > 1); },
  onChange: (code) => {
    for (const c of scheduled.keys()) if (c !== code) scheduled.delete(c);
    if (code) { stationBoard.close(); updates.close(); } // one panel at a time
    updateFocus(code);
    frame();
    setShareParam('train', code);
  },
  onStops: (code, stops) => {
    timetables.set(code, stops);
    const t = snapshot?.trains.find((x) => x.code === code);
    if (t) placeTrain(t);
    if (panel.selected === code) {
      panel.refresh(); // line name in the header may have changed
      updateFocus(code);
    }
  },
});

// ── Loading states ──────────────────────────────────────────────
// First load: a loader over the map until the first positions arrive.
const loader = document.getElementById('loader')!;
const loaderText = loader.querySelector<HTMLElement>('.loader-text')!;
let failures = 0;
/** Keep the loader up at least this long after the page opens (0 = hide as soon as trains arrive). */
const MIN_LOADER_MS = 0;
function loaded() {
  if (loader.classList.contains('done') || loader.dataset.closing) return;
  loader.dataset.closing = '1';
  window.setTimeout(() => {
    loader.classList.add('done');
    window.setTimeout(() => { loader.hidden = true; }, 450);
    window.setTimeout(() => openIntro(introColours), 700); // first visit only
  }, Math.max(0, MIN_LOADER_MS - performance.now()));
}
let lastTag: string | null = null;
async function poll() {
  try {
    const res = await fetch(api('trains'), { cache: 'no-store', headers: lastTag ? { 'If-None-Match': lastTag } : {} });
    if (res.status === 304 && snapshot) { failures = 0; updateStatus(); return; } // nothing new since last time
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    apply((await res.json()) as TrainsResponse, res.headers.get('ETag'));
  } catch (err) {
    failures++;
    if (!loader.classList.contains('done') && failures > 1) loaderText.textContent = "Can't reach Irish Rail right now. Retrying…";
    statusEl.textContent = 'Reconnecting to Irish Rail…';
    statusEl.title = (err as Error).message;
    statusEl.classList.add('error');
    // Retry soon rather than waiting a full poll interval (e.g. server still starting).
    clearTimeout(retryTimer);
    retryTimer = window.setTimeout(() => void poll().then(frame), 2000);
  }
}
let retryTimer: number | undefined;

/** Take in a new snapshot of the trains: from a poll, or the one written into the page. */
function apply(next: TrainsResponse, tag: string | null) {
  lastTag = tag;
  snapshot = next;
  lineFor.clear();
  routes.clear();
  for (const t of snapshot.trains) placeTrain(t);
  updateStatus();
  panel.refresh();
  stationBoard.refresh(); // who's at the platform may have changed
  if (ALERTS) void checkAlarms(trainOfSnapshot); // tidy finished alerts; alert for ones this page watches itself (no push)
  for (const code of timetables.keys()) if (!lineFor.has(code)) timetables.delete(code);
  if (panel.selected) updateFocus(panel.selected);
  if (!snapshot.trains.length && snapshot.fetchedAt.startsWith('1970')) throw new Error('waiting for first update');
  failures = 0;
  loaded();
  openSharedTrain();
}

/** Older than this, the trains written into the page aren't drawn (a copy of the page
 * from the service worker's cache carries whatever trains were running back then). */
const EMBEDDED_MAX_AGE_MS = 60_000;

/** The trains the server wrote into the page, if they're recent: true if drawn. */
function applyEmbedded(): boolean {
  const el = document.getElementById('tt-snapshot');
  if (!el?.textContent) return false; // e.g. the Vite dev server, which serves the bare page
  try {
    const { tag, snapshot: s } = JSON.parse(el.textContent) as { tag: string; snapshot: TrainsResponse };
    el.remove();
    if (!s?.trains?.length || !(Date.now() - Date.parse(s.fetchedAt) < EMBEDDED_MAX_AGE_MS)) return false;
    apply(s, tag);
    return true;
  } catch {
    return false;
  }
}

/** A train that has reached its destination stays on the map this long (so you
 * see it pull in), then goes, as it would once Irish Rail marks it terminated. */
const FINISHED_SHOWN_MS = 2 * 60_000;

function visible(t: Train) {
  if (!t.position || t.status === 'T') return false;
  const done = finishedMsAgo(network, t, Date.now());
  return done == null || done < FINISHED_SHOWN_MS;
}

/** Back in touch with Irish Rail: hide the connection notice. (The header shows no
 * status, so it matches jake.ie's other pages.) */
function updateStatus() {
  statusEl.classList.remove('error');
  statusEl.textContent = '';
}

const trainOfSnapshot = (code: string, date: string) => snapshot?.trains.find((t) => t.code === code && t.date === date);

/** Next departure time, for ordering trains waiting in the same station. */
const departs = (t: Train) => {
  const iso = t.timing?.expectedDeparture ?? t.timing?.scheduledDeparture;
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
};

const pointOf = new Map<string, TrainPoint>();
const angleOf = new Map<string, number>();

/**
 * "Going to…": the trains that go from the station to the chosen destination.
 * While it's set (and no single train is selected), only these are shown on the map.
 */
let journeyTrains: Set<string> | null = null;

/** Shown on the map while a "Going to…" journey is chosen (every train when none is). */
const onJourney = (code: string) => !journeyTrains || journeyTrains.has(code);

function frame() {
  if (!snapshot) return;
  const now = Date.now();
  const live = new Set<string>();

  const all: { t: Train; p: TrainPoint }[] = [];
  for (const t of snapshot.trains) {
    if (!visible(t)) continue;
    const p = trainPoint(network, geo, t, lineFor.get(t.code) ?? null, now, routes.get(t.code) ?? null);
    if (p) all.push({ t, p });
  }

  // The train whose panel is open, if it's on the map. (One opened from a station's
  // timetable before it has started isn't: then the map shows everything as usual.)
  const focus = panel.selected && all.some((i) => i.t.code === panel.selected) ? panel.selected : null;

  // One rule for stations: however many trains are in a station, one train
  // marker sits at its centre (its arrow hidden; the station's mini trains and
  // count show them), and clicking offers a choice (the selected train, if it's
  // there, is the one kept).
  groupOf.clear();
  const byStation = new Map<string, { t: Train; p: TrainPoint }[]>();
  for (const item of all) {
    const at = stationOf(network, item.t, now);
    if (at) byStation.set(at, [...(byStation.get(at) ?? []), item]);
  }
  const hidden = new Set<string>();
  for (const inStation of byStation.values()) {
    // Trains that have finished their journey here aren't offered in the
    // station's list; if anything else is in the station, they aren't drawn.
    // (The train you're following stays, whatever it's doing.)
    const items = inStation.filter((i) => i.t.code === focus || finishedMsAgo(network, i.t, now) == null);
    const keep = items.length ? items : inStation.slice(0, 1);
    for (const i of inStation) if (!keep.includes(i)) hidden.add(i.t.code);
    if (items.length < 2) continue;
    items.sort((a, b) => departs(a.t) - departs(b.t) || a.t.code.localeCompare(b.t.code));
    const codes = items.map((i) => i.t.code);
    const shown = items.find((i) => i.t.code === focus) ?? items.find((i) => onJourney(i.t.code)) ?? items[0]!;
    for (const i of items) {
      groupOf.set(i.t.code, codes);
      if (i !== shown) hidden.add(i.t.code);
    }
  }
  const placed = all.filter((i) => !hidden.has(i.t.code));
  const between = placed.filter((i) => !stationOf(network, i.t, now));
  keepLeft(between);
  spreadOverlaps(between);

  for (const { t, p } of placed) {
    live.add(t.code);
    pointOf.set(t.code, p);
    let g = markers.get(t.code);
    if (!g) {
      g = el('g', { class: 'train', tabindex: 0, role: 'button' }, trainsLayer);
      // Invisible larger hit area so markers are easy to tap.
      // <title>: the hover label (its name and, running late, how late).
      g.innerHTML = TRAIN_SHAPE + '<circle class="hit" r="12"/><title></title>';
      const code = t.code;
      g.addEventListener('click', (e) => pick(code, e));
      // Start fetching its stops as soon as a finger touches it (a tap takes ~100 ms to
      // become a click), or a mouse is over it, so the panel opens with them.
      g.addEventListener('pointerdown', () => panel.prefetch(code));
      g.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') panel.prefetch(code); });
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter') pick(code, null); });
      markers.set(t.code, g);
    }
    // Keep the angle continuous so the CSS transition never spins the long way round.
    let deg = (Math.atan2(p.dir.y, p.dir.x) * 180) / Math.PI;
    const prev = angleOf.get(t.code);
    if (prev != null) deg = prev + ((((deg - prev) % 360) + 540) % 360) - 180;
    angleOf.set(t.code, deg);
    // CSS transform (not the attribute) so the .train transition can tween between frames.
    g.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) rotate(${deg.toFixed(1)}deg)`;
    g.classList.toggle('waiting', stationOf(network, t, now) != null);
    g.classList.toggle('selected', focus === t.code);
    g.classList.toggle('dim', focus != null ? focus !== t.code : !onJourney(t.code));
    const shown = shownIssues(t.issues);
    g.classList.toggle('suspect', shown.some((i) => i.kind !== 'stale'));
    g.classList.toggle('stale', shown.some((i) => i.kind === 'stale'));
    // Running late (by the one delay rule, shared/src/delay.ts): said in its hover label.
    const late = trainDelay(t);
    const lateText = isLate(late) ? `, ${late} min late` : '';
    const group = groupOf.get(t.code);
    const label = group ? `${group.length} trains in this station` : `${trainTitle(t)}${lateText}. ${lastEvent(network, t, now)}`;
    g.setAttribute('aria-label', label);
    const title = g.querySelector('title');
    if (title && title.textContent !== label) title.textContent = label;
  }
  forgetTrains(live);
  for (const [code, g] of markers) if (!live.has(code)) { g.remove(); markers.delete(code); angleOf.delete(code); pointOf.delete(code); }

  // Light up stations that have a train in them.
  // While one train is selected, only its own station (if it's in one) stays lit;
  // every other train disappears (see .train.dim).
  const selTrain = focus ? snapshot.trains.find((t) => t.code === focus) : undefined;
  const selStation = selTrain ? stationOf(network, selTrain, now) : null;
  // Stations you've set an alarm for (on a train that's still running) carry a bell.
  const alarmed = ALERTS ? alarmedStations((c, dt) => !!snapshot?.trains.some((t) => t.code === c && t.date === dt)) : new Set<string>();
  for (const [id, stEl] of stationEls) {
    // A mini train for each train here (next to leave first), facing its way.
    let here = (byStation.get(id) ?? []).filter((i) => !hidden.has(i.t.code) || groupOf.has(i.t.code));
    if (focus) here = here.filter((i) => i.t.code === focus);
    else here = here.filter((i) => onJourney(i.t.code));
    const lit = focus ? id === selStation : journeyTrains ? here.length > 0 : byStation.has(id);
    stEl.classList.toggle('occupied', lit);
    here.sort((a, b) => departs(a.t) - departs(b.t) || a.t.code.localeCompare(b.t.code));
    showIndicator(stEl, id, lit ? here.map((i) => i.p.dir) : []);
    showAlarmBell(stEl, id, alarmed.has(id));
  }
  renderFollowBanner(now);
  // Keep the selected train on top.
  const sel = panel.selected && markers.get(panel.selected);
  if (sel && sel !== trainsLayer.lastElementChild) trainsLayer.appendChild(sel);
}

/**
 * Inside a station marker with trains in it: a mini train for each, side by
 * side across the track, each facing the way it will go. The long markers at
 * interchanges hold three or more; a small station's marker grows a little to
 * fit two or three. (More than fit: as many as fit; tapping lists them all.)
 */
const LABEL_DIR: Record<string, { x: number; y: number }> = {
  n: { x: 0, y: -1 }, s: { x: 0, y: 1 }, e: { x: 1, y: 0 }, w: { x: -1, y: 0 },
  ne: { x: Math.SQRT1_2, y: -Math.SQRT1_2 }, nw: { x: -Math.SQRT1_2, y: -Math.SQRT1_2 },
  se: { x: Math.SQRT1_2, y: Math.SQRT1_2 }, sw: { x: -Math.SQRT1_2, y: Math.SQRT1_2 },
};
const MINI_W = 10 * INDICATOR_SCALE; // a mini train's width across the track
const MINI_GAP = 1.3;
/** An occupied station's marker is drawn a little larger than an empty one. */
const PILL_H = 15; // was 12
const CIRCLE_R = [8.5, 8.5, 10, 11.8]; // by how many mini trains it holds
// ── "Following" banner: the train you've set an alarm on, while its panel isn't open ──
const followBanner = document.getElementById('follow-banner')!;
const followOpen = followBanner.querySelector<HTMLButtonElement>('.fb-open')!;
let followCode: string | null = null;
let followDate: string | null = null;
followOpen.addEventListener('click', () => { if (followCode) { panel.open(followCode); flyToTrain(followCode); } });
followBanner.querySelector('.fb-x')!.addEventListener('click', () => {
  if (!followCode || !followDate) return;
  const name = activeAlarms(() => true).find((x) => x.code === followCode)?.stationName;
  void clearAlarm(followCode, followDate);
  toast(name ? `Alert removed: ${name}` : 'Alert removed');
});
function renderFollowBanner(now: number) {
  const running = (c: string, dt: string) => !!snapshot?.trains.some((t) => t.code === c && t.date === dt && visible(t));
  const all = ALERTS ? activeAlarms(running) : [];
  const a = all.find((x) => x.code !== panel.selected);
  // (Not for the train whose panel is open: the panel says it already.)
  if (!a) {
    followBanner.hidden = true; followCode = null; return;
  }
  const t = snapshot!.trains.find((x) => x.code === a.code && x.date === a.date)!;
  // "in 4 min" when the alarm's station is its next stop; otherwise just which train.
  const next = t.position?.moving && t.position.toId === a.station ? t.timing?.nextExpectedArrival ?? t.timing?.nextScheduledArrival : null;
  const mins = next ? Math.max(0, Math.round((Date.parse(next) - now) / 60_000)) : null;
  const at = stationOf(network, t, now) === a.station;
  const named = trainName(t);
  const when = at ? 'there now' : mins != null ? (mins === 0 ? 'due now' : `in ${mins} min`) : named.replace(/^The /, '');
  const more = all.length > 1 ? `<span class="fb-more">+${all.length - 1}</span>` : '';
  // Like a station sign: the train's line colour down the side, the map's train, the station, when.
  const colour = network.lines.find((l) => l.id === lineFor.get(t.code))?.colour ?? 'var(--sign-muted)';
  followBanner.style.setProperty('--c', colour);
  const html = `${trainIcon(0)}<span class="fb-text"><b>${esc(a.stationName)}</b><span class="fb-when">${esc(when)}</span></span>${more}`;
  if (followOpen.innerHTML !== html) followOpen.innerHTML = html;
  followOpen.setAttribute('aria-label', `Alert for ${a.stationName}: ${when}. Show the train.`);
  followBanner.hidden = false;
  followCode = a.code;
  followDate = a.date;
}

/**
 * A bell at a corner of the station's marker: away from its name, and from the
 * train count if there is one (that takes the top right; the bell prefers top left).
 */
function showAlarmBell(stEl: SVGGElement, id: string, on: boolean) {
  let b = stEl.querySelector<SVGGElement>('.alarm-bell');
  if (!on) { b?.setAttribute('hidden', ''); return; }
  if (!b) {
    b = el('g', { class: 'alarm-bell', 'aria-hidden': 'true' }, stEl);
    // Styled inline: the station's own marker rules (size, fill, lit when occupied) would otherwise win.
    el('circle', { r: 6.4, style: 'r: 6.4px; fill: var(--bell); stroke: var(--bg); stroke-width: 1.5; transition: none' }, b);
    el('path', { d: BELL_PATH, transform: 'translate(-4.8 -4.9) scale(0.4)' }, b);
  }
  b.removeAttribute('hidden');
  const st = geo.stationById.get(id);
  const circle = stEl.querySelector<SVGCircleElement>(':scope > circle:not(.hit)');
  const rect = stEl.querySelector<SVGRectElement>(':scope > rect');
  let corners: { x: number; y: number }[];
  if (circle) {
    const r = parseFloat(circle.style.getPropertyValue('r') || circle.getAttribute('r') || '6');
    corners = [[1, -1], [-1, -1], [1, 1], [-1, 1]].map(([x, y]) => ({ x: x! * r * 0.72, y: y! * r * 0.72 }));
  } else {
    const axis = st?.axis ?? { x: 1, y: 0 };
    const perp = { x: -axis.y, y: axis.x };
    const along = Number(rect?.getAttribute('width') ?? 12) / 2 - 2.5, across = Number(rect?.getAttribute('height') ?? 12) / 2 - 1;
    corners = [1, -1].flatMap((end) => [1, -1].map((side) => ({ x: axis.x * end * along + perp.x * side * across, y: axis.y * end * along + perp.y * side * across })));
  }
  const side = LABEL_DIR[st?.station.labelSide ?? 'n'] ?? { x: 0, y: -1 };
  const clear = (c: { x: number; y: number }) => { const l = Math.hypot(c.x, c.y) || 1; return (c.x * side.x + c.y * side.y) / l < 0.3; };
  const free = corners.filter(clear);
  const counted = stEl.querySelector('.ind-badge:not([hidden])') && stEl.querySelector('.ind:not([hidden])');
  const countCorner = counted ? [...free].sort((a, c) => (c.x - c.y) - (a.x - a.y))[0] : undefined;
  const pick = [...free.filter((c) => c !== countCorner)].sort((a, c) => (a.x + a.y) - (c.x + c.y))[0] ?? free[0] ?? corners[1]!;
  const out = Math.hypot(pick.x, pick.y) || 1;
  b.setAttribute('transform', `translate(${(pick.x + (pick.x / out) * 3.5).toFixed(1)} ${(pick.y + (pick.y / out) * 3.5).toFixed(1)})`);
}

function showIndicator(stEl: SVGGElement, id: string, dirs: { x: number; y: number }[]) {
  let g = stEl.querySelector<SVGGElement>('.ind');
  // The marker itself (not the count badge's circle inside .ind).
  const circle = stEl.querySelector<SVGCircleElement>(':scope > circle:not(.hit)');
  const rect = stEl.querySelector<SVGRectElement>(':scope > rect');
  const st = geo.stationById.get(id);
  const long = ((st?.width ?? 1) - 1) * LINE_GAP + 12; // the pill's length, as drawn empty
  if (!dirs.length) {
    g?.setAttribute('hidden', '');
    circle?.style.removeProperty('r');
    if (rect?.dataset.grown) {
      rect.setAttribute('x', String(-long / 2)); rect.setAttribute('y', '-6');
      rect.setAttribute('width', String(long)); rect.setAttribute('height', '12'); rect.setAttribute('rx', '6');
      delete rect.dataset.grown;
    }
    return;
  }
  if (!g) g = el('g', { class: 'ind' }, stEl);
  g.removeAttribute('hidden');
  const axis = st?.axis ?? { x: 1, y: 0 };
  // Grow the marker, and work out how many mini trains fit side by side in it.
  let fit: number;
  let corners: { x: number; y: number }[]; // where the count could go
  if (circle) {
    fit = Math.min(3, dirs.length);
    const r = CIRCLE_R[fit]!;
    circle.style.setProperty('r', String(r));
    corners = [[1, -1], [-1, -1], [1, 1], [-1, 1]].map(([x, y]) => ({ x: x! * r * 0.72, y: y! * r * 0.72 }));
  } else {
    const w = long + 3;
    if (rect && !rect.dataset.grown) {
      rect.setAttribute('x', String(-w / 2)); rect.setAttribute('y', String(-PILL_H / 2));
      rect.setAttribute('width', String(w)); rect.setAttribute('height', String(PILL_H)); rect.setAttribute('rx', String(PILL_H / 2));
      rect.dataset.grown = '1';
    }
    fit = Math.max(1, Math.min(dirs.length, Math.floor((w - 6 + MINI_GAP) / (MINI_W + MINI_GAP))));
    // The pill's four outer corners (each end, either side).
    const perp = { x: -axis.y, y: axis.x };
    const along = w / 2 - 2.5, across = PILL_H / 2 - 1;
    corners = [1, -1].flatMap((end) => [1, -1].map((side) => ({
      x: axis.x * end * along + perp.x * side * across,
      y: axis.y * end * along + perp.y * side * across,
    })));
  }
  // The count goes top right, unless the station's name is there: then the next free corner.
  const side = LABEL_DIR[st?.station.labelSide ?? 'n'] ?? { x: 0, y: -1 };
  const clear = (c: { x: number; y: number }) => { const l = Math.hypot(c.x, c.y) || 1; return (c.x * side.x + c.y * side.y) / l < 0.3; };
  corners.sort((a, b) => (b.x - b.y) - (a.x - a.y));
  const corner = corners.find(clear) ?? corners[0]!;
  const shown = dirs.slice(0, fit);
  const paths = [...g.querySelectorAll<SVGPathElement>('.ind-arrow')];
  while (paths.length < shown.length) paths.push(el('path', { class: 'ind-arrow', d: INDICATOR_ARROW }, g));
  paths.forEach((p, i) => {
    const dir = shown[i];
    if (!dir) { p.style.display = 'none'; return; }
    p.style.display = '';
    const off = (i - (shown.length - 1) / 2) * (MINI_W + MINI_GAP);
    const deg = (Math.atan2(dir.y, dir.x) * 180) / Math.PI;
    p.setAttribute('transform', `translate(${(axis.x * off).toFixed(2)} ${(axis.y * off).toFixed(2)}) rotate(${deg.toFixed(0)}) scale(${INDICATOR_SCALE})`);
  });
  // Two or more: how many, at the marker's top right.
  let badge = g.querySelector<SVGGElement>('.ind-badge');
  if (dirs.length < 2) { badge?.setAttribute('hidden', ''); return; }
  if (!badge) {
    badge = el('g', { class: 'ind-badge' }, g);
    el('circle', { r: 5 }, badge);
    el('text', { y: 2.8, 'text-anchor': 'middle' }, badge);
  }
  badge.removeAttribute('hidden');
  // Nudged a little further out from the marker's centre.
  const out = Math.hypot(corner.x, corner.y) || 1;
  badge.setAttribute('transform', `translate(${(corner.x + (corner.x / out) * 2.5).toFixed(1)} ${(corner.y + (corner.y / out) * 2.5).toFixed(1)})`);
  badge.querySelector('text')!.textContent = dirs.length > 9 ? '9+' : String(dirs.length);
}

// ── Shared platforms: the chooser ──────────────────────────────
const groupOf = new Map<string, string[]>();
const chooser = document.createElement('div');
chooser.className = 'chooser';
chooser.setAttribute('role', 'dialog');
chooser.hidden = true;
document.body.appendChild(chooser);

/** Open a train — or, if it shares a platform with others, ask which one. */
function pick(code: string, e: MouseEvent | null) {
  const group = groupOf.get(code);
  if (!group || group.length < 2) { chooser.hidden = true; panel.open(code); return; }
  const now = Date.now();
  const first = snapshot!.trains.find((x) => x.code === group[0])!;
  const at = stationOf(network, first, now);
  const stName = at ? shortName(network.nodes[at]?.kind === 'station' ? (network.nodes[at] as { apiName: string }).apiName : at) : '';
  // Same language as the station board: the lit station marker and name, then
  // one row per train (departure time, line bar, destination, when it leaves).
  const stInfo = at ? geo.stationById.get(at) : undefined;
  const pillAt = !!stInfo && (stInfo.interchange || stInfo.width > 1);
  chooser.setAttribute('aria-label', `${group.length} trains${stName ? ` at ${stName}` : ''}`);
  chooser.innerHTML = `<div class="c-head">${stationIcon({ pill: pillAt, lit: true })}<span><b>${esc(stName || 'This station')}</b><span>${group.length} trains here. Pick one to follow.</span></span></div>`
    + '<div class="c-rows">' + group.map((c) => {
      const t = snapshot!.trains.find((x) => x.code === c)!;
      const colour = network.lines.find((l) => l.id === lineFor.get(c))?.colour ?? 'var(--ink)';
      const dep = t.timing?.expectedDeparture ?? t.timing?.scheduledDeparture;
      const mins = dep ? Math.round((Date.parse(dep) - now) / 60_000) : null;
      // As on the station board: its departure time, and "Due" once that's passed.
      const leaving = t.activity.kind !== 'terminated' && mins != null;
      const due = leaving ? (mins! <= 0 ? 'Due' : `${mins} min`) : '';
      // Before its timing loads, a waiting train still has Irish Rail's departure time.
      const time = leaving && dep ? clock(dep) : t.activity.kind === 'expected' ? t.activity.departureTime : '';
      const sub = time ? trainKind(t) : `${trainKind(t)}. ${lastEvent(network, t, now)}`;
      return `<button data-code="${esc(c)}" style="--c:${colour}">
        <span class="c-time">${esc(time)}</span>
        <span class="c-bar" aria-hidden="true"></span>
        <span class="c-text"><b>${esc(shortName(t.destination ?? '?'))}</b><span>${esc(sub)} ${delayChip(trainDelay(t))}</span></span>
        <span class="c-due">${esc(due)}</span>
      </button>`;
    }).join('') + '</div>';
  chooser.querySelectorAll<HTMLButtonElement>('button').forEach((btn) => {
    btn.onclick = () => { chooser.hidden = true; panel.open(btn.dataset.code!); };
  });
  const r = (e?.currentTarget as Element | null)?.getBoundingClientRect() ?? mapEl.getBoundingClientRect();
  chooser.hidden = false;
  const w = chooser.offsetWidth, h = chooser.offsetHeight;
  chooser.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2))}px`;
  chooser.style.top = `${Math.min(window.innerHeight - h - 8, r.bottom + 6)}px`;
  if (!e) chooser.querySelector('button')?.focus(); // opened from the keyboard
  e?.stopPropagation();
}
document.addEventListener('click', (e) => { if (!chooser.contains(e.target as Node)) chooser.hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') chooser.hidden = true; });
svg.addEventListener('pointerdown', () => { chooser.hidden = true; });

// A plain click on the map (not on a train, and not a drag/pinch) deselects the current train.
let tapStart: { x: number; y: number; id: number } | null = null;
let pointersDown = 0;
svg.addEventListener('pointerdown', (e) => {
  pointersDown++;
  tapStart = pointersDown === 1 && !(e.target as Element).closest('.train, .badge, .station, .label') ? { x: e.clientX, y: e.clientY, id: e.pointerId } : null;
});
const endTap = (e: PointerEvent) => {
  pointersDown = Math.max(0, pointersDown - 1);
  if (!tapStart || tapStart.id !== e.pointerId) return;
  const moved = Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y);
  tapStart = null;
  if (e.type === 'pointerup' && moved < 6) {
    // A tap that just missed a train or station (easy with a finger, as they're
    // only a few pixels across when zoomed out) opens the nearest one.
    const near = nearestTarget(e.clientX, e.clientY);
    // This tap's own click follows in a moment; it mustn't count as a second tap and close it again.
    if (near) openedByThisTap = true;
    if (near?.kind === 'train') { pick(near.code, null); return; }
    if (near?.kind === 'station') { chooseStation(near.id); return; }
    if (stationBoard.picking) return; // missed: keep waiting for a station
    if (panel.selected) panel.close();
    if (stationBoard.selected) stationBoard.close();
    updates.close(); // the service updates list goes too
  }
};

/**
 * With a train or station open, tapping another one switches straight to it
 * (phone and desktop alike); only a tap on empty map closes the panel.
 */
let openedByThisTap = false;
svg.addEventListener('pointerdown', () => { openedByThisTap = false; });
svg.addEventListener('click', (e) => {
  // This tap already opened the nearest train or station (endTap); don't let its click act again.
  if (openedByThisTap) { openedByThisTap = false; e.stopPropagation(); }
}, true);

/** How far from a train or station (screen px) a tap still counts: about a fingertip. */
const FINGER_PX = 24;
/** The visible train or station nearest a screen point, if one is within a fingertip. */
function nearestTarget(cx: number, cy: number): { kind: 'train'; code: string } | { kind: 'station'; id: string } | null {
  const m = svg.getScreenCTM();
  if (!m) return null;
  const screen = (x: number, y: number) => new DOMPoint(x, y).matrixTransform(m);
  const reach = FINGER_PX * (window.matchMedia('(pointer: coarse)').matches ? 1 : 0.5);
  let best: { kind: 'train'; code: string } | { kind: 'station'; id: string } | null = null;
  let bestD = reach;
  // Trains first, and they win a tie: they're the smaller, moving target.
  for (const [code, p] of pointOf) {
    const g = markers.get(code);
    if (!g || g.classList.contains('dim')) continue;
    const q = screen(p.x, p.y);
    const d = Math.hypot(q.x - cx, q.y - cy);
    if (d < bestD) { bestD = d; best = { kind: 'train', code }; }
  }
  const focused = svg.classList.contains('focus');
  for (const st of geo.stations) {
    if (focused && !stationEls.get(st.station.id)?.classList.contains('on-route')) continue;
    const q = screen(st.centre.x, st.centre.y);
    const d = Math.hypot(q.x - cx, q.y - cy) + 4; // small bias towards trains
    if (d < bestD) { bestD = d; best = { kind: 'station', id: st.station.id }; }
  }
  return best;
}
svg.addEventListener('pointerup', endTap);
svg.addEventListener('pointercancel', endTap);

const stationEls = new Map([...svg.querySelectorAll<SVGGElement>('.stations .station')].map((e) => [e.dataset.code!, e]));
const labelEls = new Map([...svg.querySelectorAll<SVGTextElement>('.labels .label')].map((e) => [e.dataset.code!, e]));

// ── Station boards ──────────────────────────────────────────────
const stationBoard = createStationBoard({
  root: document.getElementById('station-board')!,
  net: network,
  linesAt: (id) => geo.stationById.get(id)?.lineIds ?? [],
  lineOfTrain: (code) => lineFor.get(code),
  notices: (id) => updates.forStation(id),
  hasTrain: (code) => !!snapshot?.trains.some((t) => t.code === code && visible(t)),
  lateOf: (code) => { const t = snapshot?.trains.find((x) => x.code === code && visible(x)); return t ? trainDelay(t) : null; },
  // The same trains the station's marker shows, next to leave first.
  trainsHere: (id) => {
    const now = Date.now();
    return (snapshot?.trains ?? [])
      .filter((t) => visible(t) && stationOf(network, t, now) === id)
      .sort((a, b) => departs(a) - departs(b) || a.code.localeCompare(b.code))
      .map((t) => ({ code: t.code, origin: t.origin, destination: t.destination, finished: finishedMsAgo(network, t, now) != null }));
  },
  // Following a train from a station's departures: open it and glide the map over to it.
  openTrain: (code) => { panel.open(code); flyToTrain(code); },
  // Not running yet: the train panel, from its timetable (it joins the map when it starts).
  openSchedule: (info) => { scheduled.set(info.code, scheduledTrain(info)); panel.open(info.code); },
  onJourney: (from, to) => showJourney(from, to),
  onJourneyRoute: (legs) => showLegs(legs),
  onJourneyTrains: (codes) => { journeyTrains = codes ? new Set(codes) : null; frame(); },
  onChange: (id) => {
    if (id) { panel.close(); updates.close(); }
    for (const [sid, el2] of stationEls) el2.classList.toggle('selected-station', sid === id);
    for (const [sid, l] of labelEls) l.classList.toggle('selected-station', sid === id);
    setShareParam('station', id);
  },
});
// ── Irish Rail's service updates: the megaphone button, its list, and notices on boards ──
const updates = createUpdates({
  root: document.getElementById('updates')!,
  button: document.getElementById('updates-btn')!,
  net: network,
  lineColour: (id) => network.lines.find((l) => l.id === id)?.colour ?? 'var(--ink)',
  onOpen: () => { chooser.hidden = true; if (panel.selected) panel.close(); if (stationBoard.selected) stationBoard.close(); },
  openStation: (id) => {
    stationBoard.open(id);
    const st = geo.stationById.get(id);
    if (st) requestAnimationFrame(() => pz.centerOn(st.centre.x, st.centre.y, { width: sharedWidth(), animate: true, ...panelInsets() }));
  },
  onChange: () => {},
});

// Phone back button / gesture: close the open train, station or updates rather than leave the site.
handleBack(
  () => { chooser.hidden = true; if (panel.selected) panel.close(); if (stationBoard.selected) stationBoard.close(); updates.close(); },
  () => !!panel.selected || !!stationBoard.selected || updates.isOpen,
);
// A service worker is what lets Chrome, Brave, Edge and Samsung offer "Install app".
if ('serviceWorker' in navigator) {
  // Scope "/trains", not "/trains/": jake.ie serves the page at /trains (no slash),
  // and a worker scoped to /trains/ never controls it, so installing and alarms
  // don't work. The server allows the wider scope (Service-Worker-Allowed); the
  // Vite dev server doesn't, so fall back to /trains/ there.
  const wide = BASE.replace(/\/$/, '');
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${BASE}sw.js`, { scope: wide })
      .catch(() => navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE }))
      .catch(() => {});
  });
}
const openStationFrom = (e: Event) => {
  const code = (e.target as Element).closest<SVGElement>('.station, .label')?.dataset.code;
  if (code) chooseStation(code);
};
function chooseStation(code: string) {
  chooser.hidden = true;
  // Choosing where you're going from a station's board: the tap picks the destination.
  if (stationBoard.picking) { if (code !== stationBoard.selected) stationBoard.setDestination(code); }
  else stationBoard.open(code);
}

/** "Going to…": highlight the track between the two stations (or clear it). */
const railGraph = buildGraph(network);
let journeyEnds: [string, string] | null = null;
function showJourney(from: string, to: string | null) {
  journeyEnds = to ? [from, to] : null;
  if (!to) { if (!panel.selected) setRouteFocus(svg, null); return; }
  const nodes = shortestPath(railGraph, from, to);
  if (!nodes || nodes.length < 2) return;
  const fromLines = geo.stationById.get(from)?.lineIds ?? [];
  const toLines = geo.stationById.get(to)?.lineIds ?? [];
  const lineId = fromLines.find((l) => toLines.includes(l)) ?? fromLines[0] ?? null;
  const colour = network.lines.find((l) => l.id === lineId)?.colour ?? '#16181d';
  setRouteFocus(svg, { d: geo.routePath(nodes, lineId), colour, nodes: new Set(nodes), calls: null, passed: new Set() });
}
/**
 * A journey with a change: each leg in its own train's line colour (back to the
 * plain route between the two stations with null).
 */
function showLegs(legs: { from: string; to: string; line: string | null }[] | null) {
  if (!legs?.length) { if (journeyEnds) showJourney(...journeyEnds); return; }
  const parts = legs.flatMap((l) => {
    const nodes = shortestPath(railGraph, l.from, l.to);
    if (!nodes || nodes.length < 2) return [];
    const lineId = l.line ?? geo.stationById.get(l.from)?.lineIds[0] ?? null;
    return [{ nodes, d: geo.routePath(nodes, lineId), colour: network.lines.find((x) => x.id === lineId)?.colour ?? '#16181d' }];
  });
  if (!parts.length) return;
  const [first, ...rest] = parts;
  setRouteFocus(svg, {
    d: first!.d, colour: first!.colour, more: rest.map(({ d, colour }) => ({ d, colour })),
    nodes: new Set(parts.flatMap((p) => p.nodes)), calls: null, passed: new Set(),
  });
}
// Pointing at a station's marker or its name lights up both.
let hoverId: string | null = null;
function setHover(id: string | null) {
  if (id === hoverId) return;
  for (const k of [hoverId, id]) {
    if (!k) continue;
    stationEls.get(k)?.classList.toggle('hover', k === id);
    labelEls.get(k)?.classList.toggle('hover', k === id);
  }
  hoverId = id;
}
for (const layer of [svg.querySelector('.stations')!, svg.querySelector('.labels')!]) {
  layer.addEventListener('pointerover', (e) => {
    if ((e as PointerEvent).pointerType !== 'mouse') return;
    setHover((e.target as Element).closest<SVGElement>('[data-code]')?.dataset.code ?? null);
  });
  layer.addEventListener('pointerout', () => setHover(null));
}
svg.querySelector('.stations')!.addEventListener('click', openStationFrom);
svg.querySelector('.labels')!.addEventListener('click', openStationFrom);
// As with trains: start fetching a station's board as a finger touches it or a mouse is over it.
const prefetchStationFrom = (e: PointerEvent) => {
  if (e.type === 'pointerover' && e.pointerType !== 'mouse') return;
  const code = (e.target as Element).closest<SVGElement>('.station, .label')?.dataset.code;
  if (code) stationBoard.prefetch(code);
};
for (const layer of ['.stations', '.labels']) {
  const g = svg.querySelector(layer)!;
  g.addEventListener('pointerdown', prefetchStationFrom as EventListener);
  g.addEventListener('pointerover', prefetchStationFrom as EventListener);
}


/**
 * Trains passing close by each other between stations are eased apart, side
 * by side, instead of overlapping:
 *  - on the same line, coming opposite ways: each moves over to its own left,
 *    as on Irish double track;
 *  - on neighbouring lines (only 7px apart, narrower than a train): they're
 *    pushed apart just enough to sit clear of each other.
 * The rest of the time every train stays centred on its own line. The shift
 * eases in as they close (and the marker's own transition smooths it).
 * Trains one behind the other on the same line are spaced along it instead
 * (spreadOverlaps). KEEP_LEFT_PX = 0 turns this off.
 */
const KEEP_LEFT_PX = 6.5;
/** Centre-to-centre gap two side-by-side trains need to sit clear of each other (a train is ~12px across). */
const SIDE_BY_SIDE_PX = 13;
const PASSING_NEAR_PX = 40; // starts moving over at this distance along the track…
const PASSING_CLOSE_PX = 16; // …fully over by this one
function keepLeft(moving: { t: Train; p: TrainPoint }[]) {
  if (!KEEP_LEFT_PX) return;
  const at = moving.map((i) => i.p);
  const shift = at.map(() => ({ x: 0, y: 0 }));
  const ease = (along: number) => Math.min(1, Math.max(0, (PASSING_NEAR_PX - along) / (PASSING_NEAR_PX - PASSING_CLOSE_PX)));
  for (let a = 0; a < at.length; a++) {
    for (let b = a + 1; b < at.length; b++) {
      const p = at[a]!, q = at[b]!;
      const facing = p.dir.x * q.dir.x + p.dir.y * q.dir.y;
      if (Math.abs(facing) < 0.7) continue; // tracks crossing at an angle (a junction): leave them be
      const n = { x: p.dir.y, y: -p.dir.x }; // p's left, on screen (y points down)
      const dx = q.x - p.x, dy = q.y - p.y;
      const along = Math.abs(p.dir.x * dx + p.dir.y * dy);
      const across = n.x * dx + n.y * dy; // where q sits, to p's left (+) or right (−)
      const k = ease(along);
      if (k <= 0) continue;
      if (Math.abs(across) < 1) {
        if (facing > 0) continue; // same line, same way: one behind the other (spreadOverlaps)
        // Same line, opposite ways: both keep left.
        shift[a]!.x += n.x * KEEP_LEFT_PX * k; shift[a]!.y += n.y * KEEP_LEFT_PX * k;
        shift[b]!.x -= n.x * KEEP_LEFT_PX * k; shift[b]!.y -= n.y * KEEP_LEFT_PX * k; // q's left is p's right
        continue;
      }
      // Neighbouring lines: push apart, half each, until they're clear.
      const need = SIDE_BY_SIDE_PX - Math.abs(across);
      if (need <= 0) continue;
      const s = Math.sign(across) * (need / 2) * k;
      shift[a]!.x -= n.x * s; shift[a]!.y -= n.y * s;
      shift[b]!.x += n.x * s; shift[b]!.y += n.y * s;
    }
  }
  moving.forEach((item, k) => {
    const d = shift[k]!;
    if (d.x || d.y) item.p = { ...at[k]!, x: at[k]!.x + d.x, y: at[k]!.y + d.y };
  });
}

const SPREAD_PX = 16;
const TOUCH_PX = 13;
/**
 * Two moving trains can land on the same spot (e.g. one just leaving as
 * another arrives). Keep the first and nudge the others back along the track.
 */
function spreadOverlaps(moving: { t: Train; p: TrainPoint }[]) {
  const order = [...moving].sort((a, b) => a.t.code.localeCompare(b.t.code));
  const done: { t: Train; p: TrainPoint }[] = [];
  for (const item of order) {
    for (let guard = 0; guard < 6; guard++) {
      if (!done.some((o) => Math.hypot(o.p.x - item.p.x, o.p.y - item.p.y) < TOUCH_PX)) break;
      item.p = { ...item.p, x: item.p.x + item.p.out.x * SPREAD_PX, y: item.p.y + item.p.out.y * SPREAD_PX };
    }
    done.push(item);
  }
}

// ── Shared links: ?train=E857 / ?station=TARA ───────────────────
const shared = readShare();
let pendingTrain = shared.train;
/** Map insets covered by the open panel, so a centred item isn't hidden behind it. */
const panelInsets = () =>
  window.matchMedia('(max-width: 640px)').matches
    ? { insetBottom: window.innerHeight * 0.5 }
    : { insetRight: document.querySelector<HTMLElement>('.panel.open, .panel:not([hidden])')?.offsetWidth ?? 0 };
/** Open the shared train once the first positions have arrived. */
/** Glide the map to a train on it, leaving it in the part of the map the panel doesn't cover. */
function flyToTrain(code: string) {
  const p = pointOf.get(code);
  if (!p) return;
  const width = window.matchMedia('(max-width: 640px)').matches ? 1000 : 1600;
  requestAnimationFrame(() => pz.centerOn(p.x, p.y, { width, animate: true, ...panelInsets() }));
}
/** How much map (in map units) a shared link opens on: close enough to read the
 * neighbouring stations, wide enough to see where the line goes. */
const sharedWidth = () => (window.matchMedia('(max-width: 640px)').matches ? 420 : 760);

function openSharedTrain() {
  if (!pendingTrain || !snapshot) return;
  const code = pendingTrain;
  pendingTrain = null;
  const t = snapshot.trains.find((x) => x.code === code && visible(x));
  if (!t) {
    toast(`Train ${code} isn't running right now`, 3500);
    setShareParam('train', null);
    return;
  }
  panel.open(code);
  const p = pointOf.get(code);
  if (p) requestAnimationFrame(() => pz.centerOn(p.x, p.y, { width: sharedWidth(), ...panelInsets() }));
}
if (shared.station && network.nodes[shared.station]?.kind === 'station') {
  stationBoard.open(shared.station);
  const st = geo.stationById.get(shared.station);
  if (st) requestAnimationFrame(() => pz.centerOn(st.centre.x, st.centre.y, { width: sharedWidth(), ...panelInsets() }));
} else if (shared.station) {
  setShareParam('station', null);
}
// Otherwise: open on your starred station if you have one (its departures, the
// map centred on it), else on the city centre (Connolly to Tara Street), close
// enough to read the stations. The "fit" button still shows the whole network.
const home = homeStation();
if (!shared.train && !(shared.station && network.nodes[shared.station]?.kind === 'station')) {
  const st = home && network.nodes[home]?.kind === 'station' ? geo.stationById.get(home) : undefined;
  if (st) {
    stationBoard.open(st.station.id);
    requestAnimationFrame(() => pz.centerOn(st.centre.x, st.centre.y, { width: sharedWidth(), ...panelInsets() }));
  } else {
    const a = geo.stationById.get('CNLLY')?.centre, b = geo.stationById.get('TARA')?.centre;
    if (a && b) {
      const phone = window.matchMedia('(max-width: 640px)').matches;
      pz.centerOn((a.x + b.x) / 2, (a.y + b.y) / 2, { width: phone ? 720 : 1700 });
    }
  }
}

// Draw the trains written into the page straight away, then check for newer ones
// (usually a 304, since the page carried the latest snapshot's tag).
if (applyEmbedded()) frame();
void poll().then(frame);
// Only while the page is in view: no data or battery spent in a background tab,
// and fresh positions straight away on coming back to it.
setInterval(() => { if (!document.hidden) void poll(); }, POLL_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void poll().then(frame); });
setInterval(() => { if (!document.hidden) frame(); }, FRAME_MS); // nothing to move in a background tab
// Alerts off for now (shared/src/features.ts): clear any set before, else keep watching them.
if (ALERTS) setInterval(() => void checkAlarms(trainOfSnapshot), 15_000);
else retireAlarms();
onAlarmsChange(frame); // the bell on the map shows straight away
