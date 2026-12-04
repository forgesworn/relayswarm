//! The peer-first wait budget: arithmetic on values the shell has already read
//! from the player and its fragment. It matches `src/browser/peer-budget.mjs`
//! on `core/vectors/peer-budget.json`, including JavaScript's rules for NaN,
//! signed zero and rounding, so a value the browser computes is the value
//! every other shell computes. Reading the player stays with the shell.

use std::cmp::Ordering;

/// `Math.max(a, b)`: NaN if either is NaN, and +0 over -0.
pub fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    if a == 0.0 && b == 0.0 {
        return if a.is_sign_negative() && b.is_sign_negative() { -0.0 } else { 0.0 };
    }
    if a > b {
        a
    } else {
        b
    }
}

/// `Math.min(a, b)`: NaN if either is NaN, and -0 over +0.
pub fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    if a == 0.0 && b == 0.0 {
        return if a.is_sign_negative() || b.is_sign_negative() { -0.0 } else { 0.0 };
    }
    if a < b {
        a
    } else {
        b
    }
}

/// `Math.round(x)`: halves go towards +Infinity, also for negatives, and a
/// negative value that rounds to zero gives -0.
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    let floor = x.floor();
    let rounded = if x - floor >= 0.5 { floor + 1.0 } else { floor };
    if rounded == 0.0 && x < 0.0 {
        -0.0
    } else {
        rounded
    }
}

/// The rounded sample at `fraction` of the sorted values, or `None` when
/// empty. Samples are finite durations; the sort is stable, as JavaScript's
/// is. A fraction past 1 takes the largest sample; a negative or NaN fraction
/// gives NaN, as JavaScript's read of a missing index does.
pub fn percentile(values: &[f64], fraction: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let index = js_min(sorted.len() as f64 - 1.0, (fraction * sorted.len() as f64).floor());
    if index.is_nan() || index < 0.0 {
        return Some(f64::NAN);
    }
    Some(js_round(sorted[index as usize]))
}

/// Time to keep for an origin recovery: the configured reserve, or the
/// measured p90 whole-object origin time with a 25% and 100 ms margin when
/// that is longer. A missing, zero or NaN measurement counts as zero, as
/// JavaScript's `(originP90 || 0)` does.
pub fn origin_recovery_reserve_ms(reserve_ms: f64, origin_p90: Option<f64>) -> f64 {
    let p90 = match origin_p90 {
        Some(value) if value != 0.0 && !value.is_nan() => value,
        _ => 0.0,
    };
    js_max(reserve_ms, p90 * 1.25 + 100.0)
}

/// A fragment or part duration (seconds) in milliseconds, or `None` when it
/// is missing, not finite, not positive or overflows.
pub fn duration_ms_of(duration: Option<f64>) -> Option<f64> {
    let duration = duration?;
    (duration.is_finite() && duration > 0.0 && (duration * 1_000.0).is_finite()).then_some(duration * 1_000.0)
}

/// `sustainablePeerWait`: the measured origin recovery (p90 with a 25% and
/// 100 ms margin, or `None` without a measurement) and the duration less it.
/// Either input missing gives a zero wait, so HTTP starts immediately.
pub fn sustainable_wait(duration_ms: Option<f64>, origin_p90: Option<f64>) -> (Option<f64>, f64) {
    let origin_recovery_ms = origin_p90.map(|p90| p90 * 1.25 + 100.0);
    let sustainable_ms = match (duration_ms, origin_recovery_ms) {
        (Some(duration), Some(recovery)) => js_max(0.0, duration - recovery),
        _ => 0.0,
    };
    (origin_recovery_ms, sustainable_ms)
}

/// The geometry of a buffered range that holds the playback position.
pub struct BufferedGeometry {
    /// Seconds: the end of the range, or the fragment's start when that is earlier.
    pub playable_end: f64,
    /// Seconds.
    pub current_time: f64,
    pub origin_reserve_ms: f64,
    pub origin_fallback_ms: f64,
    /// `f64::INFINITY` when `sustainablePeerWait` is off.
    pub sustainable_ms: f64,
}

/// The wait when playback holds a buffered range: the playable time ahead less
/// the origin reserve (`uncapped_ms`), capped by the configured fallback and
/// by the sustainable wait (`budget_ms`).
pub fn buffered_peer_budget(geometry: &BufferedGeometry) -> (f64, f64) {
    let uncapped_ms = js_max(
        0.0,
        (geometry.playable_end - geometry.current_time) * 1000.0 - geometry.origin_reserve_ms,
    );
    let budget_ms = js_min(js_min(geometry.origin_fallback_ms, uncapped_ms), geometry.sustainable_ms);
    (uncapped_ms, budget_ms)
}

/// The wait with no media element: the configured fallback, capped by the
/// sustainable wait.
pub fn unattached_peer_budget(origin_fallback_ms: f64, sustainable_ms: f64) -> f64 {
    js_min(origin_fallback_ms, sustainable_ms)
}
