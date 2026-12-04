// The peer wait budget in the Rust core: the functions of peer-budget.mjs,
// its reference, computed by the module's rs_budget_* exports. Arguments are
// coerced to numbers before the call, as the JavaScript arithmetic would, so
// a host value that cannot be a number throws here exactly as it does there
// and never counts as a trap. A trap retires the core; from then on, and
// after any retirement, every call uses the JavaScript.

import * as reference from "./peer-budget.mjs";

export const BUDGET_EXPORTS = ["rs_budget_reserve", "rs_budget_duration", "rs_budget_sustainable", "rs_budget_buffered",
  "rs_budget_unattached", "rs_budget_percentile"];

const EMPTY = new Float64Array(0);

/**
 * `exports` is the instantiated module's exports, `retired()` whether the
 * instance has been retired and `fail(error)` retires it after a trap.
 */
export function createCoreBudget(exports, retired, fail) {
  const run = (wasm, js) => {
    if (retired()) return js();
    try {
      return wasm();
    } catch (error) {
      fail(error);
      return js();
    }
  };
  // Read memory only after the call: a call can grow it, detaching the old buffer.
  const numbers = (pointer) => new Float64Array(exports.memory.buffer, pointer, 6);

  return Object.freeze({
    get kind() { return retired() ? "js" : "wasm"; },
    percentile(values, fraction) {
      const samples = values.length ? Float64Array.from(values, Number) : EMPTY, f = +fraction;
      return run(() => {
        const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
        const length = bytes.byteLength, pointer = exports.rs_alloc(length);
        try {
          new Uint8Array(exports.memory.buffer, pointer, length).set(bytes);
          const [present, value] = numbers(exports.rs_budget_percentile(pointer, samples.length, f));
          return present ? value : null;
        } finally {
          exports.rs_free(pointer, length);
        }
      }, () => reference.percentile(values, fraction));
    },
    originRecoveryReserveMs(reserveMs, originP90) {
      const reserve = +reserveMs, flag = originP90 ? 1 : 0, p90 = flag ? +originP90 : 0;
      return run(() => exports.rs_budget_reserve(reserve, flag, p90), () => reference.originRecoveryReserveMs(reserveMs, originP90));
    },
    durationMsOf(duration) {
      // Number.isFinite does not coerce: only a number can be a duration.
      const flag = typeof duration === "number" ? 1 : 0, value = flag ? duration : 0;
      return run(() => {
        const result = exports.rs_budget_duration(flag, value);
        return Number.isNaN(result) ? null : result;
      }, () => reference.durationMsOf(duration));
    },
    sustainableWait(durationMs, originP90) {
      // The reference tests these for null only; undefined reaches its arithmetic as NaN.
      const hasDuration = durationMs === null ? 0 : 1, duration = hasDuration ? +durationMs : 0;
      const hasP90 = originP90 === null ? 0 : 1, p90 = hasP90 ? +originP90 : 0;
      return run(() => {
        const [present, originRecoveryMs, sustainableMs] = numbers(exports.rs_budget_sustainable(hasDuration, duration, hasP90, p90));
        return { originRecoveryMs: present ? originRecoveryMs : null, sustainableMs };
      }, () => reference.sustainableWait(durationMs, originP90));
    },
    bufferedPeerBudget(geometry) {
      const { playableEnd, currentTime, originReserveMs, originFallbackMs, sustainableMs } = geometry;
      const args = [+playableEnd, +currentTime, +originReserveMs, +originFallbackMs, +sustainableMs];
      return run(() => {
        const [uncappedMs, budgetMs] = numbers(exports.rs_budget_buffered(...args));
        return { uncappedMs, budgetMs };
      }, () => reference.bufferedPeerBudget(geometry));
    },
    unattachedPeerBudget(originFallbackMs, sustainableMs) {
      const fallback = +originFallbackMs, sustainable = +sustainableMs;
      return run(() => exports.rs_budget_unattached(fallback, sustainable), () => reference.unattachedPeerBudget(originFallbackMs, sustainableMs));
    },
  });
}
