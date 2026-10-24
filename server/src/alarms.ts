import { randomBytes } from 'node:crypto';
import type { StopTime, Train } from '@tt/shared';
import type { PushResult, PushSubscriptionJson } from './push.ts';

/**
 * Train alarms: "tell me about the 17:24 at Tara Street". The server watches
 * the train and pushes a notification at 20, 15, 10 and 5 minutes out, when
 * it's due, when it arrives and when it leaves. Kept in memory: a deploy
 * clears them (they only last one journey anyway).
 */

export const STAGES = ['20', '15', '10', '5', 'due', 'arrived', 'left'] as const;
export type Stage = (typeof STAGES)[number];
const MINUTES: Partial<Record<Stage, number>> = { '20': 20, '15': 15, '10': 10, '5': 5, due: 1 };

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

/** What the train did last, in a few words. */
export function eventOf(train: Train | undefined): string | null {
  const a = train?.activity;
  if (!a) return null;
  if (a.kind === 'departed') return `Left ${a.from}`;
  if (a.kind === 'arrived') return `At ${a.at}`;
  if (a.kind === 'passed') return `Passed ${a.at}`;
  if (a.kind === 'expected') return `Waiting at ${a.at}`;
  return null;
}

export interface Notice { stage: Stage | 'live'; title: string; body: string }

const dublinClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const clock = (iso: string | null | undefined) => (iso ? dublinClock.format(new Date(iso)) : '');

/** Where the train is in relation to the alarm's station right now. */
export function stageNow(stop: StopTime, train: Train | undefined, stationId: string, nowMs: number, stops: StopTime[] = []):
  { index: number; mins: number | null } {
  const pos = train?.position;
  const isEnd = stop.kind === 'destination';
  // Left: Irish Rail says so, the train has just set off from here, or it has already reached a later stop.
  const beyond = stops.some((s) => s.order > stop.order && (s.actualArrival || s.actualDeparture));
  const left = !isEnd && (!!stop.actualDeparture || beyond || (!!pos?.moving && pos.fromId === stationId));
  if (left) return { index: STAGES.indexOf('left'), mins: null };
  const arrived = !!stop.actualArrival
    || (!!pos && !pos.moving && pos.fromId === stationId && (train!.activity.kind === 'arrived' || train!.activity.kind === 'terminated'));
  if (arrived) return { index: STAGES.indexOf('arrived'), mins: null };
  const at = stop.expectedArrival ?? stop.scheduledArrival ?? stop.expectedDeparture ?? stop.scheduledDeparture;
  if (!at) return { index: -1, mins: null };
  const mins = (Date.parse(at) - nowMs) / 60_000;
  // The furthest-along countdown stage it has reached (5 beats 10 beats 15…).
  let index = -1;
  STAGES.forEach((s, i) => { const m = MINUTES[s]; if (m != null && mins <= m) index = i; });
  return { index, mins };
}

/** The words of one notification. */
export function noticeFor(stage: Stage, stop: StopTime, train: Train | undefined, stationName: string, mins: number | null): Notice {
  const dest = train?.destination ?? '';
  const what = train ? `The ${train.originTime ?? ''} to ${dest}`.replace('The  to', 'The train to') : 'Your train';
  const late = train?.lateMins != null && train.lateMins > 1 ? ` · ${train.lateMins} min late` : '';
  const at = stop.expectedArrival ?? stop.scheduledArrival ?? stop.expectedDeparture ?? stop.scheduledDeparture;
  const dep = stop.expectedDeparture ?? stop.scheduledDeparture;
  switch (stage) {
    case 'due': return { stage, title: `Due at ${stationName} now`, body: `${what}${late}` };
    case 'arrived': return {
      stage,
      title: stop.kind === 'destination' ? `Arrived at ${stationName}` : `At ${stationName} now`,
      body: stop.kind === 'destination' ? `${what}. This is where it ends.` : `${what}${dep ? `, leaving ${clock(dep)}` : ''}${late}`,
    };
    case 'left': return { stage, title: `Left ${stationName}`, body: `${what}${late}` };
    default: {
      const m = Math.max(1, Math.round(mins ?? Number(stage)));
      const ev = eventOf(train);
      return { stage, title: `${stationName} in ${m} min`, body: `${ev ? `${ev} · ` : ''}due ${clock(at)}${late}\n${what}` };
    }
  }
}

/** The quiet in-between update: how far off it is now, and what it just did. */
export function liveNotice(stop: StopTime, train: Train | undefined, stationName: string, mins: number | null): Notice {
  const at = stop.expectedArrival ?? stop.scheduledArrival ?? stop.expectedDeparture ?? stop.scheduledDeparture;
  const late = train?.lateMins != null && train.lateMins > 1 ? ` · ${train.lateMins} min late` : '';
  const what = train ? `The ${train.originTime ?? ''} to ${train.destination ?? ''}`.replace('The  to', 'The train to') : 'Your train';
  const ev = eventOf(train);
  const m = mins == null ? null : Math.round(mins);
  return {
    stage: 'live',
    title: m == null ? `Alarm: ${stationName}` : m >= 1 ? `${stationName} in ${m} min` : `Due at ${stationName} now`,
    body: `${ev ? `${ev} · ` : ''}${at ? `due ${clock(at)}` : ''}${late}\n${what}`,
  };
}

/** Alarms are dropped this long after being set, whatever happens. */
const MAX_AGE_MS = 8 * 3600_000;
/** …or once the train has been missing from the feed this long. */
const MISSING_MS = 20 * 60_000;
const MAX_ALARMS = 3000;
const MAX_PER_DEVICE = 5;

export class Alarms {
  private alarms = new Map<string, Alarm>();
  private running = false;

  constructor(
    private send: (sub: PushSubscriptionJson, message: object, topic: string) => Promise<PushResult>,
    private stopsOf: (code: string, date: string) => Promise<StopTime[] | null>,
    private trainOf: (code: string, date: string) => Train | undefined,
  ) {}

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
    if (state.index >= STAGES.indexOf('arrived')) return { ok: false, error: 'That train has already got there.' };
    for (const a of this.alarms.values()) if (a.sub.endpoint === sub.endpoint && a.code === code && a.date === date) this.alarms.delete(a.id);
    const mine = [...this.alarms.values()].filter((a) => a.sub.endpoint === sub.endpoint);
    if (mine.length >= MAX_PER_DEVICE) this.alarms.delete(mine.sort((a, b) => a.created - b.created)[0]!.id);
    if (this.alarms.size >= MAX_ALARMS) return { ok: false, error: 'Too many alarms right now. Try again later.' };
    const train = this.trainOf(code, date);
    const alarm: Alarm = {
      id: randomBytes(12).toString('base64url'), sub, code, date, stationId, stationName, last: state.index, created: nowMs, seen: nowMs,
      live: liveUpdates(sub.endpoint), lastEvent: eventOf(train),
    };
    this.alarms.set(alarm.id, alarm);
    // Put the notification up straight away, so it's on the lock screen from the start.
    if (alarm.live) void this.push(alarm, liveNotice(stop, train, stationName, state.mins), true, false).catch(() => {});
    return { ok: true, alarm, mins: state.mins };
  }

  remove(id: string) { return this.alarms.delete(id); }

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
    if (nowMs - a.created > MAX_AGE_MS) { this.alarms.delete(a.id); return; }
    const train = this.trainOf(a.code, a.date);
    if (train) a.seen = nowMs;
    else if (nowMs - a.seen > MISSING_MS) { this.alarms.delete(a.id); return; }
    const stops = await this.stopsOf(a.code, a.date).catch(() => null);
    const stop = stops?.find((s) => s.nodeId === a.stationId && s.kind !== 'timing' && s.kind !== 'origin');
    if (!stop) return;
    const state = stageNow(stop, train, a.stationId, nowMs, stops!);
    const event = eventOf(train);
    if (state.index > a.last) {
      // A stage: a notification that buzzes.
      const stage = STAGES[state.index]!;
      a.last = state.index;
      a.lastEvent = event;
      const finished = stage === 'left' || (stage === 'arrived' && stop.kind === 'destination');
      await this.push(a, noticeFor(stage, stop, train, a.stationName, state.mins), false, finished);
      if (finished) this.alarms.delete(a.id);
    } else if (a.live && event && event !== a.lastEvent && state.index < STAGES.indexOf('arrived')) {
      // It moved on (left or reached a stop on the way): update the same notification quietly.
      a.lastEvent = event;
      await this.push(a, liveNotice(stop, train, a.stationName, state.mins), true, false);
    }
  }

  private async push(a: Alarm, notice: Notice, quiet: boolean, done: boolean) {
    const result = await this.send(a.sub, { ...notice, quiet, alarm: a.id, train: a.code, station: a.stationId, done }, a.id);
    if (result === 'gone') this.alarms.delete(a.id);
  }
}
