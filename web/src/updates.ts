import type { Network, ServiceUpdate, ServiceUpdatesResponse } from '@tt/shared';
import { api } from './base.ts';
import { esc, shortName } from './format.ts';
import { attachSheet } from './sheet.ts';
import { CLOSE_ICON } from './glyphs.ts';

/**
 * Irish Rail's service updates on the map, kept out of the way until there's
 * something to say:
 *  - a megaphone button in the header, beside the light/dark switch, with a dot when there's an
 *    update from the last couple of hours you haven't opened yet;
 *  - it opens a panel (like a station's) listing them, newest first, each
 *    linking to the original;
 *  - recent ones that name a station show on that station's board (forStation),
 *    where people look when they're checking their train.
 * Fetched from /api/updates (the server gathers them; see server/src/serviceUpdates.ts).
 */

/** The button's dot: an unseen update this recent. */
const FRESH_MS = 2 * 3600_000;
/** A station's board shows updates naming it from this far back. */
const BOARD_MS = 6 * 3600_000;
const REFRESH_MS = 2 * 60_000;
const SEEN_KEY = 'tt-updates-seen';

const MEGAPHONE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11v2a1 1 0 0 0 1 1h2l5 4V6L6 10H4a1 1 0 0 0-1 1z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
export const UPDATES_ICON = MEGAPHONE;

/** "just now", "6 min ago", "2 h ago", "Tue 18:20". */
export function ago(iso: string, now = Date.now()): string {
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.floor(m / 60)} h ago`;
  return new Intl.DateTimeFormat('en-IE', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Dublin' }).format(new Date(iso));
}

const where = (u: ServiceUpdate) => (u.source === 'x' ? 'View on X' : 'Read on irishrail.ie');
/**
 * Who posted it, where it's worth saying: "@IrishRail" for X posts (X asks for
 * the account to be shown), nothing for irishrail.ie's own notices (the panel
 * is all Irish Rail's anyway).
 */
const byline = (u: ServiceUpdate) => (u.source === 'x' ? `${esc(u.author)} · ` : '');

export interface UpdatesDeps {
  root: HTMLElement;
  /** The button with the map's controls that opens the list. */
  button: HTMLElement;
  net: Network;
  lineColour(id: string): string;
  /** The panel is opening: close the others. */
  onOpen(): void;
  /** Open a station's board (from a station named in an update). */
  openStation(id: string): void;
  /** New updates arrived (so open boards can show them). */
  onChange(): void;
}

export function createUpdates(d: UpdatesDeps) {
  let updates: ServiceUpdate[] = [];
  let isOpen = false;
  let loaded = false;

  d.root.innerHTML = `
    <button class="close" aria-label="Close">${CLOSE_ICON}</button>
    <header class="b-head u-head"><h2 class="u-title">${MEGAPHONE}<span>Service updates</span></h2></header>
    <div class="b-list u-list"></div>
    <p class="u-more"><a href="/irish-rail-status">The Missing Irish Rail Status Page</a></p>`;
  const list = d.root.querySelector<HTMLElement>('.u-list')!;
  const sheet = attachSheet(d.root, () => close());
  d.root.querySelector('.close')!.addEventListener('click', () => close());
  list.addEventListener('click', (e) => {
    const st = (e.target as Element).closest<HTMLElement>('[data-station]')?.dataset.station;
    if (st) { close(); d.openStation(st); }
  });

  d.button.addEventListener('click', () => (isOpen ? close() : open()));

  const seen = () => { try { return localStorage.getItem(SEEN_KEY); } catch { return null; } };
  /** The dot: the newest update is recent and hasn't been opened. */
  function renderButton() {
    const u = updates[0];
    const fresh = !!u && Date.now() - Date.parse(u.at) < FRESH_MS && u.id !== seen();
    d.button.classList.toggle('fresh', fresh);
    d.button.setAttribute('aria-label', fresh ? `Service updates: new from Irish Rail, ${ago(u!.at)}` : 'Service updates');
  }

  function itemHtml(u: ServiceUpdate): string {
    const lines = u.lines.map((id) => {
      const l = d.net.lines.find((x) => x.id === id);
      return l ? `<span class="u-line" style="--c:${d.lineColour(id)}">${esc(l.name)}</span>` : '';
    }).join('');
    const stations = u.stations.slice(0, 6).map((id) => {
      const n = d.net.nodes[id];
      const name = n && n.kind === 'station' ? shortName((n.label ?? n.apiName).replace(/\n/g, ' ')) : id;
      return `<button class="u-station" type="button" data-station="${esc(id)}">${esc(name)}</button>`;
    }).join('');
    return `<li class="u-item">
      <p class="u-meta">${u.source === 'x' ? `<b>${esc(u.author)}</b> · ` : ''}<time datetime="${esc(u.at)}">${esc(ago(u.at))}</time></p>
      ${u.title ? `<p class="u-item-title">${esc(u.title)}</p>` : ''}
      ${u.text ? `<p class="u-text">${esc(u.text)}</p>` : ''}
      ${lines || stations ? `<p class="u-tags">${lines}${stations}</p>` : ''}
      <a class="u-link" href="${esc(u.url)}" target="_blank" rel="noopener noreferrer">${where(u)}</a>
    </li>`;
  }

  function renderList() {
    if (!isOpen) return;
    if (!loaded) { list.innerHTML = '<p class="b-empty">Loading updates…</p>'; return; }
    const note = '';
    list.innerHTML = updates.length
      ? `${note}<ol class="u-items">${updates.map(itemHtml).join('')}</ol>`
      : `${note}<p class="b-empty">No updates from Irish Rail in the last few days.</p>`;
  }

  async function load() {
    try {
      const res = await fetch(api('updates'), { cache: 'no-store' });
      if (!res.ok) return;
      const body = (await res.json()) as ServiceUpdatesResponse;
      const changed = body.updates.map((u) => u.id).join() !== updates.map((u) => u.id).join();
      updates = body.updates;
      loaded = true;
      if (isOpen) markSeen();
      renderButton();
      renderList();
      if (changed) d.onChange();
    } catch { /* offline: keep what we have */ }
  }

  function markSeen() {
    try { if (updates[0]) localStorage.setItem(SEEN_KEY, updates[0].id); } catch { /* private mode */ }
  }
  function open() {
    d.onOpen();
    isOpen = true;
    markSeen();
    renderButton();
    renderList();
    d.button.setAttribute('aria-pressed', 'true');
    sheet.show();
  }
  function close() {
    if (!isOpen) return;
    isOpen = false;
    d.button.setAttribute('aria-pressed', 'false');
    sheet.hide();
  }

  /** Recent updates naming a station, for its board: a short notice each. */
  function forStation(id: string): string {
    const now = Date.now();
    const mine = updates.filter((u) => u.stations.includes(id) && now - Date.parse(u.at) < BOARD_MS).slice(0, 2);
    return mine.map((u) => `<div class="u-notice">${MEGAPHONE}<p><b>${esc(u.title ?? u.text)}</b><span>${byline(u)}${esc(ago(u.at))} · <a href="${esc(u.url)}" target="_blank" rel="noopener noreferrer">${where(u)}</a></span></p></div>`).join('');
  }

  void load();
  window.setInterval(() => void load(), REFRESH_MS);
  // Keep "6 min ago" honest between fetches.
  window.setInterval(() => { renderButton(); renderList(); }, 60_000);

  return { open, close, forStation, get isOpen() { return isOpen; } };
}
