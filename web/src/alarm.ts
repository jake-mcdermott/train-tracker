import { api, BASE } from './base.ts';

/**
 * Train alarms, browser side: permission, the push subscription, and which
 * alarms this browser has set (so the bell shows filled). The server does the
 * watching and sends the notifications; sw.js shows them.
 */

export interface SetAlarm { id: string; station: string; stationName: string }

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
  if (!reg) throw new AlarmError("This browser wouldn't start notifications. Reload the page and try again.");
  if (reg.active) return reg;
  const starting = reg.installing ?? reg.waiting;
  const ok = await new Promise<boolean>((done) => {
    const t = setTimeout(() => done(!!reg!.active), 8000);
    starting?.addEventListener('statechange', () => { if (reg!.active) { clearTimeout(t); done(true); } });
  });
  if (!ok) throw new AlarmError("Notifications aren't ready yet. Reload the page and try once more.");
  return reg;
}

/** Ask for permission (if needed) and get this browser's push subscription. */
async function subscription(): Promise<PushSubscriptionJSON> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    throw new AlarmError(isIos() && !isStandalone()
      ? 'On iPhone, alarms need the app on your Home Screen: tap Share, then "Add to Home Screen", and set the alarm from there.'
      : "This browser can't show notifications, so alarms won't work here.");
  }
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  if (permission !== 'granted') {
    throw new AlarmError("Notifications are blocked for this site. Allow them in your browser's site settings, then try again.");
  }
  const reg = await workerRegistration();
  const res = await fetch(api('push/key'));
  if (!res.ok) throw new AlarmError("Couldn't reach the server. Try again in a moment.");
  const { publicKey } = (await res.json()) as { publicKey: string };
  let sub = await reg.pushManager.getSubscription();
  // Subscribed with an older server key (before the keys were set): start again.
  if (sub && toB64u(sub.options.applicationServerKey) !== publicKey) { await sub.unsubscribe().catch(() => {}); sub = null; }
  if (!sub) {
    try {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64u(publicKey) });
    } catch {
      throw new AlarmError(isBrave()
        ? 'Brave has push notifications switched off. Turn on Settings → Privacy and security → "Use Google services for push messaging", then try again.'
        : "This browser wouldn't set up notifications. Try again, or use Chrome, Safari or Firefox.");
    }
  }
  return sub.toJSON();
}

/** Set (or move) the alarm for a train. Returns how many minutes away the station is. */
export async function setAlarm(code: string, date: string, station: string): Promise<SetAlarm & { mins: number | null }> {
  const sub = await subscription();
  const res = await fetch(api('alarms'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: sub, train: code, date, station }),
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; stationName?: string; mins?: number | null; error?: string };
  if (!res.ok || !body.id) throw new AlarmError(body.error ?? "Couldn't set the alarm. Try again in a moment.");
  // (The server replaces this browser's earlier alarm on the same train itself.)
  const set = { id: body.id, station, stationName: body.stationName ?? station };
  const all = load();
  all[keyOf(code, date)] = { ...set, at: Date.now() };
  save(all);
  return { ...set, mins: body.mins ?? null };
}

export async function clearAlarm(code: string, date: string) {
  const a = alarmFor(code, date);
  forgetAlarm(code, date);
  if (a) await fetch(api(`alarms/${encodeURIComponent(a.id)}`), { method: 'DELETE' }).catch(() => {});
}
