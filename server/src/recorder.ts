import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StopTime, Train } from '@tt/shared';

/**
 * The arrival recorder: every train in Irish Rail's feed (the whole country,
 * not just the map) is followed while it runs. Once it has finished, its
 * stop-by-stop record (scheduled and actual times, from getTrainMovementsXML)
 * is saved to SQLite, one row per stop. The /stats page and "usually X min
 * late" are worked out from these rows.
 *
 * Raw rows are kept indefinitely (about 10,000 a day, a few hundred MB a year):
 * the page shows a rolling window, but year-on-year comparisons need the history.
 */

/** Wait this long after Irish Rail marks a train terminated, so its last actual times are in. */
export const SETTLE_MS = 3 * 60_000;
/** A train missing from the feed this long without being marked terminated is recorded as it stands. */
export const VANISHED_MS = 20 * 60_000;
/** Movements fetches for recording, at most one per this interval (on top of the map's own). */
export const FETCH_GAP_MS = 1_500;
/** Give up on a train whose movements can't be fetched after this many tries. */
const MAX_TRIES = 4;

/** Warnings that mean Irish Rail's record of the run can't be trusted for lateness. */
const UNTRUSTED = new Set(['before-schedule', 'ahead-of-timetable']);

export interface RecorderDeps {
  /** The train's stop-by-stop record, or null if Irish Rail has none (yet). `trainDate` is Irish Rail's own ("26 Oct 2026"). */
  fetchStops(code: string, trainDate: string): Promise<StopTime[] | null>;
  log?: { info(o: object, msg?: string): void; warn(o: object, msg?: string): void };
}

interface Followed {
  code: string;
  date: string;
  /** Irish Rail's TrainDate, as given ("26 Oct 2026"), for fetching its movements. */
  trainDate: string;
  service: Train['service'];
  origin: string | null;
  destination: string | null;
  originTime: string | null;
  issues: Set<string>;
  lastSeen: number;
  terminatedAt: number | null;
  tries: number;
  nextTry: number;
}

export interface RecorderStatus {
  path: string;
  journeys: number;
  stops: number;
  today: number;
  following: number;
  waiting: number;
  lastSaved: string | null;
  lastError: string | null;
}

export interface StatsRow { trains: number; onTimePct: number | null; avgLateMin: number | null; worstLateMin: number | null }
export interface RecentJourney {
  date: string; code: string; service: string; origin: string | null; destination: string | null;
  originTime: string | null; outcome: string; trusted: number; lateMin: number | null;
}
export interface StatsSummary {
  days: number;
  since: string;
  /** Journeys saved in the window. */
  recorded: number;
  /** Of those, the ones that count (trusted, with a real arrival at their last stop). */
  counted: number;
  excluded: number;
  overall: StatsRow;
  byService: (StatsRow & { service: string })[];
  /** Routes with at least 3 trains, latest on average first. */
  worstRoutes: (StatsRow & { origin: string; destination: string })[];
  /** The 25 most recently saved trains, with lateness at their last stop. */
  recent: RecentJourney[];
}

/** "26 Oct 2026" → "2026-10-26" (Irish Rail's TrainDate). */
export function isoDate(trainDate: string): string | null {
  const m = /^(\d{1,2})\s+([A-Za-z]{3})\w*\s+(\d{4})$/.exec(trainDate.trim());
  if (!m) return null;
  const mon = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2]!.toLowerCase());
  if (mon < 0) return null;
  return `${m[3]}-${String(mon + 1).padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
}

const secs = (iso: string | null) => (iso ? Math.round(Date.parse(iso) / 1000) : null);
const lateness = (actual: number | null, sched: number | null) => (actual != null && sched != null ? actual - sched : null);

export class Recorder {
  private readonly db: DatabaseSync;
  private readonly followed = new Map<string, Followed>();
  private draining = false;
  private lastSaved: string | null = null;
  private lastError: string | null = null;

  constructor(readonly path: string, private readonly deps: RecorderDeps) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS journeys (
        date        TEXT NOT NULL,     -- service date, YYYY-MM-DD (Irish Rail's TrainDate)
        code        TEXT NOT NULL,     -- train code, e.g. E812
        service     TEXT NOT NULL,     -- dart | commuter | intercity | other
        origin      TEXT,
        destination TEXT,
        origin_time TEXT,              -- HH:MM, as in the public message
        outcome     TEXT NOT NULL,     -- terminated | vanished
        issues      TEXT NOT NULL,     -- comma-separated warning kinds seen while it ran
        trusted     INTEGER NOT NULL,  -- 0 if a warning means its times can't be relied on
        stops       INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL,  -- unix seconds
        PRIMARY KEY (date, code)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS stops (
        date        TEXT NOT NULL,
        code        TEXT NOT NULL,
        seq         INTEGER NOT NULL,  -- LocationOrder
        loc_code    TEXT NOT NULL,     -- Irish Rail location code
        name        TEXT NOT NULL,
        node_id     TEXT,              -- map station id, if on the map
        kind        TEXT NOT NULL,     -- origin | stop | timing | destination
        sched_arr   INTEGER,           -- unix seconds
        sched_dep   INTEGER,
        act_arr     INTEGER,
        act_dep     INTEGER,
        arr_late    INTEGER,           -- seconds late (negative = early)
        dep_late    INTEGER,
        suspect     INTEGER NOT NULL,  -- 1 if Irish Rail gave an impossible time here (dropped)
        PRIMARY KEY (date, code, seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS stops_by_place ON stops (loc_code, sched_dep);
      CREATE INDEX IF NOT EXISTS stops_by_time ON stops (sched_arr);
      CREATE INDEX IF NOT EXISTS journeys_by_time ON journeys (recorded_at);
    `);
  }

  /** Follow every train in this poll; note the ones that have finished. */
  observe(trains: Train[], nowMs: number) {
    const seen = new Set<string>();
    for (const t of trains) {
      const date = isoDate(t.date);
      if (!date || !t.code) continue;
      const key = `${date}|${t.code}`;
      seen.add(key);
      let f = this.followed.get(key);
      if (!f) {
        // A train that was never running while we watched (only ever "expected") isn't followed yet.
        if (t.status === 'N') continue;
        if (this.isRecorded(date, t.code)) continue;
        f = {
          code: t.code, date, trainDate: t.date, service: t.service, origin: t.origin, destination: t.destination, originTime: t.originTime,
          issues: new Set(), lastSeen: nowMs, terminatedAt: null, tries: 0, nextTry: 0,
        };
        this.followed.set(key, f);
      }
      f.lastSeen = nowMs;
      f.origin ??= t.origin;
      f.destination ??= t.destination;
      f.originTime ??= t.originTime;
      for (const i of t.issues) f.issues.add(i.kind);
      if (t.status === 'T' && f.terminatedAt == null) f.terminatedAt = nowMs;
    }
    // Gone from the feed without being marked terminated: record it once it's been gone a while.
    for (const [key, f] of this.followed) {
      if (!seen.has(key) && f.terminatedAt == null && nowMs - f.lastSeen > VANISHED_MS) f.terminatedAt = -1;
    }
  }

  /** Trains ready to be recorded now. */
  due(nowMs: number): Followed[] {
    return [...this.followed.values()].filter((f) =>
      f.terminatedAt != null && f.nextTry <= nowMs && (f.terminatedAt === -1 || nowMs - f.terminatedAt >= SETTLE_MS));
  }

  /** Fetch and save every train that's due, one at a time with a gap between fetches. */
  async drain(nowMs = Date.now(), gapMs = FETCH_GAP_MS) {
    if (this.draining) return;
    this.draining = true;
    try {
      for (const f of this.due(nowMs)) {
        const key = `${f.date}|${f.code}`;
        try {
          const stops = await this.deps.fetchStops(f.code, f.trainDate);
          if (stops && stops.length) {
            this.save(f, stops, f.terminatedAt === -1 ? 'vanished' : 'terminated', Date.now());
            this.followed.delete(key);
          } else this.retry(f, key, 'no movements', nowMs);
        } catch (err) {
          this.retry(f, key, (err as Error).message, nowMs);
        }
        if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
      }
    } finally {
      this.draining = false;
    }
  }

  private retry(f: Followed, key: string, why: string, nowMs: number) {
    f.tries++;
    this.lastError = `${f.code} ${f.date}: ${why}`;
    if (f.tries >= MAX_TRIES) {
      this.deps.log?.warn({ train: f.code, date: f.date, why }, 'recorder: giving up on train');
      this.followed.delete(key);
    } else f.nextTry = nowMs + f.tries * 5 * 60_000;
  }

  private isRecorded(date: string, code: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM journeys WHERE date = ? AND code = ?').get(date, code);
  }

  /** Write one finished train: a journey row and a row per stop, together. */
  save(f: Pick<Followed, 'code' | 'date' | 'service' | 'origin' | 'destination' | 'originTime' | 'issues'>, stops: StopTime[], outcome: 'terminated' | 'vanished', nowMs: number) {
    const issues = [...f.issues].sort();
    const trusted = issues.some((i) => UNTRUSTED.has(i)) ? 0 : 1;
    const journey = this.db.prepare(`INSERT OR REPLACE INTO journeys
      (date, code, service, origin, destination, origin_time, outcome, issues, trusted, stops, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const stop = this.db.prepare(`INSERT OR REPLACE INTO stops
      (date, code, seq, loc_code, name, node_id, kind, sched_arr, sched_dep, act_arr, act_dep, arr_late, dep_late, suspect)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.db.exec('BEGIN');
    try {
      journey.run(f.date, f.code, f.service, f.origin, f.destination, f.originTime, outcome, issues.join(','), trusted, stops.length, Math.round(nowMs / 1000));
      for (const s of stops) {
        const sa = secs(s.scheduledArrival), sd = secs(s.scheduledDeparture);
        const aa = secs(s.actualArrival), ad = secs(s.actualDeparture);
        stop.run(f.date, f.code, s.order, s.code, s.name, s.nodeId, s.kind, sa, sd, aa, ad, lateness(aa, sa), lateness(ad, sd), s.suspect ? 1 : 0);
      }
      this.db.exec('COMMIT');
      this.lastSaved = new Date(nowMs).toISOString();
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  status(nowMs = Date.now()): RecorderStatus {
    const n = (sql: string, ...p: (string | number)[]) => Number((this.db.prepare(sql).get(...p) as { n: number }).n);
    const today = new Date(nowMs).toISOString().slice(0, 10);
    return {
      path: this.path,
      journeys: n('SELECT count(*) AS n FROM journeys'),
      stops: n('SELECT count(*) AS n FROM stops'),
      today: n('SELECT count(*) AS n FROM journeys WHERE date = ?', today),
      following: this.followed.size,
      waiting: this.due(nowMs).length,
      lastSaved: this.lastSaved,
      lastError: this.lastError,
    };
  }

  /**
   * Early stats over the last `days` days: punctuality at each train's final
   * stop, by Irish Rail's own definition (on time = within 5 min for DART and
   * commuter, 10 min for intercity). Only trusted journeys with a real arrival
   * time count; the rest are reported as `excluded`.
   */
  summary(days = 60, nowMs = Date.now()): StatsSummary {
    const since = new Date(nowMs - days * 86_400_000).toISOString().slice(0, 10);
    const base = `FROM journeys j JOIN stops s ON s.date = j.date AND s.code = j.code AND s.kind = 'destination'
      WHERE j.date >= ? AND j.trusted = 1 AND s.suspect = 0 AND s.arr_late IS NOT NULL`;
    const limit = `(CASE WHEN j.service = 'intercity' THEN 600 ELSE 300 END)`;
    const agg = `count(*) AS trains,
      round(100.0 * sum(s.arr_late <= ${limit}) / count(*), 1) AS onTimePct,
      round(avg(max(s.arr_late, 0)) / 60.0, 1) AS avgLateMin,
      round(max(s.arr_late) / 60.0, 0) AS worstLateMin`;
    const all = this.db.prepare(`SELECT count(*) AS n FROM journeys WHERE date >= ?`).get(since) as { n: number };
    const overall = this.db.prepare(`SELECT ${agg} ${base}`).get(since) as unknown as StatsRow;
    return {
      days,
      since,
      recorded: Number(all.n),
      counted: Number(overall.trains),
      excluded: Number(all.n) - Number(overall.trains),
      overall,
      byService: this.db.prepare(`SELECT j.service AS service, ${agg} ${base} GROUP BY j.service ORDER BY trains DESC`).all(since) as unknown as (StatsRow & { service: string })[],
      worstRoutes: this.db.prepare(`SELECT j.origin AS origin, j.destination AS destination, ${agg} ${base}
        GROUP BY j.origin, j.destination HAVING count(*) >= 3 ORDER BY avgLateMin DESC LIMIT 10`).all(since) as unknown as (StatsRow & { origin: string; destination: string })[],
      recent: this.db.prepare(`SELECT j.date AS date, j.code AS code, j.service AS service, j.origin AS origin, j.destination AS destination,
          j.origin_time AS originTime, j.outcome AS outcome, j.trusted AS trusted,
          CASE WHEN s.arr_late IS NULL THEN NULL ELSE round(s.arr_late / 60.0, 1) END AS lateMin
        FROM journeys j LEFT JOIN stops s ON s.date = j.date AND s.code = j.code AND s.kind = 'destination'
        ORDER BY j.recorded_at DESC LIMIT 25`).all() as unknown as RecentJourney[],
    };
  }

  /** For tests and future stats queries. */
  query<T>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  close() { this.db.close(); }
}
