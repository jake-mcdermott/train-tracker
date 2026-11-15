import { normaliseName, type Train } from '@tt/shared';

/**
 * Irish Rail's feed sometimes drops a running train for a poll or a few
 * (P405, 3 Nov: gone at 09:26:32 between North Strand Junction and Connolly,
 * back at 09:27:12 as "Arrived Dublin Connolly"). Rather than blink it off the
 * map, keep its last version for a short while: the map keeps interpolating
 * it along the same stretch, and when it reappears it carries on from there.
 *
 * Only running trains that were on the map and still have somewhere to go:
 * not terminated trains, and not ones standing at their last stop.
 */
export const HOLD_MS = 3 * 60_000;

/** Whether a train that drops out of the feed is worth holding. */
export function holdable(t: Train): boolean {
  if (t.status !== 'R' || !t.position) return false;
  const a = t.activity;
  if (a.kind === 'terminated' || a.kind === 'expected') return false;
  if (a.kind === 'arrived' && t.destination && normaliseName(a.at) === normaliseName(t.destination)) return false;
  return true;
}

export class FeedGapHold {
  private last = new Map<string, { train: Train; seenAt: number }>();

  constructor(private readonly holdMs = HOLD_MS) {}

  /**
   * This poll's trains, plus any that dropped out of the feed within the last
   * `holdMs` (their last version, unchanged). `held` names the ones added.
   */
  apply(trains: Train[], nowMs: number): { trains: Train[]; held: Set<string> } {
    const key = (t: Train) => `${t.date}|${t.code}`;
    const present = new Set(trains.map(key));
    for (const t of trains) this.last.set(key(t), { train: t, seenAt: nowMs });
    const held = new Set<string>();
    const out = [...trains];
    for (const [k, { train, seenAt }] of this.last) {
      if (present.has(k)) continue;
      if (nowMs - seenAt > this.holdMs || !holdable(train)) { this.last.delete(k); continue; }
      out.push(train);
      held.add(train.code.toUpperCase());
    }
    return { trains: out, held };
  }
}
