/**
 * Shareable links: the open train or station lives in the URL as
 * `?train=E857` or `?station=TARA` (query, not path, so it works wherever the
 * site is hosted, e.g. under jake.ie/trains, with no server routing).
 */
export type ShareKind = 'train' | 'station';

/**
 * Back closes what's open. Opening a train or station adds one history entry
 * (switching between them just updates it), so the phone's back button or
 * gesture closes the panel instead of leaving the site. Closing it any other
 * way (✕, tapping the map) steps back off that entry, so history doesn't fill
 * up with old panels.
 */
const OPEN = 'tt-open';
let popping = false;
let isOpen: () => boolean = () => false;
let backTimer: number | undefined;

/** `close` runs when Back is pressed with something open; `open` says whether anything is. */
export function handleBack(close: () => void, open: () => boolean) {
  isOpen = open;
  window.addEventListener('popstate', () => {
    clearTimeout(backTimer);
    popping = true;
    try { close(); } finally { popping = false; }
  });
}

/** Reflect what's open in the address bar. */
export function setShareParam(kind: ShareKind, id: string | null) {
  const url = new URL(location.href);
  if (id) {
    url.searchParams.delete('train');
    url.searchParams.delete('station');
    url.searchParams.set(kind, id);
  } else {
    url.searchParams.delete(kind);
  }
  const ours = history.state?.[OPEN] === true;
  if (id && !ours) {
    history.pushState({ ...(history.state ?? {}), [OPEN]: true }, '', url);
    return;
  }
  if (url.href !== location.href) history.replaceState(history.state, '', url);
  if (!id && ours && !popping) {
    // Closed by hand: once this turn settles (it may be a switch to another
    // panel, which reopens straight away), step back off our entry.
    clearTimeout(backTimer);
    backTimer = window.setTimeout(() => { if (!isOpen() && history.state?.[OPEN] === true) history.back(); }, 0);
  }
}

export function readShare(): { train: string | null; station: string | null } {
  const q = new URLSearchParams(location.search);
  return { train: q.get('train')?.toUpperCase() ?? null, station: q.get('station')?.toUpperCase() ?? null };
}

/** Phone: the system share sheet. Desktop: copy the link and say so. */
export async function shareCurrent(title: string) {
  const url = location.href;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches;
  if (coarse && navigator.share) {
    try { await navigator.share({ title, url }); } catch { /* dismissed */ }
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied');
  } catch {
    toast(url, 6000); // no clipboard access: show it so it can be copied by hand
  }
}

let toastEl: HTMLElement | null = null;
let toastTimer: number | undefined;
/** A small message at the bottom of the screen. */
export function toast(text: string, ms = 2200) {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.className = 'toast';
    toastEl.setAttribute('role', 'status');
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl?.classList.remove('show'), ms);
}

export const SHARE_ICON =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="M7.5 7.5 12 3l4.5 4.5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>';
