// The peer-first wait budget: arithmetic on values the loader has already read
// from the player and its fragment. Every read of a media or fragment getter
// stays with the caller, in its original order; these functions only combine
// the values. They are pure so that the Rust core can match them on shared
// vectors.

/** The rounded sample at `fraction` of the sorted values, or null when empty. */
export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]);
}

/**
 * Time to keep for an origin recovery: the configured reserve, or the
 * measured p90 whole-object origin time with a 25% and 100 ms margin when
 * that is longer. A missing measurement counts as zero.
 */
export function originRecoveryReserveMs(reserveMs, originP90) {
  return Math.max(reserveMs, (originP90 || 0) * 1.25 + 100);
}

/** A fragment or part duration in milliseconds, or null when it is unusable. */
export function durationMsOf(duration) {
  return Number.isFinite(duration) && duration > 0 && Number.isFinite(duration * 1_000) ? duration * 1_000 : null;
}

/**
 * sustainablePeerWait: the duration less measured origin recovery (p90 with a
 * 25% and 100 ms margin). Missing timing or geometry, or no spare duration,
 * gives zero, so HTTP starts immediately.
 */
export function sustainableWait(durationMs, originP90) {
  const originRecoveryMs = originP90 === null ? null : originP90 * 1.25 + 100;
  const sustainableMs = durationMs === null || originRecoveryMs === null ? 0 : Math.max(0, durationMs - originRecoveryMs);
  return { originRecoveryMs, sustainableMs };
}

/**
 * The wait when playback holds a buffered range: the playable time ahead less
 * the origin reserve, capped by the configured fallback and by the
 * sustainable wait (Infinity when that option is off).
 */
export function bufferedPeerBudget({ playableEnd, currentTime, originReserveMs, originFallbackMs, sustainableMs }) {
  const uncappedMs = Math.max(0, (playableEnd - currentTime) * 1000 - originReserveMs);
  return { uncappedMs, budgetMs: Math.min(originFallbackMs, uncappedMs, sustainableMs) };
}

/** The wait with no media element: the configured fallback, capped by the sustainable wait. */
export function unattachedPeerBudget(originFallbackMs, sustainableMs) {
  return Math.min(originFallbackMs, sustainableMs);
}
