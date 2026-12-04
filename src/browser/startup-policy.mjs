// The warm-ahead startup reservoir's arithmetic: coverage of the room target,
// when held coverage may be released, and which parsed futures are worth
// admitting. Positions and durations are seconds; times are milliseconds.
//
// Everything here is pure, so the Rust core can match it on shared vectors.
// warm-ahead.mjs keeps every host call, clock read and state change at its
// original point and passes the values in; nothing here reads a clock.

/** The final lead before the startup deadline in which held coverage releases. */
export const STARTUP_RELEASE_LEAD_MS = 3_000;

/**
 * The contiguous coverage of `target` by `intervals` (`{ start, duration }`,
 * already filtered for scope and validity): the interval that holds the
 * target, extended by each later interval that starts within a millisecond of
 * the end. Intervals are taken in a stable sort by start. `used` lists the
 * indices of the intervals in the coverage, in that order; `start` and `end`
 * are null when no interval holds the target.
 */
export function contiguousCoverage(intervals, target) {
  const order = intervals.map((_, index) => index).sort((a, b) => intervals[a].start - intervals[b].start);
  let start = null, end = null;
  const used = [];
  for (const index of order) {
    const a = intervals[index].start, z = a + intervals[index].duration;
    if (start === null) { if (a <= target && target < z) { start = a; end = z; used.push(index); } }
    else if (a <= end + 0.001 && z > end) { end = z; used.push(index); }
  }
  return { start, end, used };
}

/** Milliseconds of coverage ahead of the target. */
export const headroomMs = (coveredEnd, target) => (coveredEnd - target) * 1000;

/**
 * Whether headroom alone releases held coverage: beyond the recovery time
 * while a commit hook has yet to start (its acknowledgement starts an
 * advancing room clock), and at least the recovery time otherwise.
 */
export const headroomReleases = (headroom, recovery, hookPending) => hookPending ? headroom > recovery : headroom >= recovery;

/** An unstarted commit hook may wait only with headroom beyond all the time left. */
export const hookCanWait = (headroom, remainingMs) => headroom > remainingMs;

/**
 * Whether `now` is in the late window: the final release lead before the
 * deadline, clamped to half the startup lifetime for short parent windows.
 */
export const inLateWindow = (now, deadline, entryAt) => now >= deadline - Math.min(STARTUP_RELEASE_LEAD_MS, (deadline - entryAt) / 2);

/** Whether coverage ahead of the target is short of the recovery time. */
export const headroomShort = (coveredEnd, target, recovery) => headroomMs(coveredEnd, target) < recovery;

/**
 * A verified ahead window the advancing target can reach before the deadline:
 * it starts after the target and before the reachable end, its two futures
 * are contiguous within a millisecond, and it spans less than the recovery.
 */
export const aheadWindowExtends = ({ begin, boundary, lastStart, end, target, remainingMs, recovery }) =>
  remainingMs > 0 && begin > target && begin < target + remainingMs / 1000 &&
  Math.abs(lastStart - boundary) <= 0.001 && (end - begin) * 1000 < recovery;

/**
 * A verified candidate extends coverage when it starts at the coverage end
 * (within a millisecond) and the coverage holds the original response or at
 * least two futures.
 */
export const extensionAdmits = (candidateStart, coveredEnd, ownCovered, futuresCovered) =>
  coveredEnd !== null && (ownCovered || futuresCovered >= 2) && Math.abs(candidateStart - coveredEnd) <= 0.001;

/** A candidate ending beyond the target plus the recovery and its service time helps. */
export const candidateClearsRecovery = (start, duration, target, recovery, serviceMs) =>
  start + duration > target + (recovery + serviceMs) / 1000;

/**
 * The last parsed future reachable at room-clock speed within the remaining
 * lifetime: it starts before the reachable end and its successor does not.
 * `successorStart` is null when there is no successor.
 */
export const candidateLastReachable = (start, target, remainingMs, successorStart) => {
  const reachableEnd = target + remainingMs / 1000;
  return remainingMs > 0 && start < reachableEnd && successorStart !== null && successorStart >= reachableEnd;
};

/**
 * Service time projected from a same-origin profile (first byte and body
 * times for `profileSize` bytes) for `size` bytes, or `fallbackMs` when that
 * is not a positive finite time.
 */
export const projectedServiceMs = (ttfbMs, bodyMs, size, profileSize, fallbackMs) => {
  const projected = ttfbMs + bodyMs * size / profileSize;
  return Number.isFinite(projected) && projected > 0 ? projected : fallbackMs;
};
