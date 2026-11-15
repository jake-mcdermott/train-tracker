import { noticeFor, stageNow, STAGES, type MovementsResponse, type Notice, type StopTime, type Train } from '@tt/shared';
import { api, BASE } from './base.ts';
import { allAlarms, forgetAlarm, updateAlarm, type SetAlarm } from './alarm.ts';
import { toast } from './share.ts';

/**
 * Local alarms: when push isn't available, this page watches the train itself
 * (same stages and words as the server's), while it's open. Each stage: a
 * notification if allowed, a vibration, and a message on screen.
 */

const STOPS_MAX_AGE_MS = 60_000;
const stopsCache = new Map<string, { at: number; stops: StopTime[] | null }>();

async function stopsOf(code: string, date: string): Promise<StopTime[] | null> {
  const key = `${date}|${code}`;
  const hit = stopsCache.get(key);
  if (hit && Date.now() - hit.at < STOPS_MAX_AGE_MS) return hit.stops;
  try {
    const res = await fetch(api(`trains/${encodeURIComponent(code)}/movements?date=${encodeURIComponent(date)}`));
    const stops = res.ok ? ((await res.json()) as MovementsResponse).stops : null;
    stopsCache.set(key, { at: Date.now(), stops });
    return stops;
  } catch {
    return hit?.stops ?? null;
  }
}

async function alert(n: Notice, a: SetAlarm & { code: string }) {
  navigator.vibrate?.([220, 120, 220]);
  toast(`🔔 ${n.title}${n.body ? ` · ${n.body}` : ''}`);
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const options = {
    body: n.body, tag: `alarm-${a.id}`, renotify: true, icon: `${BASE}icons/icon-192.png`,
    data: { url: `${BASE.replace(/\/$/, '')}?train=${encodeURIComponent(a.code)}` },
  } as NotificationOptions;
  try {
    const reg = 'serviceWorker' in navigator
      ? (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.getRegistration(BASE))
      : undefined;
    if (reg) await reg.showNotification(n.title, options);
    else new Notification(n.title, options);
  } catch { /* the on-screen message was shown */ }
}

let running = false;
/** An alarm whose train has dropped out of the feed is forgotten after this long. */
const GONE_MS = 20 * 60_000;
const missingSince = new Map<string, number>();

/**
 * Check every alarm once (after each poll, and on a timer):
 *  - an alarm is forgotten once its train has passed the station (or reached
 *    it, at the end of the line), or has been gone from the feed for a while,
 *    so the button, the map's bell and the banner all go;
 *  - local alarms (no push) also alert from here.
 */
export async function checkAlarms(trainOf: (code: string, date: string) => Train | undefined) {
  if (running) return;
  running = true;
  try {
    const now = Date.now();
    for (const a of allAlarms()) {
      const t = trainOf(a.code, a.date);
      // Set before the train started: it isn't missing until a while after it's due to.
      const notStarted = !t && a.starts != null && now < a.starts + GONE_MS;
      if (!t && !notStarted) {
        const since = missingSince.get(a.id) ?? now;
        missingSince.set(a.id, since);
        if (now - since > GONE_MS) forgetAlarm(a.code, a.date);
        continue;
      }
      missingSince.delete(a.id);
      // Push alarms are the server's job; nothing to tidy before the train has started.
      if (!t && !a.local) continue;
      const stops = await stopsOf(a.code, a.date);
      const stop = stops?.find((s) => s.nodeId === a.station && s.kind !== 'timing' && s.kind !== 'origin');
      if (!stops || !stop) continue;
      const state = stageNow(stop, t, a.station, now, stops);
      const stage = STAGES[state.index];
      const finished = stage === 'left' || (stage === 'arrived' && stop.kind === 'destination');
      if (!a.local) {
        // The server sends this one's notifications; just tidy up when it's over.
        if (finished) forgetAlarm(a.code, a.date);
        continue;
      }
      // First look: skip stages already passed (a train 12 min away says "10 min" next).
      if (a.last == null) { updateAlarm(a.code, a.date, { last: state.index }); continue; }
      if (state.index <= a.last || !stage) continue;
      updateAlarm(a.code, a.date, { last: state.index });
      await alert(noticeFor(stage, stop, t, a.stationName, state.mins), a);
      if (finished) forgetAlarm(a.code, a.date);
    }
  } finally {
    running = false;
  }
}
