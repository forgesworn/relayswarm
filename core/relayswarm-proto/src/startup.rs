//! The warm-ahead startup reservoir's arithmetic: coverage of the room target,
//! when held coverage may be released, and which parsed futures are worth
//! admitting. It matches `src/browser/startup-policy.mjs` on
//! `core/vectors/startup-policy.json`, including JavaScript's comparisons with
//! NaN and its `Math.min`. Positions and durations are seconds; times are
//! milliseconds. The shell reads the player, the playlist and the clock and
//! passes the values in.

use crate::budget::js_min;
use std::cmp::Ordering;

/// The final lead before the startup deadline in which held coverage releases.
pub const STARTUP_RELEASE_LEAD_MS: f64 = 3_000.0;

/// Two positions this close (seconds) are contiguous.
const CONTIGUOUS: f64 = 0.001;

/// A held object's interval on the media timeline, in seconds.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Interval {
    pub start: f64,
    pub duration: f64,
}

/// The contiguous coverage of a target. `start` and `end` are `None` when no
/// interval holds the target; `used` lists the indices of the intervals in
/// the coverage, in coverage order.
#[derive(Clone, Debug, PartialEq)]
pub struct Coverage {
    pub start: Option<f64>,
    pub end: Option<f64>,
    pub used: Vec<usize>,
}

/// The contiguous coverage of `target` by `intervals`, which the shell has
/// already filtered for scope and validity (finite, non-negative starts and
/// positive durations): the interval that holds the target, extended by each
/// later interval that starts within a millisecond of the end. Intervals are
/// taken in a stable sort by start, as JavaScript's `sort` is.
pub fn contiguous_coverage(intervals: &[Interval], target: f64) -> Coverage {
    let mut order: Vec<usize> = (0..intervals.len()).collect();
    // JavaScript's comparator `a - b` gives NaN for incomparable starts, which
    // sort treats as equal; valid intervals never reach that.
    order.sort_by(|&a, &b| intervals[a].start.partial_cmp(&intervals[b].start).unwrap_or(Ordering::Equal));
    let (mut start, mut end) = (None, f64::NAN);
    let mut used = Vec::new();
    for index in order {
        let a = intervals[index].start;
        let z = a + intervals[index].duration;
        if start.is_none() {
            if a <= target && target < z {
                start = Some(a);
                end = z;
                used.push(index);
            }
        } else if a <= end + CONTIGUOUS && z > end {
            end = z;
            used.push(index);
        }
    }
    Coverage {
        start,
        end: start.map(|_| end),
        used,
    }
}

/// Milliseconds of coverage ahead of the target.
pub fn headroom_ms(covered_end: f64, target: f64) -> f64 {
    (covered_end - target) * 1000.0
}

/// Whether headroom alone releases held coverage: beyond the recovery time
/// while a commit hook has yet to start, and at least the recovery otherwise.
pub fn headroom_releases(headroom: f64, recovery: f64, hook_pending: bool) -> bool {
    if hook_pending {
        headroom > recovery
    } else {
        headroom >= recovery
    }
}

/// An unstarted commit hook may wait only with headroom beyond all the time left.
pub fn hook_can_wait(headroom: f64, remaining_ms: f64) -> bool {
    headroom > remaining_ms
}

/// Whether `now` is in the late window: the final release lead before the
/// deadline, clamped to half the startup lifetime for short parent windows.
pub fn in_late_window(now: f64, deadline: f64, entry_at: f64) -> bool {
    now >= deadline - js_min(STARTUP_RELEASE_LEAD_MS, (deadline - entry_at) / 2.0)
}

/// Whether coverage ahead of the target is short of the recovery time.
pub fn headroom_short(covered_end: f64, target: f64, recovery: f64) -> bool {
    headroom_ms(covered_end, target) < recovery
}

/// A verified ahead window of two planned futures.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AheadWindow {
    /// The first future's start.
    pub begin: f64,
    /// The first future's end.
    pub boundary: f64,
    /// The second future's start.
    pub last_start: f64,
    /// The second future's end.
    pub end: f64,
    pub target: f64,
    pub remaining_ms: f64,
    pub recovery: f64,
}

/// A verified ahead window the advancing target can reach before the
/// deadline: it starts after the target and before the reachable end, its two
/// futures are contiguous within a millisecond, and it spans less than the
/// recovery.
pub fn ahead_window_extends(window: &AheadWindow) -> bool {
    window.remaining_ms > 0.0
        && window.begin > window.target
        && window.begin < window.target + window.remaining_ms / 1000.0
        && (window.last_start - window.boundary).abs() <= CONTIGUOUS
        && (window.end - window.begin) * 1000.0 < window.recovery
}

/// A verified candidate extends coverage when it starts at the coverage end
/// (within a millisecond) and the coverage holds the original response or at
/// least two futures.
pub fn extension_admits(candidate_start: f64, covered_end: Option<f64>, own_covered: bool, futures_covered: usize) -> bool {
    covered_end.is_some_and(|end| (own_covered || futures_covered >= 2) && (candidate_start - end).abs() <= CONTIGUOUS)
}

/// A candidate ending beyond the target plus the recovery and its service time helps.
pub fn candidate_clears_recovery(start: f64, duration: f64, target: f64, recovery: f64, service_ms: f64) -> bool {
    start + duration > target + (recovery + service_ms) / 1000.0
}

/// The last parsed future reachable at room-clock speed within the remaining
/// lifetime: it starts before the reachable end and its successor does not.
pub fn candidate_last_reachable(start: f64, target: f64, remaining_ms: f64, successor_start: Option<f64>) -> bool {
    let reachable_end = target + remaining_ms / 1000.0;
    remaining_ms > 0.0 && start < reachable_end && successor_start.is_some_and(|next| next >= reachable_end)
}

/// Service time projected from a same-origin profile (first byte and body
/// times for `profile_size` bytes) for `size` bytes, or `fallback_ms` when
/// that is not a positive finite time.
pub fn projected_service_ms(ttfb_ms: f64, body_ms: f64, size: f64, profile_size: f64, fallback_ms: f64) -> f64 {
    let projected = ttfb_ms + body_ms * size / profile_size;
    if projected.is_finite() && projected > 0.0 {
        projected
    } else {
        fallback_ms
    }
}
