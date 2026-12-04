// The warm-ahead startup policy in the Rust core: the functions of
// startup-policy.mjs, its reference, computed by the module's rs_startup_*
// exports. Arguments are coerced to numbers before the call, as the
// JavaScript arithmetic would, so a host value that cannot be a number throws
// here exactly as it does there and never counts as a trap. The shell passes
// numbers (its intervals pass the warm-ahead validity check). A trap retires
// the core; from then on, and after any retirement, every call uses the
// JavaScript.

import * as reference from "./startup-policy.mjs";

export const STARTUP_EXPORTS = ["rs_startup_coverage", "rs_startup_headroom", "rs_startup_releases", "rs_startup_hook_wait",
  "rs_startup_late", "rs_startup_short", "rs_startup_ahead", "rs_startup_extension", "rs_startup_clears",
  "rs_startup_reachable", "rs_startup_projected"];

/**
 * `exports` is the instantiated module's exports, `retired()` whether the
 * instance has been retired and `fail(error)` retires it after a trap.
 */
export function createCoreStartup(exports, retired, fail) {
  const run = (wasm, js) => {
    if (retired()) return js();
    try {
      return wasm();
    } catch (error) {
      fail(error);
      return js();
    }
  };

  return Object.freeze({
    get kind() { return retired() ? "js" : "wasm"; },
    contiguousCoverage(intervals, target) {
      const count = intervals.length, values = new Float64Array(count * 2), at = +target;
      for (let index = 0; index < count; index++) {
        values[index * 2] = +intervals[index].start;
        values[index * 2 + 1] = +intervals[index].duration;
      }
      return run(() => {
        const bytes = new Uint8Array(values.buffer), length = bytes.byteLength, pointer = exports.rs_alloc(length);
        try {
          new Uint8Array(exports.memory.buffer, pointer, length).set(bytes);
          const result = exports.rs_startup_coverage(pointer, count, at);
          // Read memory only after the call: a call can grow it, detaching the old buffer.
          const [covered, start, end, used] = new Float64Array(exports.memory.buffer, result, 4);
          if (!Number.isInteger(used) || used < 0 || used > count) throw new Error("Invalid core coverage");
          const indices = Array.from(new Float64Array(exports.memory.buffer, result + 32, used));
          // The shell maps these to rows outside this trap path.
          if (indices.some(index => !Number.isInteger(index) || index < 0 || index >= count)) throw new Error("Invalid core coverage");
          return covered ? { start, end, used: indices } : { start: null, end: null, used: indices };
        } finally {
          exports.rs_free(pointer, length);
        }
      }, () => reference.contiguousCoverage(intervals, target));
    },
    headroomMs(coveredEnd, target) {
      const end = +coveredEnd, at = +target;
      return run(() => exports.rs_startup_headroom(end, at), () => reference.headroomMs(coveredEnd, target));
    },
    headroomReleases(headroom, recovery, hookPending) {
      const value = +headroom, needed = +recovery, pending = hookPending ? 1 : 0;
      return run(() => exports.rs_startup_releases(value, needed, pending) === 1, () => reference.headroomReleases(headroom, recovery, hookPending));
    },
    hookCanWait(headroom, remainingMs) {
      const value = +headroom, remaining = +remainingMs;
      return run(() => exports.rs_startup_hook_wait(value, remaining) === 1, () => reference.hookCanWait(headroom, remainingMs));
    },
    inLateWindow(now, deadline, entryAt) {
      const at = +now, until = +deadline, entry = +entryAt;
      return run(() => exports.rs_startup_late(at, until, entry) === 1, () => reference.inLateWindow(now, deadline, entryAt));
    },
    headroomShort(coveredEnd, target, recovery) {
      const end = +coveredEnd, at = +target, needed = +recovery;
      return run(() => exports.rs_startup_short(end, at, needed) === 1, () => reference.headroomShort(coveredEnd, target, recovery));
    },
    aheadWindowExtends(window) {
      const { begin, boundary, lastStart, end, target, remainingMs, recovery } = window;
      const args = [+begin, +boundary, +lastStart, +end, +target, +remainingMs, +recovery];
      return run(() => exports.rs_startup_ahead(...args) === 1, () => reference.aheadWindowExtends(window));
    },
    extensionAdmits(candidateStart, coveredEnd, ownCovered, futuresCovered) {
      // The reference tests the end for null only; undefined reaches its arithmetic as NaN.
      const start = +candidateStart, hasEnd = coveredEnd === null ? 0 : 1, end = hasEnd ? +coveredEnd : 0;
      const own = ownCovered ? 1 : 0, futures = +futuresCovered;
      return run(() => exports.rs_startup_extension(start, hasEnd, end, own, futures) === 1,
        () => reference.extensionAdmits(candidateStart, coveredEnd, ownCovered, futuresCovered));
    },
    candidateClearsRecovery(start, duration, target, recovery, serviceMs) {
      const args = [+start, +duration, +target, +recovery, +serviceMs];
      return run(() => exports.rs_startup_clears(...args) === 1,
        () => reference.candidateClearsRecovery(start, duration, target, recovery, serviceMs));
    },
    candidateLastReachable(start, target, remainingMs, successorStart) {
      const begin = +start, at = +target, remaining = +remainingMs;
      const hasSuccessor = successorStart === null ? 0 : 1, successor = hasSuccessor ? +successorStart : 0;
      return run(() => exports.rs_startup_reachable(begin, at, remaining, hasSuccessor, successor) === 1,
        () => reference.candidateLastReachable(start, target, remainingMs, successorStart));
    },
    projectedServiceMs(ttfbMs, bodyMs, size, profileSize, fallbackMs) {
      const args = [+ttfbMs, +bodyMs, +size, +profileSize];
      // The fallback is returned as given, not coerced, as the reference returns it.
      return run(() => {
        const projected = exports.rs_startup_projected(...args, NaN);
        return Number.isNaN(projected) ? fallbackMs : projected;
      }, () => reference.projectedServiceMs(ttfbMs, bodyMs, size, profileSize, fallbackMs));
    },
  });
}
