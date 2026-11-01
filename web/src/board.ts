import type { BoardEntry, JourneyOption, JourneyResponse, Network, StationBoard } from '@tt/shared';
import { clock, esc, lateClass, shortName } from './format.ts';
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
  /** Whether a train is on the live map (rows for those are clickable). */
  hasTrain(code: string): boolean;
  /** Trains the map shows standing in this station right now. */
  trainsHere(stationId: string): HereTrain[];
  openTrain(code: string): void;
  onChange(stationId: string | null): void;
  /** A journey was chosen (or cleared): highlight the route between the two stations. */
  onJourney(from: string, to: string | null): void;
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
const STAR_PATH = 'M12 3.2l2.6 5.5 6 .8-4.4 4.1 1.1 5.9L12 16.6l-5.3 2.9 1.1-5.9L3.4 9.5l6-.8z';
const STAR_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true"><path d="${STAR_PATH}"/></svg>`;
const GLASS = '<svg class="j-glass" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="M12.6 12.6 17 17"/></svg>';
const INPUT_HTML = `<input class="j-input" type="text" placeholder="Going to…" aria-label="Going to" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="j-sugs"
  autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck="false" enterkeyhint="go">`;

/** "5 min", "1 h 20 min", or "Due". */
function dueIn(mins: number | null): string {
  if (mins == null) return '';
  if (mins <= 0) return 'Due';
  return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ''}`;
}
/** 90 → "90 minutes", 360 → "6 hours". */
const span = (mins: number) => (mins > 120 && mins % 60 === 0 ? `${mins / 60} hours` : `${mins} minutes`);

export function createStationBoard(d: BoardDeps) {
  let stationId: string | null = null;
  let board: StationBoard | 'loading' | 'error' = 'loading';
  let refetch: number | undefined;
  // "Going to…": a second station, and the direct trains between them.
  let destId: string | null = null;
  let picking = false;
  let journey: JourneyResponse | 'loading' | 'error' = 'loading';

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
  d.root.querySelector<HTMLButtonElement>('.share')!.onclick = () => void shareCurrent(`Jake McDermott / trains: ${d.root.querySelector('h3')?.textContent?.trim() ?? ''}`);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && stationId) close(); });
  list.addEventListener('keydown', (e) => {
    const row = (e.target as Element).closest<HTMLElement>('[data-train]');
    if (row && (e.key === 'Enter' || e.key === ' ') && d.hasTrain(row.dataset.train!)) { e.preventDefault(); d.openTrain(row.dataset.train!); }
  });
  list.addEventListener('click', (e) => {
    const row = (e.target as Element).closest<HTMLElement>('[data-train]');
    if (row && d.hasTrain(row.dataset.train!)) d.openTrain(row.dataset.train!);
  });
  head.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'goto') {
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

  // ── Search box: suggestions appear as you type ──
  // Desktop: the box sits in the panel's header and suggestions fill the list below.
  // Phone: the header shows a box-shaped button; tapping it opens a plain
  // full-screen search (box at the top, suggestions under it, above the keyboard).
  let query = '';
  let active = 0; // highlighted suggestion (arrow keys)
  let matches: { id: string; name: string }[] = [];
  let screen: HTMLElement | null = null;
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
    screen.setAttribute('aria-label', `Going to, from ${nameOf(stationId)}`);
    screen.innerHTML = `
      <div class="j-screen-bar">
        <button class="j-back" aria-label="Back"><svg viewBox="0 0 20 20" width="22" height="22" aria-hidden="true"><path d="M12.5 4 6.5 10l6 6"/></svg></button>
        <label class="j-field">
          ${GLASS}${INPUT_HTML}
        </label>
      </div>
      <p class="j-screen-from">From <b>${esc(nameOf(stationId))}</b></p>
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

  async function load() {
    if (!stationId) return;
    if (destId) { await loadJourney(); return; }
    const want = stationId;
    try {
      const res = await fetch(api(`stations/${encodeURIComponent(want)}/board`));
      if (want !== stationId) return;
      board = res.ok ? ((await res.json()) as StationBoard) : 'error';
    } catch {
      if (want === stationId) board = 'error';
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
    } catch {
      if (from === stationId && to === destId) journey = 'error';
    }
    render();
  }

  /** Show only the trains that also stop at `id` (null: back to all departures). */
  function setDestination(id: string | null) {
    if (!stationId || id === stationId) return;
    picking = false;
    // Back to half height on a phone, so the route lights up on the map above.
    closeScreen();
    (document.activeElement as HTMLElement | null)?.blur();
    sheet.peek(null);
    sheet.expand(false);
    destId = id;
    journey = 'loading';
    d.onJourney(stationId, id);
    render();
    void load();
  }

  function open(id: string) {
    if (stationId !== id) { board = 'loading'; destId = null; picking = false; sheet.peek(null); }
    stationId = id;
    showStar();
    sheet.show();
    clearInterval(refetch);
    refetch = window.setInterval(load, 30_000);
    render();
    void load();
    d.onChange(id);
  }

  function close() {
    if (!stationId) return;
    if (destId) d.onJourney(stationId, null);
    destId = null;
    picking = false;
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
        ? `<p class="j-to"><span>Going to <b>${esc(nameOf(destId))}</b></span><button class="j-clear" data-act="clear" aria-label="Show all departures">All departures</button></p>`
        : picking
          ? `<div class="j-to j-picking">
              ${TOUCH.matches
                ? `<button class="j-field j-open" data-act="search">${GLASS}<span>Going to…</span></button>`
                : `<label class="j-field">${GLASS}${INPUT_HTML}</label>`}
              <button class="j-cancel" data-act="cancel">Cancel</button>
            </div>
            <p class="j-hint">Or tap a station on the map.</p>`
          : `<p class="j-to"><button class="j-go" data-act="goto">Going to…</button></p>`}`;

    if (picking) { renderSuggestions(); return; }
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
    if (!upcoming.length) {
      list.innerHTML = `${platform}<p class="b-empty">No ${waiting.length ? 'other ' : ''}departures in the next ${board.minutes} minutes.</p>`;
      return;
    }
    list.innerHTML = `${platform}<p class="b-span">${waiting.length ? 'Leaving' : 'Departures'} in the next ${board.minutes} minutes</p><ol class="b-rows">${upcoming.map(row).join('')}</ol>`;
  }

  function renderJourney() {
    const to = nameOf(destId!);
    if (journey === 'loading') { list.innerHTML = '<p class="b-empty">Finding trains…</p>'; return; }
    if (journey === 'error') { list.innerHTML = '<p class="b-empty">Couldn\'t check trains right now. Trying again shortly.</p>'; return; }
    if (!journey.journeys.length) {
      // Different lines (Adamstown → Maynooth): there's never a direct train, so don't
      // suggest one might turn up later. Same line: it's just a quiet spell.
      const toLines = d.linesAt(destId!);
      const sameLine = d.linesAt(stationId!).some((l) => toLines.includes(l));
      list.innerHTML = sameLine
        ? `<p class="b-empty">No direct trains to ${esc(to)} in the next ${span(journey.minutes)}.</p>`
        : `<p class="b-empty">No trains go straight from ${esc(nameOf(stationId!))} to ${esc(to)}. You'll need to change trains.</p>`;
      return;
    }
    // Live times first; past what Irish Rail's live board covers, the timetable.
    const live = journey.journeys.filter((j) => !j.timetabled);
    const later = journey.journeys.filter((j) => j.timetabled);
    list.innerHTML = (live.length ? `<ol class="b-rows">${live.map(journeyRow).join('')}</ol>` : '')
      + (later.length
        ? `<p class="b-span j-later">Later, from the timetable</p><ol class="b-rows">${later.map(journeyRow).join('')}</ol>`
        : '');
  }

  function journeyRow(j: JourneyOption): string {
    const due = j.departs ? Math.round((Date.parse(j.departs) - Date.now()) / 60000) : null;
    const standing = !j.timetabled && d.trainsHere(stationId!).some((h) => h.code === j.trainCode);
    const dueText = standing ? 'At platform' : dueIn(due);
    const live = !j.timetabled && d.hasTrain(j.trainCode);
    const lineCol = colour(d.lineOfTrain(j.trainCode) ?? (/dart/i.test(j.trainType) ? 'dart' : d.linesAt(stationId!).find((l) => l !== 'dart')));
    const late = j.lateMins != null && j.lateMins > 1 ? `<span class="b-late ${lateClass(j.lateMins)}">${j.lateMins} min late</span>` : '';
    // Laid out like the normal board (time, where the train is going), with when it gets you there underneath.
    return `<li class="b-row j-row${live ? ' live' : ''}${standing ? ' here' : ''}" data-train="${esc(j.trainCode)}" style="--c:${lineCol}" ${live ? `role="button" tabindex="0" aria-label="Follow the ${esc(clock(j.departs))} to ${esc(nameOf(destId!))}"` : ''}>
      <span class="b-time">${clock(j.departs)}</span>
      <span class="b-bar" aria-hidden="true"></span>
      <span class="b-dest"><span class="b-dest-name">${esc(shortName(j.destination))}</span><span class="j-sub">${esc(nameOf(destId!))} at ${clock(j.arrives)}</span>${late}</span>
      <span class="b-due">${dueText}</span>
      <span class="b-live">${live ? trainIcon(0) : ''}</span>
    </li>`;
  }

  function row(e: BoardEntry): string {
    const sched = e.scheduledDeparture ?? e.scheduledArrival;
    const exp = e.expectedDeparture ?? e.expectedArrival;
    const shown = exp ?? sched;
    const due = shown ? Math.round((Date.parse(shown) - Date.now()) / 60000) : null;
    const dueText = dueIn(due);
    const live = d.hasTrain(e.trainCode);
    const lineCol = colour(d.lineOfTrain(e.trainCode) ?? (/dart/i.test(e.trainType) ? 'dart' : d.linesAt(stationId!).find((l) => l !== 'dart')));
    const late = e.lateMins != null && e.lateMins > 1 ? `<span class="b-late ${lateClass(e.lateMins)}">${e.lateMins} min late</span>` : '';
    // Trains already on the map carry its arrow, and open that train when clicked.
    return `<li class="b-row${live ? ' live' : ''}" data-train="${esc(e.trainCode)}" style="--c:${lineCol}" ${live ? `role="button" tabindex="0" aria-label="Follow the ${esc(clock(shown))} to ${esc(shortName(e.destination))}"` : ''}>
      <span class="b-time">${clock(shown)}</span>
      <span class="b-bar" aria-hidden="true"></span>
      <span class="b-dest"><span class="b-dest-name">${esc(shortName(e.destination))}</span>${late}</span>
      <span class="b-due">${dueText}</span>
      <span class="b-live">${live ? trainIcon(0) : ''}</span>
    </li>`;
  }

  /** A train standing here: leaving soon, or finished its journey. */
  function hereRow(h: HereTrain, e: BoardEntry | null): string {
    const lineCol = colour(d.lineOfTrain(h.code) ?? d.linesAt(stationId!).find((l) => l !== 'dart'));
    const live = d.hasTrain(h.code);
    const attrs = live ? `role="button" tabindex="0"` : '';
    if (e && !h.finished) {
      const leaves = e.expectedDeparture ?? e.scheduledDeparture;
      const mins = leaves ? Math.round((Date.parse(leaves) - Date.now()) / 60000) : null;
      const late = e.lateMins != null && e.lateMins > 1 ? `<span class="b-late ${lateClass(e.lateMins)}">${e.lateMins} min late</span>` : '';
      return `<li class="b-row here${live ? ' live' : ''}" data-train="${esc(h.code)}" style="--c:${lineCol}" ${attrs} aria-label="${esc(`At the platform: the ${clock(leaves)} to ${shortName(e.destination)}`)}">
        <span class="b-time">${clock(leaves)}</span>
        <span class="b-bar" aria-hidden="true"></span>
        <span class="b-dest"><span class="b-dest-name">${esc(shortName(e.destination))}</span><span class="j-sub">${mins != null && mins <= 0 ? 'Leaving now' : 'Waiting to leave'}</span>${late}</span>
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
    /** New train positions: redraw (not while choosing a destination, which would close the list). */
    refresh() { if (stationId && !picking && (destId ? typeof journey === 'object' : typeof board === 'object')) render(); },
    get selected() { return stationId; },
    /** Waiting for the user to choose where they're going (a tap on the map picks it). */
    get picking() { return picking && !!stationId; },
  };
}
