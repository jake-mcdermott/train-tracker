import type { BoardEntry, ConnectionLeg, ConnectionOption, JourneyOption, JourneyResponse, Network, StationBoard, StationTimetable, TimetableDeparture, TripTimes } from '@tt/shared';
import { bestTrips, delayAt, isLate, normaliseName } from '@tt/shared';
import { clock, esc, shortName } from './format.ts';
import { delayChip, timeHtml } from './delay.ts';
import { attachSheet } from './sheet.ts';
import { SHARE_ICON, shareCurrent, toast } from './share.ts';
import { api } from './base.ts';
import { CLOSE_ICON, stationIcon, trainIcon } from './glyphs.ts';

/**
 * Station departure board: the next 90 minutes at one station (trains
 * standing there first), from
 * /api/stations/:code/board. Refetched every 30 s while open; the "due in"
 * column ticks between fetches.
 */
export interface BoardDeps {
  root: HTMLElement;
  net: Network;
  /** Line ids serving a station, in network order. */
  linesAt(stationId: string): string[];
  /** Line a running train is drawn on, if we know it. */
  lineOfTrain(code: string): string | null | undefined;
  /** Irish Rail's recent service updates naming a station, as notices for the top of its board (HTML, or ""). */
  notices?(stationId: string): string;
  /** Whether a train is on the live map (rows for those are clickable). */
  hasTrain(code: string): boolean;
  /** Minutes late a train on the live map is running (null: not on the map, or not known). */
  lateOf(code: string): number | null;
  /** Trains the map shows standing in this station right now. */
  trainsHere(stationId: string): HereTrain[];
  openTrain(code: string): void;
  /** A train that isn't running yet (not on the map): open it from its timetable. */
  openSchedule(info: ScheduledInfo): void;
  onChange(stationId: string | null): void;
  /** A journey was chosen (or cleared): highlight the route between the two stations. */
  onJourney(from: string, to: string | null): void;
  /** The live trains for the chosen journey, once known (null: no journey chosen). */
  onJourneyTrains(codes: string[] | null): void;
  /**
   * Draw the route as these legs, each in its train's line (a journey with a
   * change); null: back to the plain route between the two stations.
   */
  onJourneyRoute(legs: { from: string; to: string; line: string | null }[] | null): void;
}

/** A journey opened from "Going to…": one train (direct) or two (with a change at `via`). */
type Trip = {
  legs: ConnectionLeg[];
  via: string | null;
  changeMins: number | null;
  departs: string;
  arrives: string;
  minutes: number;
  timetabled: boolean;
};

/** What the station board knows about a train that hasn't started yet. */
export interface ScheduledInfo {
  code: string;
  /** Irish Rail's date, "01 Nov 2026". */
  date: string;
  origin: string | null;
  destination: string | null;
  /** "HH:MM" it leaves its first station, if known. */
  originTime: string | null;
}

export interface HereTrain {
  code: string;
  origin: string | null;
  destination: string | null;
  /** It ended its journey here. */
  finished: boolean;
}

const TOUCH = window.matchMedia('(pointer: coarse)');

/**
 * Your station: star one and the site opens on it (its departures, the map
 * centred on it). One at a time; remembered in this browser only.
 */
const HOME_KEY = 'tt-home-station';
export function homeStation(): string | null {
  try { return localStorage.getItem(HOME_KEY); } catch { return null; }
}
function setHomeStation(id: string | null) {
  try { if (id) localStorage.setItem(HOME_KEY, id); else localStorage.removeItem(HOME_KEY); } catch { /* private mode */ }
}
/**
 * "Show changes" under "Going to…": journeys with a change in the list too
 * (on unless they've turned it off). Remembered in this browser only.
 */
const CHANGES_KEY = 'tt-show-changes';
function changesPref(): boolean {
  try { return localStorage.getItem(CHANGES_KEY) !== 'off'; } catch { return true; }
}
function setChangesPref(on: boolean) {
  try { if (on) localStorage.removeItem(CHANGES_KEY); else localStorage.setItem(CHANGES_KEY, 'off'); } catch { /* private mode */ }
}
const STAR_PATH = 'M12 3.2l2.6 5.5 6 .8-4.4 4.1 1.1 5.9L12 16.6l-5.3 2.9 1.1-5.9L3.4 9.5l6-.8z';
const STAR_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true"><path d="${STAR_PATH}"/></svg>`;
const GLASS = '<svg class="j-glass" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="M12.6 12.6 17 17"/></svg>';
const inputHtml = (label: string) => `<input class="j-input" type="text" placeholder="${label}…" aria-label="${label}" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="j-sugs"
  autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck="false" enterkeyhint="go">`;

const BACK_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';
const CHEVRON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
/** Two arrows passing: changing trains. */
const CHANGE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13l-3.5-3.5M20 16H7l3.5 3.5"/></svg>';
/** "DART", "Commuter" or "Intercity", from Irish Rail's train code. */
const trainWord = (code: string) => (/^E/i.test(code) ? 'DART' : /^[PD]/i.test(code) ? 'Commuter' : /^[AB]/i.test(code) ? 'Intercity' : 'Train');

/** A clock, for "Show later trains" (drawn like the panel's other button icons). */
const MORE_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';

/** "5 min", "1 h 20 min", or "Due". */
function dueIn(mins: number | null): string {
  if (mins == null) return '';
  if (mins <= 0) return 'Due';
  return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ''}`;
}
/** For the "Going to…" columns: "38 min", "2h 03m", "Due". Short enough to line up. */
function compact(mins: number): string {
  if (mins <= 0) return 'Due';
  return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
}
/** The countdown's weight: heavier under 3 minutes and when due (not orange: orange means late). */
const countClass = (mins: number) => (mins <= 0 ? ' now' : mins < 3 ? ' soon' : '');
/** Under the leaving time: "in 19 min", or "Leaving now". */
const countText = (mins: number) => (mins <= 0 ? 'Leaving now' : `in ${compact(mins)}`);
/**
 * When the train leaves, by the one delay rule (shared/src/delay.ts): running
 * late, the timetabled time struck through beside the new one.
 */
function leavesAt(scheduled: string | null, leavesMs: number): { html: string; lateBy: number } {
  const sched = scheduled ? Date.parse(scheduled) : NaN;
  const iso = new Date(leavesMs).toISOString();
  if (!Number.isFinite(sched)) return { html: clock(iso), lateBy: 0 };
  const mins = Math.round((leavesMs - sched) / 60_000);
  return { html: timeHtml(scheduled, { mins, at: iso }), lateBy: isLate(mins) ? mins : 0 };
}
/** A small change icon for the sub-line, in the second train's line colour. */
const CHANGE_SMALL = '<svg class="j-chg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13l-3.5-3.5M20 16H7l3.5 3.5"/></svg>';
/** 90 → "90 minutes", 360 → "6 hours". */
const span = (mins: number) => (mins > 120 && mins % 60 === 0 ? `${mins / 60} hours` : `${mins} minutes`);

// Boards already fetched, by station: a station opened again shows its board at once
// (and refreshes it behind), and a fetch started early by prefetch() (a finger touching
// the station) is picked up rather than repeated.
const boardCache = new Map<string, { at: number; board: StationBoard }>();
const boardInflight = new Map<string, Promise<StationBoard | 'error'>>();

/** A station's board: the saved copy if younger than maxAgeMs, else fetched (once, however many ask). */
function fetchBoard(id: string, maxAgeMs = 0): Promise<StationBoard | 'error'> {
  const hit = boardCache.get(id);
  if (hit && Date.now() - hit.at < maxAgeMs) return Promise.resolve(hit.board);
  let p = boardInflight.get(id);
  if (!p) {
    p = (async () => {
      try {
        const res = await fetch(api(`stations/${encodeURIComponent(id)}/board`));
        if (!res.ok) return 'error' as const;
        const board = (await res.json()) as StationBoard;
        boardCache.set(id, { at: Date.now(), board });
        if (boardCache.size > 60) boardCache.delete(boardCache.keys().next().value!);
        return board;
      } finally {
        boardInflight.delete(id);
      }
    })();
    boardInflight.set(id, p);
  }
  return p;
}

export function createStationBoard(d: BoardDeps) {
  let stationId: string | null = null;
  let board: StationBoard | 'loading' | 'error' = 'loading';
  /** A journey opened from "Going to…" (direct, or with a change): shown as its own page in the panel. */
  let detail: Trip | null = null;
  /** "Show later trains": the rest of the day from the timetable (null until asked for). */
  let later: TimetableDeparture[] | 'loading' | 'error' | null = null;
  let refetch: number | undefined;
  // "Going to…": a second station, and the direct trains between them.
  let destId: string | null = null;
  let picking = false;
  let journey: JourneyResponse | 'loading' | 'error' = 'loading';
  /** "Show N journeys with a change" was pressed (Show changes off): show them until the journey changes. */
  let revealChanges = false;
  const changesOn = () => revealChanges || changesPref();

  d.root.innerHTML = `
    <button class="close" aria-label="Close">${CLOSE_ICON}</button>
    <button class="share" aria-label="Share this station" title="Share this station">${SHARE_ICON}</button>
    <button class="star" aria-pressed="false">${STAR_ICON}</button>
    <header class="b-head"></header>
    <section class="b-list"></section>`;
  const sheet = attachSheet(d.root, () => close());
  const head = d.root.querySelector<HTMLElement>('.b-head')!;
  const list = d.root.querySelector<HTMLElement>('.b-list')!;
  d.root.querySelector<HTMLButtonElement>('.close')!.onclick = () => close();
  const star = d.root.querySelector<HTMLButtonElement>('.star')!;
  const showStar = () => {
    const on = !!stationId && homeStation() === stationId;
    star.setAttribute('aria-pressed', String(on));
    const label = on ? 'Your station (tap to unstar)' : 'Star: open the map on this station';
    star.setAttribute('aria-label', label);
    star.title = label;
  };
  star.onclick = () => {
    if (!stationId) return;
    const on = homeStation() === stationId;
    setHomeStation(on ? null : stationId);
    showStar();
    toast(on ? 'Unstarred' : `The map will open on ${nameOf(stationId)}`);
  };
  d.root.querySelector<HTMLButtonElement>('.share')!.onclick = () => void shareCurrent(`jake.ie/trains: ${d.root.querySelector('h3')?.textContent?.trim() ?? ''}`);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !stationId) return;
    if (detail) { detail = null; render(); showRoute(); return; } // back from the journey page first
    close();
  });
  // A row opens its train: on the map if it's running, else from its timetable.
  const openRow = (row: HTMLElement) => {
    const c = row.dataset.train!;
    if (d.hasTrain(c)) { d.openTrain(c); return; }
    if (!row.dataset.date) return;
    d.openSchedule({
      code: c, date: row.dataset.date, origin: row.dataset.origin || null,
      destination: row.dataset.dest || null, originTime: row.dataset.otime || null,
    });
  };
  /** A journey in the "Going to…" list (direct, or with a change): open its page. */
  const openTrip = (el: HTMLElement) => {
    if (typeof journey !== 'object' || !stationId || !destId) return;
    let t: Trip | null = null;
    if (el.dataset.conn != null) {
      const c = journey.connections?.[Number(el.dataset.conn)];
      if (c) t = { ...c, legs: [...c.legs] };
    } else {
      const j = journey.journeys[Number(el.dataset.direct)];
      if (j?.departs && j.arrives) {
        t = {
          legs: [{ ...j, from: stationId, to: destId }], via: null, changeMins: null,
          departs: j.departs, arrives: j.arrives, minutes: j.minutes ?? Math.round((Date.parse(j.arrives) - Date.parse(j.departs)) / 60_000),
          timetabled: !!j.timetabled,
        };
      }
    }
    if (!t) return;
    detail = t;
    render();
    showRoute();
    list.scrollTop = 0;
  };
  /** The line a leg's train runs on. */
  const legLine = (l: ConnectionOption['legs'][number]) => d.lineOfTrain(l.trainCode) ?? lineTo(l.trainCode, l.destination, l.trainType, l.from, l.to) ?? null;
  /**
   * The route on the map: the open journey's two trains in their own lines; with
   * no direct trains, the first journey with a change; otherwise the plain route.
   */
  function showRoute() {
    if (!destId || typeof journey !== 'object') return;
    const c: { legs: ConnectionLeg[] } | undefined = detail ?? (!journey.journeys.length && changesOn() ? journey.connections?.[0] : undefined);
    d.onJourneyRoute(c ? c.legs.map((l) => ({ from: l.from, to: l.to, line: legLine(l) })) : null);
  }
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const trip = (e.target as Element).closest<HTMLElement>('[data-conn], [data-direct]');
    if (trip) { e.preventDefault(); openTrip(trip); return; }
    const row = (e.target as Element).closest<HTMLElement>('[data-train]');
    if (row && row.dataset.train) { e.preventDefault(); openRow(row); }
  });
  list.addEventListener('click', (e) => {
    if ((e.target as Element).closest('[data-act="later"]')) { void loadLater(); return; }
    if ((e.target as Element).closest('[data-act="reveal"]')) { revealChanges = true; render(); showRoute(); journeyTrains(); return; }
    const trip = (e.target as Element).closest<HTMLElement>('[data-conn], [data-direct]');
    if (trip) { openTrip(trip); return; }
    const row = (e.target as Element).closest<HTMLElement>('[data-train]');
    if (row && row.dataset.train) openRow(row);
  });
  head.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'back') { detail = null; render(); showRoute(); return; }
    if (btn.dataset.act === 'goto' || btn.dataset.act === 'comefrom') {
      pickFrom = btn.dataset.act === 'comefrom';
      picking = true; query = ''; active = 0;
      render();
      if (TOUCH.matches) {
        // Phone: shrink to a bar so the map is free to tap; the keyboard only comes up if they tap the box.
        sheet.peek(head);
      } else {
        head.querySelector<HTMLInputElement>('.j-input')?.focus();
      }
    }
    if (btn.dataset.act === 'search') openScreen();
    if (btn.dataset.act === 'cancel') stopPicking();
    if (btn.dataset.act === 'clear') setDestination(null);
  });

  head.addEventListener('change', (e) => {
    const box = (e.target as Element).closest<HTMLInputElement>('.j-opt-box');
    if (!box) return;
    setChangesPref(box.checked);
    revealChanges = false;
    renderJourney();
    showRoute();
    journeyTrains();
  });
  // The countdowns tick between fetches, and follow the first train's live lateness.
  window.setInterval(() => {
    if (!destId || detail || picking) return;
    const now = Date.now();
    for (const row of list.querySelectorAll<HTMLElement>('.j-row[data-code]')) {
      const leaves = liveLeaves(row.dataset.code!, row.dataset.sched || null, row.dataset.dep || null);
      if (!Number.isFinite(leaves)) continue;
      const mins = Math.round((leaves - now) / 60_000);
      const count = row.querySelector<HTMLElement>('.j-count');
      if (count) { count.className = `j-count${countClass(mins)}`; count.textContent = countText(mins); }
      const dep = row.querySelector<HTMLElement>('.j-dep');
      if (dep) dep.innerHTML = leavesAt(row.dataset.sched || null, leaves).html;
    }
  }, 15_000);

  // ── Search box: suggestions appear as you type ──
  // Desktop: the box sits in the panel's header and suggestions fill the list below.
  // Phone: the header shows a box-shaped button; tapping it opens a plain
  // full-screen search (box at the top, suggestions under it, above the keyboard).
  let query = '';
  let active = 0; // highlighted suggestion (arrow keys)
  let matches: { id: string; name: string }[] = [];
  let screen: HTMLElement | null = null;
  /** Picking where they're coming from (the open station is where they're going), not where they're going. */
  let pickFrom = false;
  const pickLabel = () => (pickFrom ? 'Coming from' : 'Going to');
  const input = () => (screen ?? head).querySelector<HTMLInputElement>('.j-input');
  const sugList = () => (screen ? screen.querySelector<HTMLElement>('.j-screen-list')! : list);

  const onInput = (e: Event) => {
    const inp = (e.target as Element).closest<HTMLInputElement>('.j-input');
    if (!inp) return;
    query = inp.value; active = 0;
    renderSuggestions();
  };
  const onKey = (e: KeyboardEvent) => {
    if (!(e.target as Element).closest('.j-input')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (matches.length) { active = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length; renderSuggestions(); }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const m = matches[active];
      if (m) setDestination(m.id);
    } else if (e.key === 'Escape') {
      e.stopPropagation(); // cancel the search, not the whole board
      if (screen) closeScreen(); else stopPicking();
    }
  };
  // Pressing a suggestion: keep the keyboard up until it's chosen (no flicker).
  const onSugDown = (e: Event) => { if ((e.target as Element).closest('.j-sug')) e.preventDefault(); };
  const onSugClick = (e: Event) => {
    const s = (e.target as Element).closest<HTMLElement>('.j-sug');
    if (s) setDestination(s.dataset.id!);
  };
  head.addEventListener('input', onInput);
  head.addEventListener('keydown', onKey);
  list.addEventListener('pointerdown', onSugDown);
  list.addEventListener('click', onSugClick);

  function openScreen() {
    if (screen || !stationId) return;
    query = ''; active = 0;
    screen = document.createElement('div');
    screen.className = 'j-screen';
    screen.setAttribute('role', 'dialog');
    screen.setAttribute('aria-label', pickFrom ? `Coming from, to ${nameOf(stationId)}` : `Going to, from ${nameOf(stationId)}`);
    screen.innerHTML = `
      <div class="j-screen-bar">
        <button class="j-back" aria-label="Back"><svg viewBox="0 0 20 20" width="22" height="22" aria-hidden="true"><path d="M12.5 4 6.5 10l6 6"/></svg></button>
        <label class="j-field">
          ${GLASS}${inputHtml(pickLabel())}
        </label>
      </div>
      <p class="j-screen-from">${pickFrom ? 'To' : 'From'} <b>${esc(nameOf(stationId))}</b></p>
      <div class="j-screen-list"></div>`;
    screen.addEventListener('input', onInput);
    screen.addEventListener('keydown', onKey);
    screen.addEventListener('pointerdown', onSugDown);
    screen.addEventListener('click', onSugClick);
    screen.querySelector<HTMLButtonElement>('.j-back')!.onclick = () => closeScreen();
    document.body.appendChild(screen);
    // Focus inside the same tap, so the phone brings its keyboard up straight away.
    input()?.focus();
    renderSuggestions();
  }
  function closeScreen() {
    if (!screen) return;
    input()?.blur();
    screen.remove();
    screen = null;
    query = ''; active = 0; matches = [];
  }

  function stopPicking() {
    picking = false;
    pickFrom = false;
    closeScreen();
    sheet.peek(null);
    sheet.expand(false);
    render();
  }
  const nameOf = (id: string) => {
    const n = d.net.nodes[id];
    return n?.kind === 'station' ? shortName((n.label ?? n.apiName).replace(/\n/g, ' ')) : id;
  };
  /** Lower case, no fadas or punctuation, "&" as "and": what we match typing against. */
  const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  /** Every station, A to Z, for the "Going to…" search (also findable by Irish Rail's name, e.g. "Dublin Connolly"). */
  const allStations = Object.values(d.net.nodes)
    .filter((n) => n.kind === 'station')
    .map((n) => {
      const name = nameOf(n.id);
      return { id: n.id, name, key: fold(name), alt: n.kind === 'station' ? fold(n.apiName) : '' };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  /** Best matches first: name starts with it, then a word in it does, then anywhere. */
  function search(q: string) {
    const f = fold(q);
    if (!f) return [];
    const words = (s: string) => ` ${s}`.includes(` ${f}`);
    const score = (s: (typeof allStations)[number]) =>
      s.key.startsWith(f) ? 0 : words(s.key) ? 1 : words(s.alt) ? 2 : s.key.includes(f) || s.alt.includes(f) ? 3 : -1;
    return allStations
      .filter((s) => s.id !== stationId)
      .map((s) => ({ s, k: score(s) }))
      .filter((x) => x.k >= 0)
      .sort((a, b) => a.k - b.k || a.s.name.localeCompare(b.s.name))
      .slice(0, 8)
      .map((x) => x.s);
  }

  /** Bold the typed part of a station name. */
  function marked(name: string, q: string) {
    const want = fold(q).replace(/ /g, '');
    if (!want) return esc(name);
    // Walk the name letter by letter (fadas folded away), preferring a match at the start of a word.
    const chars = [...name];
    const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
    const at = (i: number) => {
      let j = i, got = '';
      while (j < chars.length && got.length < want.length) { got += fold(chars[j]!).replace(/ /g, ''); j++; }
      return got === want ? j : -1;
    };
    let hit: [number, number] | null = null;
    for (let i = 0; i < chars.length; i++) {
      if (!isWordChar(chars[i])) continue;
      const j = at(i);
      if (j < 0) continue;
      if (!isWordChar(chars[i - 1])) { hit = [i, j]; break; }
      hit ??= [i, j];
    }
    if (!hit) return esc(name);
    const [i, j] = hit;
    return `${esc(chars.slice(0, i).join(''))}<b>${esc(chars.slice(i, j).join(''))}</b>${esc(chars.slice(j).join(''))}`;
  }

  function renderSuggestions() {
    if (!stationId || !picking) return;
    if (!screen && TOUCH.matches) return; // phone: the header only has the button; nothing to list
    matches = search(query);
    input()?.setAttribute('aria-activedescendant', matches[active] ? `j-sug-${active}` : '');
    const out = sugList();
    if (!query.trim()) {
      out.innerHTML = screen ? '<p class="b-empty">Type a station name.</p>' : ''; // the hint under the box says what to do
      return;
    }
    if (!matches.length) { out.innerHTML = `<p class="b-empty">No station called “${esc(query.trim())}”.</p>`; return; }
    out.innerHTML = `<ul class="j-sugs" role="listbox" id="j-sugs" aria-label="Stations">${matches.map((m, i) => {
      const lines = d.linesAt(m.id).map((id) => d.net.lines.find((l) => l.id === id)).filter((l) => !!l);
      return `<li class="j-sug${i === active ? ' on' : ''}" role="option" id="j-sug-${i}" aria-selected="${i === active}" data-id="${esc(m.id)}">
        ${stationIcon({ pill: lines.length > 1 })}
        <span class="j-sug-name">${marked(m.name, query)}</span>
        <span class="j-sug-lines" aria-hidden="true">${lines.map((l) => `<i style="--c:${l.colour}" title="${esc(l.name)}"></i>`).join('')}</span>
      </li>`;
    }).join('')}</ul>`;
    out.querySelector('.j-sug.on')?.scrollIntoView({ block: 'nearest' });
  }

  const colour = (lineId: string | null | undefined) => d.net.lines.find((l) => l.id === lineId)?.colour ?? '#9aa0a6';
  /**
   * A train not on the map: the line it takes from here, DARTs on the DART.
   * When we know where the passenger gets off (`to`, a map station), a line
   * serving both ends: Connolly → Carrick-on-Shannon is the Sligo line, whatever
   * the timetable calls the train's destination. Otherwise, or if several lines
   * do, from where the train is going (a line serving both stations).
   */
  const lineTo = (code: string, destination: string | null, trainType = '', from = stationId!, to: string | null = null) => {
    if (/^E/i.test(code) || /dart/i.test(trainType)) return 'dart';
    const here = d.linesAt(from).filter((l) => l !== 'dart');
    const both = to ? here.filter((l) => d.linesAt(to).includes(l)) : [];
    // GTFS headsigns can carry extras ("Sligo (Mac Diarmada)"): match on the name before them.
    const want = normaliseName(shortName((destination ?? '').replace(/\s*\(.*\)\s*/g, ' ')));
    const dest = want ? Object.values(d.net.nodes).find((n) => n.kind === 'station'
      && [n.apiName, n.label?.replace(/\n/g, ' ')].some((x) => x && normaliseName(shortName(x)) === want)) : undefined;
    const pool = both.length ? both : here;
    return (dest && pool.find((l) => d.linesAt(dest.id).includes(l))) ?? pool[0];
  };

  /** maxAgeMs: on opening, a copy fetched moments ago (by prefetch) will do; the 30 s refresh always fetches. */
  async function load(maxAgeMs = 0) {
    if (!stationId) return;
    if (destId) { await loadJourney(); return; }
    const want = stationId;
    try {
      const got = await fetchBoard(want, maxAgeMs);
      if (want !== stationId) return;
      board = got;
    } catch {
      if (want === stationId) board = 'error';
    }
    render();
  }

  /** The rest of today's departures, from the timetable, after what the live board covers. */
  async function loadLater() {
    const want = stationId;
    if (!want || later === 'loading') return;
    later = 'loading';
    render();
    const covers = typeof board === 'object' ? Date.parse(board.fetchedAt) + board.minutes * 60_000 : Date.now() + 90 * 60_000;
    try {
      const res = await fetch(api(`stations/${encodeURIComponent(want)}/timetable?after=${encodeURIComponent(new Date(covers).toISOString())}`));
      if (want !== stationId) return;
      later = res.ok ? ((await res.json()) as StationTimetable).departures : 'error';
    } catch {
      if (want === stationId) later = 'error';
    }
    render();
  }

  async function loadJourney() {
    const from = stationId, to = destId;
    if (!from || !to) return;
    try {
      const res = await fetch(api(`journey?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`));
      if (from !== stationId || to !== destId) return;
      journey = res.ok ? ((await res.json()) as JourneyResponse) : 'error';
      journeyTrains();
      showRoute();
    } catch {
      if (from === stationId && to === destId) journey = 'error';
    }
    render();
  }

  /** Light up the journey's trains on the map: the direct ones, and with changes shown both trains of each. */
  function journeyTrains() {
    if (typeof journey !== 'object') return;
    d.onJourneyTrains([
      ...journey.journeys.filter((j) => !j.timetabled).map((j) => j.trainCode),
      ...(changesOn() ? (journey.connections ?? []).flatMap((c) => c.legs.map((l) => l.trainCode)) : []),
    ].filter(Boolean));
  }

  /** Show only the trains that also stop at `id` (null: back to all departures). */
  function setDestination(id: string | null) {
    if (!stationId || id === stationId) return;
    if (pickFrom && id) {
      // "Coming from…": open the station they're starting at, going to this one.
      const dest = stationId;
      pickFrom = false;
      closeScreen();
      open(id);
      setDestination(dest);
      return;
    }
    picking = false;
    // Back to half height on a phone, so the route lights up on the map above.
    closeScreen();
    (document.activeElement as HTMLElement | null)?.blur();
    sheet.peek(null);
    sheet.expand(false);
    destId = id;
    detail = null;
    revealChanges = false;
    journey = 'loading';
    d.onJourneyTrains(null);
    d.onJourney(stationId, id);
    render();
    void load();
  }

  function open(id: string) {
    if (stationId !== id) {
      if (stationId && destId) { d.onJourneyTrains(null); d.onJourney(stationId, null); }
      // Opened before: show the board from last time straight away; it refreshes just after.
      board = boardCache.get(id)?.board ?? 'loading'; later = null; detail = null; destId = null; picking = false; sheet.peek(null);
    }
    stationId = id;
    showStar();
    sheet.show();
    clearInterval(refetch);
    refetch = window.setInterval(() => void load(), 30_000);
    render();
    void load(10_000);
    d.onChange(id);
  }

  function close() {
    if (!stationId) return;
    if (destId) { d.onJourneyTrains(null); d.onJourney(stationId, null); }
    destId = null;
    detail = null;
    picking = false;
    pickFrom = false;
    closeScreen();
    stationId = null;
    sheet.hide();
    clearInterval(refetch);
    d.onChange(null);
  }

  function render() {
    if (!stationId) return;
    // While searching, leave the box alone (redrawing it would lose what's typed and close the keyboard).
    if (picking && (screen || head.querySelector('.j-input'))) { renderSuggestions(); return; }
    const node = d.net.nodes[stationId];
    const name = node?.kind === 'station' ? (node.label ?? node.apiName).replace(/\n/g, ' ') : stationId;
    // Like a station sign: the map's marker for it, its name, and the lines that call there.
    const lines = d.linesAt(stationId).map((id) => d.net.lines.find((l) => l.id === id)).filter((l) => !!l);
    head.innerHTML = `
      <h3 class="b-name">${stationIcon({ pill: lines.length > 1 })}<span>${esc(name)}</span></h3>
      ${lines.length ? `<ul class="b-lines">${lines.map((l) => `<li style="--c:${l.colour}"><span class="swatch" aria-hidden="true"></span>${esc(l.name)}</li>`).join('')}</ul>` : ''}
      ${destId
        ? `<p class="j-to"><span>Going to <b>${esc(nameOf(destId))}</b></span><button class="j-clear" data-act="clear" aria-label="Show all departures">All departures</button></p>
          <label class="j-opt"><input class="j-opt-box" type="checkbox"${changesOn() ? ' checked' : ''}><span>Show changes</span></label>`
        : picking
          ? `<div class="j-to j-picking">
              ${TOUCH.matches
                ? `<button class="j-field j-open" data-act="search">${GLASS}<span>${pickLabel()}…</span></button>`
                : `<label class="j-field">${GLASS}${inputHtml(pickLabel())}</label>`}
              <button class="j-cancel" data-act="cancel">Cancel</button>
            </div>
            <p class="j-hint">Or tap a station on the map.</p>`
          : `<p class="j-to"><button class="j-go" data-act="goto">Going to…</button><button class="j-go" data-act="comefrom">Coming from…</button></p>`}`;

    if (picking) { renderSuggestions(); return; }
    if (destId && detail) { renderDetail(detail); return; }
    if (destId) { renderJourney(); return; }
    if (board === 'loading') { list.innerHTML = '<p class="b-empty">Loading departures…</p>'; return; }
    if (board === 'error') { list.innerHTML = '<p class="b-empty">Irish Rail isn\'t sending departures for this station right now. Trying again shortly.</p>'; return; }
    // Departures only: trains that end here aren't useful on a departure board.
    const rows = board.entries.filter((e) => e.kind !== 'timing' && e.kind !== 'destination');
    // Trains standing here go first, under their own heading, and aren't repeated below.
    const here = d.trainsHere(stationId);
    const hereCodes = new Set(here.map((h) => h.code));
    const waiting = here.map((h) => ({ h, e: rows.find((e) => e.trainCode === h.code) ?? null }));
    const upcoming = rows.filter((e) => !hereCodes.has(e.trainCode));
    const platform = waiting.length
      ? `<p class="b-span">At the platform</p><ol class="b-rows b-here">${waiting.map(({ h, e }) => hereRow(h, e)).join('')}</ol>`
      : '';
    const liveList = upcoming.length
      ? `<p class="b-span">${waiting.length ? 'Leaving' : 'Departures'} in the next ${board.minutes} minutes</p><ol class="b-rows">${upcoming.map(row).join('')}</ol>`
      : `<p class="b-empty">No ${waiting.length ? 'other ' : ''}departures in the next ${board.minutes} minutes.</p>`;
    list.innerHTML = (d.notices?.(stationId) ?? '') + platform + liveList + laterHtml(new Set(rows.map((e) => `${e.trainCode}|${e.date}`)));
  }

  /** Below the live board: a button for the rest of the day, or those trains from the timetable. */
  function laterHtml(onBoard: Set<string>): string {
    if (later === null) return `<p class="b-more"><button class="b-more-btn" type="button" data-act="later">${MORE_ICON}<span>Show later trains</span></button></p>`;
    if (later === 'loading') return '<p class="b-empty">Loading the rest of today…</p>';
    if (later === 'error') return `<p class="b-more"><button class="b-more-btn" type="button" data-act="later">${MORE_ICON}<span>Couldn't load later trains. Try again</span></button></p>`;
    const now = Date.now();
    const rest = later.filter((t) => Date.parse(t.departs) > now && !onBoard.has(`${t.trainCode}|${t.date}`));
    if (!rest.length) return '<p class="b-empty">No more trains today.</p>';
    return `<p class="b-span j-later">Later today, from the timetable</p><ol class="b-rows">${rest.map(laterRow).join('')}</ol>`;
  }

  function laterRow(t: TimetableDeparture): string {
    const due = Math.round((Date.parse(t.departs) - Date.now()) / 60000);
    const lineCol = colour(lineTo(t.trainCode, t.destination));
    const open = !!t.trainCode;
    return `<li class="b-row${open ? ' sched' : ''}" data-train="${esc(t.trainCode)}" ${schedAttrs(t.date, t.origin, t.destination, t.originTime)} style="--c:${lineCol}" ${open ? `role="button" tabindex="0" aria-label="See the ${esc(clock(t.departs))} to ${esc(shortName(t.destination))}"` : ''}>
      <span class="b-time">${clock(t.departs)}</span>
      <span class="b-bar" aria-hidden="true"></span>
      <span class="b-dest"><span class="b-dest-name">${esc(shortName(t.destination))}</span></span>
      <span class="b-due">${dueIn(due)}</span>
      <span class="b-live"></span>
    </li>`;
  }

  /** When a journey's first train leaves (ms): its live lateness on the map if it's there, else the time we were given. */
  function liveLeaves(code: string, scheduled: string | null, given: string | null): number {
    const late = d.lateOf(code);
    if (late != null && scheduled) return Date.parse(scheduled) + Math.max(0, late) * 60_000;
    return Date.parse(given ?? scheduled ?? '');
  }

  /** One row of the "Going to…" list: a direct train or a journey with a change. */
  type ListTrip = TripTimes & { legs: JourneyOption[]; via: string | null; changeMins: number | null; key: string; timetabled: boolean; minutes: number | null };

  /** Direct trains and journeys with a change, as one list's worth of trips. */
  function trips(j: JourneyResponse): ListTrip[] {
    const ms = (iso: string | null) => (iso ? Date.parse(iso) : NaN);
    const direct = j.journeys.flatMap((o, i): ListTrip[] => {
      const leaves = liveLeaves(o.trainCode, o.scheduledDeparture, o.departs);
      if (!Number.isFinite(leaves)) return [];
      const arrives = ms(o.arrives);
      return [{ legs: [o], via: null, changeMins: null, key: `data-direct="${i}"`, timetabled: !!o.timetabled, change: false, leaves, arrives: Number.isFinite(arrives) ? arrives : null, minutes: o.minutes }];
    });
    const changes = (j.connections ?? []).map((c, i): ListTrip => ({
      legs: c.legs, via: c.via, changeMins: c.changeMins, key: `data-conn="${i}"`, timetabled: c.timetabled, change: true, minutes: c.minutes,
      leaves: liveLeaves(c.legs[0].trainCode, c.legs[0].scheduledDeparture, c.departs), arrives: ms(c.arrives),
    }));
    return [...direct, ...changes];
  }

  function renderJourney() {
    const to = nameOf(destId!);
    if (journey === 'loading') { list.innerHTML = '<p class="b-empty">Finding trains…</p>'; return; }
    if (journey === 'error') { list.innerHTML = '<p class="b-empty">Couldn\'t check trains right now. Trying again shortly.</p>'; return; }
    const all = trips(journey);
    const shown = bestTrips(all, changesOn());
    // Column heads, once, rather than "Arrive" on every row.
    const heads = `<p class="j-heads" aria-hidden="true"><span></span><span>Leaves</span><span>Takes</span><span>Arrives</span><span></span></p>`;
    if (shown.length) { list.innerHTML = `${heads}<ol class="b-rows">${shown.map(tripRow).join('')}</ol>`; return; }
    // Different lines (Adamstown → Maynooth): there's never a direct train, so don't
    // suggest one might turn up later. Same line: it's just a quiet spell.
    const toLines = d.linesAt(destId!);
    const sameLine = d.linesAt(stationId!).some((l) => toLines.includes(l));
    const none = sameLine
      ? `<p class="b-empty">${changesOn() ? `No direct trains to ${esc(to)} in the next ${span(journey.minutes)}.` : 'No direct trains in the next few hours.'}</p>`
      : `<p class="b-empty">No trains go straight from ${esc(nameOf(stationId!))} to ${esc(to)}. You'll need to change trains.</p>`;
    // Show changes is off: offer the ones there are.
    const n = changesOn() ? 0 : bestTrips(all, true).filter((t) => t.change).length;
    list.innerHTML = none + (n
      ? `<p class="b-more"><button class="b-more-btn" type="button" data-act="reveal">${CHANGE_ICON}<span>Show ${n} ${n === 1 ? 'journey' : 'journeys'} with a change</span></button></p>`
      : '');
  }

  /**
   * The page for a journey with a change, like a ticket read top to bottom:
   * board here, ride the first train, change (and how long you have), ride the
   * second, arrive. Each train opens its own panel (stops, live position, alerts).
   */
  function renderDetail(c: Trip) {
    const a = c.legs[0]!, b = c.legs[c.legs.length - 1]!;
    const total = c.minutes < 60 ? `${c.minutes} min` : `${Math.floor(c.minutes / 60)} h${c.minutes % 60 ? ` ${c.minutes % 60} min` : ''}`;
    head.innerHTML = `
      <p class="jd-back-row"><button class="jd-back" type="button" data-act="back" aria-label="Back to the list">${BACK_ICON}<span>All journeys</span></button></p>
      <h3 class="jd-title">${esc(nameOf(a.from))} <span class="jd-to">to</span> ${esc(nameOf(b.to))}</h3>
      <p class="jd-sum">${clock(c.departs)} – ${clock(c.arrives)}, ${total}, ${c.legs.length > 1 ? 'one change' : 'direct'}</p>`;
    const last = c.legs.length;
    const leg = (l: ConnectionLeg, n: number) => {
      const live = d.hasTrain(l.trainCode);
      // Its delay: the map's number while it's on the map, else Irish Rail's board figure.
      const lm = c.timetabled ? null : d.lateOf(l.trainCode) ?? l.lateMins;
      const status = c.timetabled ? '' : delayChip(lm);
      const col = colour(d.lineOfTrain(l.trainCode) ?? lineTo(l.trainCode, l.destination, l.trainType, l.from, l.to));
      return `<li class="jd-leg" style="--c:${col}">
        <div class="jd-stop"><span class="jd-time">${timeHtml(l.scheduledDeparture, delayAt(l.departs, l.scheduledDeparture, lm))}</span>${stationIcon({ pill: d.linesAt(l.from).length > 1 })}<span class="jd-place">${esc(nameOf(l.from))}</span></div>
        <button class="jd-train${live ? ' live' : ''}" type="button" data-leg="${n}" data-train="${esc(l.trainCode)}" ${schedAttrs(l.date, l.origin, l.destination, null)}>
          <span class="jd-rail" aria-hidden="true"></span>
          <span class="jd-train-text"><b>${esc(trainWord(l.trainCode))} to ${esc(shortName(l.destination))}</b><span>${l.minutes} min${live ? ', on the map now' : ''}</span>${status}</span>
          <span class="jd-go" aria-hidden="true">${live ? trainIcon(0) : CHEVRON}</span>
        </button>
        <div class="jd-stop jd-off"><span class="jd-time">${timeHtml(l.scheduledArrival, delayAt(l.arrives, l.scheduledArrival, lm))}</span>${stationIcon({ pill: d.linesAt(l.to).length > 1 })}<span class="jd-place">${n < last ? 'Get off at ' : 'Arrive at '}${esc(nameOf(l.to))}</span></div>
      </li>`;
    };
    const change = c.via
      ? `<li class="jd-change"><span class="jd-change-icon" aria-hidden="true">${CHANGE_ICON}</span><span class="jd-change-text"><b>Change at ${esc(nameOf(c.via))}</b><span>${c.changeMins} min changeover</span></span></li>`
      : '';
    list.innerHTML = `<ol class="jd">${c.legs.map((l, i) => leg(l, i + 1)).join(change)}</ol>
    <p class="jd-note">${c.timetabled ? 'Times from the published timetable. Tap a train for its stops, live position and alerts.' : 'Tap a train for its stops, live position and alerts.'}</p>`;
  }

  /**
   * A journey in the "Going to…" list, direct or with a change, read left to
   * right like the trip itself: when it leaves (with a live "in 19 min" beside it,
   * and "Direct" or where you change under it), how long it takes, and when it
   * gets you there. Leaving is on the left because that's what people look for
   * first; with arrival there, it was being read as the departure time. The bar
   * shows the train's line (both lines, split, for a change); the row opens the journey's page.
   */
  function tripRow(t: ListTrip): string {
    const a = t.legs[0]!, b = t.legs[t.legs.length - 1]!;
    const mins = Math.round((t.leaves - Date.now()) / 60_000);
    const standing = !a.timetabled && d.trainsHere(stationId!).some((h) => h.code === a.trainCode);
    const live = !a.timetabled && d.hasTrain(a.trainCode);
    const col1 = colour(d.lineOfTrain(a.trainCode) ?? lineTo(a.trainCode, a.destination, a.trainType, stationId!, t.via ?? destId));
    const col2 = t.via ? colour(d.lineOfTrain(b.trainCode) ?? lineTo(b.trainCode, b.destination, b.trainType, t.via, destId)) : col1;
    const leavesIso = new Date(t.leaves).toISOString();
    const at = leavesAt(a.scheduledDeparture, t.leaves);
    const lateBy = at.lateBy;
    // Arrival by the same rule as leaving: late, the timetabled time struck through.
    const arrDelay = t.arrives != null && !t.timetabled ? delayAt(new Date(t.arrives).toISOString(), b.scheduledArrival, null) : null;
    const arrivesIso = t.arrives != null ? new Date(t.arrives).toISOString() : null;
    const arrives = arrivesIso ? clock(arrivesIso) : '—';
    const arrivesHtml = arrivesIso ? timeHtml(b.scheduledArrival ?? arrivesIso, arrDelay) : '—';
    // "⇄ Grand Canal Dock, 5 min changeover" or "Direct".
    const how = t.via ? `${CHANGE_SMALL}<span>${esc(nameOf(t.via))}, ${t.changeMins} min changeover</span>` : '<span>Direct</span>';
    const label = `Arrive ${nameOf(destId!)} ${arrives}. Leaves ${clock(leavesIso)}${lateBy ? `, ${lateBy} min late` : ''}, `
      + `${t.via ? `change at ${nameOf(t.via)}, ${t.changeMins} min changeover` : 'direct'}. Show the journey`;
    return `<li class="b-row j-row${t.via ? ' j-change' : ''}${live ? ' live' : ' sched'}${standing ? ' here' : ''}" ${t.key}
      data-code="${esc(a.trainCode)}" data-sched="${esc(a.scheduledDeparture ?? '')}" data-dep="${esc(leavesIso)}"
      style="--c:${col1};--c2:${col2}" role="button" tabindex="0" aria-label="${esc(label)}">
      <span class="b-bar" aria-hidden="true"></span>
      <span class="b-dest"><span class="j-line"><span class="j-dep">${at.html}</span><span class="j-count${countClass(mins)}">${countText(mins)}</span></span><span class="j-sub">${how}</span></span>
      <span class="j-takes">${t.minutes != null && t.minutes > 0 ? compact(t.minutes) : ''}</span>
      <span class="j-end"><span class="j-arr">${arrivesHtml}</span></span>
      <span class="b-live">${live ? trainIcon(0) : ''}</span>
    </li>`;
  }

  /** For opening a train that isn't running yet from its row. */
  function schedAttrs(date: string, origin: string | null, dest: string | null, otime: string | null): string {
    return `data-date="${esc(date)}" data-origin="${esc(origin ?? '')}" data-dest="${esc(dest ?? '')}" data-otime="${esc(otime ?? '')}"`;
  }

  function row(e: BoardEntry): string {
    const sched = e.scheduledDeparture ?? e.scheduledArrival;
    // Its delay here, at this station (shared/src/delay.ts).
    const delay = delayAt(e.expectedDeparture ?? e.expectedArrival, sched, e.lateMins);
    const shown = delay?.at ?? sched;
    const due = shown ? Math.round((Date.parse(shown) - Date.now()) / 60000) : null;
    const dueText = dueIn(due);
    const live = d.hasTrain(e.trainCode);
    const lineCol = colour(d.lineOfTrain(e.trainCode) ?? lineTo(e.trainCode, e.destination, e.trainType));
    const late = delayChip(delay?.mins);
    // Trains already on the map carry its arrow, and open that train when clicked.
    const open = live || !!e.trainCode;
    return `<li class="b-row${live ? ' live' : open ? ' sched' : ''}" data-train="${esc(e.trainCode)}" ${schedAttrs(e.date, e.origin, e.destination, e.originTime)} style="--c:${lineCol}" ${open ? `role="button" tabindex="0" aria-label="${live ? 'Follow' : 'See'} the ${esc(clock(shown))} to ${esc(shortName(e.destination))}"` : ''}>
      <span class="b-time">${timeHtml(sched, delay)}</span>
      <span class="b-bar" aria-hidden="true"></span>
      <span class="b-dest"><span class="b-dest-name">${esc(shortName(e.destination))}</span>${late}</span>
      <span class="b-due">${dueText}</span>
      <span class="b-live">${live ? trainIcon(0) : ''}</span>
    </li>`;
  }

  /** A train standing here: leaving soon, or finished its journey. */
  function hereRow(h: HereTrain, e: BoardEntry | null): string {
    const lineCol = colour(d.lineOfTrain(h.code) ?? lineTo(h.code, h.destination));
    const live = d.hasTrain(h.code);
    const attrs = live ? `role="button" tabindex="0"` : '';
    if (e && !h.finished) {
      const delay = delayAt(e.expectedDeparture, e.scheduledDeparture, e.lateMins);
      const leaves = delay?.at ?? e.scheduledDeparture;
      const mins = leaves ? Math.round((Date.parse(leaves) - Date.now()) / 60000) : null;
      const late = delayChip(delay?.mins);
      return `<li class="b-row here${live ? ' live' : ''}" data-train="${esc(h.code)}" style="--c:${lineCol}" ${attrs} aria-label="${esc(`At the platform: the ${clock(leaves)} to ${shortName(e.destination)}`)}">
        <span class="b-time">${timeHtml(e.scheduledDeparture, delay)}</span>
        <span class="b-bar" aria-hidden="true"></span>
        <span class="b-dest"><span class="b-dest-name">${esc(shortName(e.destination))}</span><span class="b-sub"><span class="j-sub">${mins != null && mins <= 0 ? 'Leaving now' : 'Waiting to leave'}</span>${late}</span></span>
        <span class="b-due">${mins != null && mins > 0 ? `${mins} min` : 'Now'}</span>
        <span class="b-live">${live ? trainIcon(0) : ''}</span>
      </li>`;
    }
    // Finished here (or not on this board): say where it came from.
    const from = h.origin ? shortName(h.origin) : null;
    const name = h.finished ? (from ? `From ${from}` : 'Arrived') : h.destination ? shortName(h.destination) : 'Train';
    // Not on this station's departures (no leaving time from Irish Rail): it's here, so it's due.
    const sub = h.finished ? '<span class="j-sub">Terminates here</span>' : '';
    return `<li class="b-row here${live ? ' live' : ''}" data-train="${esc(h.code)}" style="--c:${lineCol}" ${attrs} aria-label="${esc(h.finished ? `${name}. Terminates here` : `${name}, due to leave`)}">
      <span class="b-time">${h.finished ? 'Here' : 'Due'}</span>
      <span class="b-bar" aria-hidden="true"></span>
      <span class="b-dest"><span class="b-dest-name">${esc(name)}</span>${sub}</span>
      <span class="b-due">${h.finished ? '' : 'Now'}</span>
      <span class="b-live">${live ? trainIcon(0) : ''}</span>
    </li>`;
  }

  // Keep "due in" fresh between fetches.
  // (Not while the "Going to…" list is open: redrawing would close it.)
  setInterval(() => { if (stationId && !picking && (destId ? typeof journey === 'object' : typeof board === 'object')) render(); }, 15_000);

  return {
    open, close, setDestination,
    /** Start fetching a station's board before it's opened: called as a finger touches it (or a mouse is over it). */
    prefetch(id: string) { void fetchBoard(id, 10_000).catch(() => {}); },
    /** New train positions: redraw (not while choosing a destination, which would close the list). */
    refresh() { if (stationId && !picking && (destId ? typeof journey === 'object' : typeof board === 'object')) render(); },
    get selected() { return stationId; },
    /** Waiting for the user to choose where they're going (a tap on the map picks it). */
    get picking() { return picking && !!stationId; },
  };
}
