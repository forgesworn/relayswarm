import test from "node:test";
import assert from "node:assert/strict";
import { measuredBufferedProbePieces } from "../src/browser/measured-buffered-probe.mjs";

const KiB = 1024;
const at = 24_000;
const options = { at, deadline: at + 1000, firstByteMs: 100, pieceSize: 64 * KiB };
const sample = (index, overrides) => ({
  key: `signed-object-${index}`, at: at - 4000 + index * 200,
  bytes: 62_500, firstByteMs: 100, elapsedMs: 250, ...overrides,
});
const samples = [sample(0), sample(1), sample(2)];

test("sizes the request from the slowest completed service rate and the original deadline", () => {
  // 62,500 B / 250 ms with the 0.8 factor leaves 200 B/ms after the first-byte cost.
  assert.equal(measuredBufferedProbePieces(samples, { ...options, deadline: at + 800 }), 2);
  assert.equal(measuredBufferedProbePieces(samples, { ...options, deadline: at + 750 }), undefined);
  assert.equal(measuredBufferedProbePieces(samples, { ...options, deadline: at }), undefined);
  const slowest = [samples[0], samples[1], sample(2, { bytes: 40_000 })];
  assert.equal(measuredBufferedProbePieces(slowest, options), undefined);
});

test("reserves the larger of the baseline and sampled first-byte costs", () => {
  const lateFirstByte = [samples[0], samples[1], sample(2, { firstByteMs: 150 })];
  const budget = { ...options, deadline: at + 785 };
  assert.equal(measuredBufferedProbePieces(samples, budget), 2);
  assert.equal(measuredBufferedProbePieces(lateFirstByte, budget), undefined);
  assert.equal(measuredBufferedProbePieces(samples, { ...budget, firstByteMs: 150 }), undefined);
});

test("limits a batch to four pieces and at most 512 KiB", () => {
  const ample = { ...options, deadline: at + 5000 };
  assert.equal(measuredBufferedProbePieces(samples, ample), 4);
  assert.equal(measuredBufferedProbePieces(samples, { ...ample, pieceSize: 192 * KiB }), 2);
  assert.equal(measuredBufferedProbePieces(samples, { ...ample, pieceSize: 256 * KiB }), 2);
  assert.equal(measuredBufferedProbePieces(samples, { ...ample, pieceSize: 256 * KiB + 1 }), undefined);
});

test("requires three recent distinct signed objects and 300 ms of qualifying flow", () => {
  assert.equal(measuredBufferedProbePieces(samples.slice(0, 2), options), undefined);
  assert.equal(measuredBufferedProbePieces([samples[0], samples[1], samples[1]], options), undefined);
  const qualifyingMinimum = { bytes: 32 * KiB, firstByteMs: 50, elapsedMs: 150 };
  const minimum = samples.map((_, index) => sample(index, qualifyingMinimum));
  assert.equal(measuredBufferedProbePieces(minimum, options), 2);
  assert.equal(measuredBufferedProbePieces([
    minimum[0], minimum[1], sample(2, { ...qualifyingMinimum, firstByteMs: 50.5 }),
  ], options), undefined);
  assert.equal(measuredBufferedProbePieces([samples[0], samples[1], sample(2, { at: at - 16_000 })], options), 2);
});

test("discards stale or invalid observations even if their payload is large", () => {
  for (const [reason, overrides] of [
    ["stale", { at: at - 16_001 }],
    ["future", { at: at + 1 }],
    ["missing key", { key: "" }],
    ["too small", { bytes: 32 * KiB - 1 }],
    ["invalid size", { bytes: Infinity }],
    ["invalid elapsed time", { elapsedMs: NaN }],
    ["negative first-byte time", { firstByteMs: -1 }],
    ["zero flow", { elapsedMs: 100 }],
    ["flow at the upper boundary", { elapsedMs: 400 }],
  ]) {
    assert.equal(measuredBufferedProbePieces([samples[0], samples[1], sample(2, overrides)], options), undefined, reason);
  }
});

test("uses only the eight latest qualifying samples", () => {
  const newer = Array.from({ length: 8 }, (_, index) => sample(index + 1));
  const slow = { bytes: 32 * KiB, elapsedMs: 299 };
  assert.equal(measuredBufferedProbePieces([...newer, sample(0, slow)], options), 2);
  assert.equal(measuredBufferedProbePieces([sample(9, slow), ...newer], options), undefined);
  assert.equal(measuredBufferedProbePieces([
    sample(0, { ...slow, key: samples[2].key }), ...samples,
  ], options), 2);
});
