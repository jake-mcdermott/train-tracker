import type { Train } from '@tt/shared';

/**
 * A short history of what the server made of each train, for working out why a
 * train did something odd on the map ("it vanished between Drumcondra and
 * Connolly"). Every change is kept for the last `keepMs`: Irish Rail's message,
 * the activity parsed from it, the position given to the map (or none), and the
 * warnings. Unchanged polls aren't stored, so it stays small.
 *
 * Read it at /trains/api/trace/:code.
 */
export interface TraceEntry {
  at: string;
  /** What changed it: a poll of the live feed, or newly fetched movements. */
  via: 'poll' | 'movements';
  status: string;
  said: string;
  activity: string;
  position: string;
  issues: string;
  timing: string;
}

export class TrainTrace {
  private readonly byTrain = new Map<string, TraceEntry[]>();

  constructor(private readonly keepMs = 2 * 60 * 60_000, private readonly maxPerTrain = 400) {}

  /** `held`: codes of trains missing from this poll but kept on the map for now (see hold.ts). */
  record(trains: Train[], nowMs: number, via: TraceEntry['via'], held: ReadonlySet<string> = new Set()) {
    const at = new Date(nowMs).toISOString();
    for (const t of trains) {
      const a = t.activity;
      const entry: TraceEntry = {
        at, via, status: held.has(t.code.toUpperCase()) ? 'held' : t.status,
        said: t.publicMessage.replace(/\\n/g, ' / '),
        activity: a.kind === 'departed' ? `departed ${a.from} → ${a.next}`
          : a.kind === 'arrived' || a.kind === 'passed' ? `${a.kind} ${a.at} → ${a.next}`
          : a.kind === 'expected' ? `expected at ${a.at} ${a.departureTime}`
          : a.kind === 'terminated' ? `terminated ${a.at} ${a.time}` : a.kind,
        position: t.position
          ? `${t.position.path.join('>')}${t.position.moving ? ' moving' : ' stopped'} since ${t.position.since.slice(11, 19)}`
          : 'NONE (not on the map)',
        issues: t.issues.map((i) => i.kind).join(',') || '-',
        timing: t.timing
          ? `dep ${t.timing.departedAt?.slice(11, 19) ?? '?'} arr ${(t.timing.nextExpectedArrival ?? t.timing.nextScheduledArrival)?.slice(11, 19) ?? '?'} wps ${t.timing.waypoints?.length ?? 0}`
          : '-',
      };
      const key = t.code.toUpperCase();
      const list = this.byTrain.get(key) ?? [];
      const last = list[list.length - 1];
      const same = last && last.status === entry.status && last.said === entry.said && last.activity === entry.activity &&
        last.position === entry.position && last.issues === entry.issues && last.timing === entry.timing;
      if (!same) {
        list.push(entry);
        if (list.length > this.maxPerTrain) list.shift();
        this.byTrain.set(key, list);
      }
    }
    // Trains that dropped out of Irish Rail's feed altogether: note when.
    if (via === 'poll') {
      const live = new Set(trains.map((t) => t.code.toUpperCase())); // held trains included: they're "held", not "gone"
      for (const [key, list] of this.byTrain) {
        const last = list[list.length - 1]!;
        if (!live.has(key) && last.status !== 'gone') {
          list.push({ at, via, status: 'gone', said: '', activity: '', position: 'NONE (not in the feed)', issues: '-', timing: '-' });
        }
      }
    }
    // Drop history older than keepMs.
    const cutoff = nowMs - this.keepMs;
    for (const [key, list] of this.byTrain) {
      while (list.length && Date.parse(list[0]!.at) < cutoff) list.shift();
      if (!list.length) this.byTrain.delete(key);
    }
  }

  get(code: string): TraceEntry[] {
    return this.byTrain.get(code.toUpperCase()) ?? [];
  }

  codes(): string[] {
    return [...this.byTrain.keys()].sort();
  }
}
