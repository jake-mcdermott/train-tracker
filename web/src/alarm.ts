import { api, BASE } from './base.ts';

/**
 * Train alarms, browser side: permission, the push subscription, and which
 * alarms this browser has set (so the bell shows filled). Normally the server
 * does the watching and sends push notifications (sw.js shows them). Where push
 * isn't available (Brave with Google push off, iPhone outside the Home Screen
 * app, notifications refused), the alarm is "local": this page watches the
 * train itself while it's open (localAlarm.ts).
 */

export interface SetAlarm {
  id: string;
  station: string;
  stationName: string;
  /** Watched by this page, not the server. */
  local?: boolean;
  /** Local alarms: last stage alerted (index into STAGES); undefined until first checked. */
  last?: number;
  /** When the train is due to leave its first station (ms): set before it started, it isn't "missing" until then. */
  starts?: number;
}

const KEY = 'tt-alarms';
type Saved = Record<string, SetAlarm & { at: number }>;

// Read once, then kept in memory (the map asks on every frame).
let cache: Saved | null = null;
const listeners = new Set<() => void>();
function load(): Saved {
  if (!cache) {
    try { cache = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Saved; } catch { cache = {}; }
  }
  return { ...cache };
}
function save(all: Saved) {
  // Alarms only last a journey: forget any older than a day.
  for (const [k, v] of Object.entries(all)) if (Date.now() - v.at > 86400_000) delete all[k];
  cache = all;
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* private mode: it just won't be remembered */ }
  for (const f of listeners) f();
}
/** Called whenever an alarm is set, moved or cleared. */
export function onAlarmsChange(f: () => void) { listeners.add(f); }

/** Alarms on trains that are still running, soonest set first. */
export function activeAlarms(isRunning: (code: string, date: string) => boolean): (SetAlarm & { code: string; date: string })[] {
  return Object.entries(load())
    .map(([k, a]) => { const [date, code] = k.split('|') as [string, string]; return { ...a, code, date }; })
    .filter((a) => isRunning(a.code, a.date))
    .sort((a, b) => b.at - a.at);
}

/** Stations with an alarm on a train that's still running (for the bell on the map). */
export function alarmedStations(isRunning: (code: string, date: string) => boolean): Set<string> {
  const out = new Set<string>();
  for (const [k, a] of Object.entries(load())) {
    const [date, code] = k.split('|') as [string, string];
    if (isRunning(code, date)) out.add(a.station);
  }
  return out;
}

// The service worker says when an alarm has done its last notification (left / arrived at the end).
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    const m = e.data as { type?: string; alarm?: string } | null;
    if (m?.type !== 'alarm-done' || !m.alarm) return;
    const all = load();
    for (const [k, a] of Object.entries(all)) if (a.id === m.alarm) delete all[k];
    save(all);
  });
}
const keyOf = (code: string, date: string) => `${date}|${code}`;

/** Every alarm this browser has set, with its train. */
export function allAlarms(): (SetAlarm & { code: string; date: string; at: number })[] {
  return Object.entries(load())
    .map(([k, a]) => { const [date, code] = k.split('|') as [string, string]; return { ...a, code, date }; });
}

/** Take an alarm's notification off the screen (it's finished or been removed). */
export async function closeNotifications(id: string) {
  try {
    const sw = navigator.serviceWorker;
    const reg = sw && ((await sw.getRegistration()) ?? (await sw.getRegistration(BASE)));
    for (const n of (await reg?.getNotifications({ tag: `alarm-${id}` })) ?? []) n.close();
  } catch { /* nothing to close */ }
}
export function updateAlarm(code: string, date: string, patch: Partial<SetAlarm>) {
  const all = load();
  const a = all[keyOf(code, date)];
  if (!a) return;
  all[keyOf(code, date)] = { ...a, ...patch };
  save(all);
}

export function alarmFor(code: string, date: string): SetAlarm | null {
  return load()[keyOf(code, date)] ?? null;
}
export function forgetAlarm(code: string, date: string) {
  const all = load();
  delete all[keyOf(code, date)];
  save(all);
}

/** Why an alarm couldn't be set, in words for the person. */
export class AlarmError extends Error {}

const isIos = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
const isBrave = () => !!(navigator as Navigator & { brave?: unknown }).brave;

const fromB64u = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const toB64u = (buf: ArrayBuffer | null) =>
  buf ? btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : '';

/**
 * The service worker to subscribe with. Push only needs one that's running, not
 * one in charge of this page, so the /trains/-scoped one will do if the wider
 * /trains one couldn't be registered. Registers one if there's none yet, and
 * waits (a little) for it to start.
 */
async function workerRegistration(): Promise<ServiceWorkerRegistration> {
  const sw = navigator.serviceWorker;
  let reg = (await sw.getRegistration()) ?? (await sw.getRegistration(BASE));
  if (!reg) {
    reg = await sw.register(`${BASE}sw.js`, { scope: BASE.replace(/\/$/, '') })
      .catch(() => sw.register(`${BASE}sw.js`, { scope: BASE }))
      .catch(() => undefined);
  }
  if (!reg) throw new AlarmError('');
  if (reg.active) return reg;
  const starting = reg.installing ?? reg.waiting;
  const ok = await new Promise<boolean>((done) => {
    const t = setTimeout(() => done(!!reg!.active), 8000);
    starting?.addEventListener('statechange', () => { if (reg!.active) { clearTimeout(t); done(true); } });
  });
  if (!ok) throw new AlarmError('');
  return reg;
}

/** Ask for permission (if needed) and get this browser's push subscription. */
async function subscription(): Promise<PushSubscriptionJSON> {
  // Ask first (where the browser can show notifications at all): even without push, the page can show them while it's open.
  const permission = !('Notification' in window) ? 'denied'
    : Notification.permission === 'default' ? await Notification.requestPermission().catch(() => 'denied' as const) : Notification.permission;
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new AlarmError(isIos() && !isStandalone()
      ? 'Add to Home Screen for lock-screen alerts.'
      : '');
  }
  if (permission !== 'granted') {
    throw new AlarmError('Notifications are blocked for this site.');
  }
  const reg = await workerRegistration();
  const res = await fetch(api('push/key'));
  if (!res.ok) throw new AlarmError('');
  const { publicKey } = (await res.json()) as { publicKey: string };
  let sub = await reg.pushManager.getSubscription();
  // Subscribed with an older server key (before the keys were set): start again.
  if (sub && toB64u(sub.options.applicationServerKey) !== publicKey) { await sub.unsubscribe().catch(() => {}); sub = null; }
  if (!sub) {
    try {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64u(publicKey) });
    } catch {
      throw new AlarmError(isBrave()
        ? 'For lock-screen alerts: Brave Settings › Privacy › "Use Google services for push messaging".'
        : '');
    }
  }
  return sub.toJSON();
}

/**
 * Set (or move) the alarm for a train. Background push if this browser can;
 * otherwise a local alarm, with a tip on how to get background alerts.
 * Throws only when the server says no (doesn't stop there, already there).
 */
export async function setAlarm(code: string, date: string, station: string, stationName: string, starts?: number):
  Promise<SetAlarm & { mins: number | null; tip: string | null }> {
  let tip: string | null = null;
  const sub = await subscription().catch((err: unknown) => {
    tip = err instanceof AlarmError && err.message ? err.message : null;
    return null;
  });
  if (sub) {
    const res = await fetch(api('alarms'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub, train: code, date, station }),
    }).catch(() => null);
    const body = (await res?.json().catch(() => ({})) ?? {}) as { id?: string; stationName?: string; mins?: number | null; error?: string };
    // The server's own "no" (doesn't stop there, already there, not running) is final; anything else falls back to local.
    if (res && (res.status === 409 || res.status === 404)) throw new AlarmError(body.error ?? "Couldn't set the alert. Try again.");
    if (res?.ok && body.id) {
      // (The server replaces this browser's earlier alarm on the same train itself.)
      const set: SetAlarm = { id: body.id, station, stationName: body.stationName ?? stationName, ...(starts ? { starts } : {}) };
      const all = load();
      all[keyOf(code, date)] = { ...set, at: Date.now() };
      save(all);
      return { ...set, mins: body.mins ?? null, tip: null };
    }
    tip = null;
  }
  // Local: this page watches the train while it's open.
  const old = alarmFor(code, date);
  if (old && !old.local) void fetch(api(`alarms/${encodeURIComponent(old.id)}`), { method: 'DELETE' }).catch(() => {});
  const set: SetAlarm = { id: `local-${Math.random().toString(36).slice(2, 10)}`, station, stationName, local: true, ...(starts ? { starts } : {}) };
  const all = load();
  all[keyOf(code, date)] = { ...set, at: Date.now() };
  save(all);
  return { ...set, mins: null, tip };
}

/**
 * Alerts switched off (shared/src/features.ts): take down any this browser set
 * before, everywhere (here, on the server, and their notifications), so no
 * bell or banner is left over and nothing more arrives.
 */
export function retireAlarms() {
  for (const a of allAlarms()) void clearAlarm(a.code, a.date);
}

/** Remove an alarm everywhere: this browser, the server, and its notification. */
export async function clearAlarm(code: string, date: string) {
  const a = alarmFor(code, date);
  forgetAlarm(code, date);
  if (a) void closeNotifications(a.id);
  if (a && !a.local) await fetch(api(`alarms/${encodeURIComponent(a.id)}`), { method: 'DELETE' }).catch(() => {});
}
