import { randomBytes } from 'node:crypto';
import { eventOf, liveNotice, noticeFor, stageNow, STAGES, type Notice, type StopTime, type Train } from '@tt/shared';
import type { AlarmStore } from './alarmStore.ts';

export { eventOf, liveNotice, noticeFor, stageNow, STAGES } from '@tt/shared';
import type { PushResult, PushSubscriptionJson } from './push.ts';

/**
 * Train alarms: "tell me about the 17:24 at Tara Street". The server watches
 * the train and pushes a notification at 20, 15, 10 and 5 minutes out, when
 * it's due, when it arrives and when it leaves. Saved to the database (when
 * there is one) as they change, so a deploy or restart doesn't silently drop
 * them: before, the phone kept showing its bell for an alarm the server had
 * forgotten, and nothing ever came.
 */

export interface Alarm {
  id: string;
  sub: PushSubscriptionJson;
  code: string;
  date: string;
  stationId: string;
  stationName: string;
  /** The last stage sent (index into STAGES), -1 for none. */
  last: number;
  created: number;
  /** When the train was last seen in the live feed. */
  seen: number;
  /** When it's timetabled to leave its first station (ms), for alarms set before it starts. */
  starts: number | null;
  /** Its lock-screen notification has been put up (it waits until the train is within LIVE_FROM_MINS). */
  shown: boolean;
  /** Keep one notification up to date as the train moves (not on iPhone: see `liveUpdates`). */
  live: boolean;
  /** The last thing it did that the notification said ("Left Booterstown"). */
  lastEvent: string | null;
}

/**
 * Quiet updates replace the notification in place on Android and desktop
 * (same tag, no sound). iPhones may not replace web notifications, so there
 * the quiet ones would pile up: only the stages are sent.
 */
export const liveUpdates = (endpoint: string) => !/\.push\.apple\.com\//.test(endpoint);

/** Alarms are dropped this long after being set, whatever happens. */
const MAX_AGE_MS = 8 * 3600_000;
/** …or once the train has been missing from the feed this long (counted from when it's due to start). */
const MISSING_MS = 20 * 60_000;
/** The lock-screen notification goes up once the train is this close (not hours ahead). */
const LIVE_FROM_MINS = 60;
const MAX_ALARMS = 3000;
const MAX_PER_DEVICE = 5;

export class Alarms {
  private alarms = new Map<string, Alarm>();
  private running = false;

  constructor(
    private send: (sub: PushSubscriptionJson, message: object, topic: string) => Promise<PushResult>,
    private stopsOf: (code: string, date: string) => Promise<StopTime[] | null>,
    private trainOf: (code: string, date: string) => Train | undefined,
    private store?: AlarmStore,
    nowMs = Date.now(),
  ) {
    // Back from a restart: carry on with the alarms that were set. Their trains
    // count as seen now, so one that's briefly missing while the feed warms up isn't dropped.
    for (const a of store?.all() ?? []) this.alarms.set(a.id, { ...a, seen: nowMs });
  }

  /** Forget an alarm, here and in the database. */
  private drop(id: string) {
    this.store?.delete(id);
    return this.alarms.delete(id);
  }

  /** Save an alarm's state (after it's set or a stage is sent). */
  private keep(a: Alarm) { this.store?.put(a); }

  get size() { return this.alarms.size; }

  /**
   * Set an alarm (replacing any this device already has on the same train).
   * Stages already passed are skipped silently, so a train 12 minutes away
   * says "10 min" next rather than "15 min" straight away.
   */
  async add(sub: PushSubscriptionJson, code: string, date: string, stationId: string, stationName: string, nowMs = Date.now()):
    Promise<{ ok: true; alarm: Alarm; mins: number | null } | { ok: false; error: string }> {
    const stops = await this.stopsOf(code, date);
    const stop = stops?.find((s) => s.nodeId === stationId && s.kind !== 'timing' && s.kind !== 'origin');
    if (!stop) return { ok: false, error: "That train doesn't stop there." };
    const state = stageNow(stop, this.trainOf(code, date), stationId, nowMs, stops!);
    if (state.index >= STAGES.indexOf('arrived')) return { ok: false, error: "It's already passed that stop." };
    for (const a of [...this.alarms.values()]) if (a.sub.endpoint === sub.endpoint && a.code === code && a.date === date) this.drop(a.id);
    const mine = [...this.alarms.values()].filter((a) => a.sub.endpoint === sub.endpoint);
    if (mine.length >= MAX_PER_DEVICE) this.drop(mine.sort((a, b) => a.created - b.created)[0]!.id);
    if (this.alarms.size >= MAX_ALARMS) return { ok: false, error: 'Too many alerts right now. Try again later.' };
    const train = this.trainOf(code, date);
    const first = stops![0]?.scheduledDeparture ?? stops![0]?.expectedDeparture;
    const near = state.mins == null || state.mins <= LIVE_FROM_MINS;
    const alarm: Alarm = {
      id: randomBytes(12).toString('base64url'), sub, code, date, stationId, stationName, last: state.index, created: nowMs, seen: nowMs,
      starts: first ? Date.parse(first) : null, shown: false,
      live: liveUpdates(sub.endpoint), lastEvent: eventOf(train),
    };
    this.alarms.set(alarm.id, alarm);
    this.keep(alarm);
    // Put the notification up straight away (when the train's near), so it's on the lock screen from the start.
    if (alarm.live && near) {
      alarm.shown = true;
      this.keep(alarm);
      void this.push(alarm, liveNotice(stop, train, stationName, state.mins), true, false).catch(() => {});
    }
    return { ok: true, alarm, mins: state.mins };
  }

  remove(id: string) { return this.drop(id); }

  /** Forget every alarm (alerts switched off). */
  clear() { for (const id of [...this.alarms.keys()]) this.drop(id); }

  get(id: string) { return this.alarms.get(id); }

  /** Check every alarm once (call after each poll). */
  async tick(nowMs = Date.now()) {
    if (this.running) return;
    this.running = true;
    try {
      for (const a of [...this.alarms.values()]) await this.check(a, nowMs);
    } finally {
      this.running = false;
    }
  }

  private async check(a: Alarm, nowMs: number) {
    // Set hours ahead, for a train that hasn't started: count from when it's due to start.
    const from = Math.max(a.created, a.starts ?? 0);
    if (nowMs - from > MAX_AGE_MS) { this.drop(a.id); return; }
    const train = this.trainOf(a.code, a.date);
    if (train) a.seen = nowMs;
    else if (nowMs - Math.max(a.seen, a.starts ?? 0) > MISSING_MS) { this.drop(a.id); return; }
    const stops = await this.stopsOf(a.code, a.date).catch(() => null);
    const stop = stops?.find((s) => s.nodeId === a.stationId && s.kind !== 'timing' && s.kind !== 'origin');
    if (!stop) return;
    const state = stageNow(stop, train, a.stationId, nowMs, stops!);
    const event = eventOf(train);
    if (state.index > a.last) {
      // A stage: a notification that buzzes.
      const stage = STAGES[state.index]!;
      a.last = state.index;
      a.shown = true;
      a.lastEvent = event;
      this.keep(a);
      const finished = stage === 'left' || (stage === 'arrived' && stop.kind === 'destination');
      await this.push(a, noticeFor(stage, stop, train, a.stationName, state.mins), false, finished);
      if (finished) this.drop(a.id);
    } else if (a.live && !a.shown && state.mins != null && state.mins <= LIVE_FROM_MINS) {
      // Set well ahead: now the train is getting close, put the notification up.
      a.shown = true;
      a.lastEvent = event;
      this.keep(a);
      await this.push(a, liveNotice(stop, train, a.stationName, state.mins), true, false);
    } else if (a.live && event && event !== a.lastEvent && state.index < STAGES.indexOf('arrived')) {
      // It moved on (left or reached a stop on the way): update the same notification quietly.
      a.lastEvent = event;
      this.keep(a);
      await this.push(a, liveNotice(stop, train, a.stationName, state.mins), true, false);
    }
  }

  private async push(a: Alarm, notice: Notice, quiet: boolean, done: boolean) {
    const result = await this.send(a.sub, { ...notice, quiet, alarm: a.id, train: a.code, station: a.stationId, done }, a.id);
    if (result === 'gone') this.drop(a.id);
  }
}
