/**
 * Ordering the "Going to…" list: direct trains and journeys with a change in
 * one list, by when they leave, without any that leave earlier but get you
 * there later than another (or leave at the same time and arrive later).
 */
export interface TripTimes {
  /** Leaves the first station (ms). */
  leaves: number;
  /** Reaches the last station (ms); null if unknown (never dropped, never drops another). */
  arrives: number | null;
  /** Needs a change of train. */
  change: boolean;
}

/** Whether `b` is at least as good as `a` all round, and better somewhere. */
function beats(b: TripTimes, a: TripTimes): boolean {
  if (a.arrives == null || b.arrives == null) return false;
  if (b.leaves < a.leaves || b.arrives > a.arrives) return false;
  if (b.leaves > a.leaves || b.arrives < a.arrives) return true;
  // Same times: the direct train wins over a change.
  return a.change && !b.change;
}

/**
 * The trips worth showing, soonest first. With `showChanges` off, direct
 * trains only. Arrivals increase down the list (where known).
 */
export function bestTrips<T extends TripTimes>(trips: T[], showChanges = true): T[] {
  const pool = showChanges ? trips : trips.filter((t) => !t.change);
  const kept = pool.filter((a, i) => !pool.some((b, j) => j !== i && (beats(b, a)
    // Exact duplicates (same times, both direct or both changes): keep the first.
    || (j < i && b.leaves === a.leaves && b.arrives === a.arrives && b.change === a.change))));
  return kept.sort((a, b) => a.leaves - b.leaves || (a.arrives ?? Infinity) - (b.arrives ?? Infinity) || Number(a.change) - Number(b.change));
}
