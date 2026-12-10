import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { installPlaybackFrameDrops } from "./support/playback-frame-drops.mjs";

function setup(cutoffEpochMs, baseline = 0, reuseSample = false, sustained = false, captureBurst = false) {
  let drops = baseline, reads = 0;
  const window = {};
  const document = { visibilityState: "visible" };
  const video = { currentTime: 10, readyState: 4, buffered: { length: 1, start: () => 9, end: () => 15 },
    getVideoPlaybackQuality() { reads++; return { droppedVideoFrames: drops }; } };
  runInNewContext(`(${installPlaybackFrameDrops})({ sustained, captureBurst })`, {
    window, sustained, captureBurst, document, performance: { timeOrigin: 1000 },
  });
  const witness = window.createPlaybackFrameDrops(video, 1010, cutoffEpochMs);
  return {
    observe(now, count, height = 2160, { inViewport = true, visible = true, buffered = true, readyState = 4 } = {}) {
      drops = count;
      document.visibilityState = visible ? "visible" : "hidden";
      video.buffered.length = Number(buffered);
      video.readyState = readyState;
      return witness.observe(now, { mediaTime: now / 1000, width: height === 2160 ? 3840 : 640, height, presentedFrames: now,
        presentationTime: now - 1, expectedDisplayTime: now + 2, processingDuration: 0.004 }, reuseSample ? count : undefined,
      undefined, inViewport);
    },
    snapshot: terminal => structuredClone(witness.snapshot(terminal)),
    reads: () => reads,
  };
}

test("reuses a supplied drop-counter sample and accepts the frame exactly at the cutoff", () => {
  const probe = setup(1100, 0, true);
  assert.equal(probe.observe(28, 0), undefined);
  const bracket = probe.observe(100, 2);
  assert.equal(bracket.before.atEpochMs, 1028);
  assert.equal(bracket.after.atEpochMs, 1100);
  assert.equal(bracket.after.droppedFrames, 2);
  assert.equal(probe.observe(101, 3), undefined);
  assert.equal(probe.reads(), 1, "only the baseline needs a native read");
  const sample = probe.snapshot(3);
  assert.equal(sample.samples, 2);
  assert.equal(sample.lastSampleEpochMs, 1100);
  assert.equal(sample.unbracketedTerminalDelta, 1);
});

test("brackets counter changes using adjacent frames, and keeps post-cutoff counts unbracketed", () => {
  const probe = setup(1100);
  assert.equal(probe.observe(28, 0, 360), undefined);
  const bracket = probe.observe(60, 1);
  assert.equal(bracket.before.presentedFrames, 28);
  assert.equal(bracket.after.presentedFrames, 60);
  probe.observe(92, 1);
  probe.observe(125, 2);
  const { windowTiming, ...evidence } = probe.snapshot(2);
  assert.equal(windowTiming.observedDrops, 1);
  assert.deepEqual(evidence, {
    samples: 3, baselineDrops: 0, counterResets: 0, omittedBrackets: 0, lastSampleEpochMs: 1092, unbracketedTerminalDelta: 1,
    brackets: [{
      before: { atEpochMs: 1028, droppedFrames: 0, mediaTime: 0.028, width: 640, height: 360, presentedFrames: 28,
        presentationEpochMs: 1027, expectedDisplayEpochMs: 1030, processingDurationMs: 4 },
      after: { atEpochMs: 1060, droppedFrames: 1, mediaTime: 0.06, width: 3840, height: 2160, presentedFrames: 60,
        presentationEpochMs: 1059, expectedDisplayEpochMs: 1062, processingDurationMs: 4 },
      readyState: 4, bufferedAheadSeconds: 5, visibility: "visible",
    }],
  });
  assert.equal(probe.reads(), 4, "One start read and one read per in-window callback");
});

test("retains the start bound, resets and overflow without changing the terminal count", () => {
  const probe = setup(undefined, 2);
  probe.observe(20, 3);
  probe.observe(40, 0);
  for (let count = 1; count <= 18; count++) probe.observe(40 + 33 * count, count);
  const evidence = probe.snapshot(18);
  assert.deepEqual(evidence.brackets[0].before, { atEpochMs: 1010, droppedFrames: 2 });
  assert.equal(evidence.baselineDrops, 2);
  assert.equal(evidence.counterResets, 1);
  assert.equal(evidence.brackets.length, 16);
  assert.equal(evidence.omittedBrackets, 3);
  assert.equal(evidence.unbracketedTerminalDelta, 0);
  assert.equal(evidence.windowTiming, undefined);
});

test("counts late bursts beyond the detailed cap and keeps the terminal delta separate", () => {
  const probe = setup(31_010, 0, true);
  for (let count = 1; count <= 16; count++) probe.observe(10 + 30 * count, count);
  probe.observe(27_000, 16);
  probe.observe(27_015, 18);
  probe.observe(27_200, 21);
  probe.observe(30_010, 25);
  probe.observe(30_011, 26);

  const evidence = probe.snapshot(26);
  assert.equal(probe.reads(), 1);
  assert.equal(evidence.brackets.length, 16);
  assert.equal(evidence.omittedBrackets, 3);
  assert.equal(evidence.unbracketedTerminalDelta, 1);
  assert.deepEqual(evidence.windowTiming, {
    startEpochMs: 1010, cutoffEpochMs: 31_010, bucketMs: 1000, bucketCapacity: 32, observedDrops: 25, increases: 19,
    firstIncrease: { beforeEpochMs: 1010, afterEpochMs: 1040, beforeMediaTime: null, afterMediaTime: 0.04,
      beforePresentedFrames: null, afterPresentedFrames: 40 },
    lastIncrease: { beforeEpochMs: 28_200, afterEpochMs: 31_010, beforeMediaTime: 27.2, afterMediaTime: 30.01,
      beforePresentedFrames: 27_200, afterPresentedFrames: 30_010 },
    buckets: [
      { index: 0, drops: 16, increases: 16, boundarySpanningDrops: 0 },
      { index: 27, drops: 5, increases: 2, boundarySpanningDrops: 2 },
      { index: 29, drops: 4, increases: 1, boundarySpanningDrops: 4 },
    ],
    overflowDrops: 0, overflowIncreases: 0, unlocatedDrops: 0, unlocatedIncreases: 0,
  });
});

test("bounds fixed-window buckets while preserving counts through overflow and counter reset", () => {
  const probe = setup(41_010, 3, true);
  probe.observe(25, 4);
  probe.observe(30, 0);
  probe.observe(32_010, 2);
  probe.observe(32_011, 5);

  const evidence = probe.snapshot(7);
  assert.equal(evidence.counterResets, 1);
  assert.equal(evidence.baselineDrops, 3);
  assert.equal(evidence.unbracketedTerminalDelta, 2);
  assert.equal(evidence.windowTiming.observedDrops, 6);
  assert.equal(evidence.windowTiming.overflowDrops, 3);
  assert.equal(evidence.windowTiming.overflowIncreases, 1);
  assert.deepEqual(evidence.windowTiming.buckets, [
    { index: 0, drops: 1, increases: 1, boundarySpanningDrops: 0 },
    { index: 31, drops: 2, increases: 1, boundarySpanningDrops: 2 },
  ]);
  assert.deepEqual(evidence.windowTiming.lastIncrease, {
    beforeEpochMs: 33_010, afterEpochMs: 33_011, beforeMediaTime: 32.01, afterMediaTime: 32.011,
    beforePresentedFrames: 32_010, afterPresentedFrames: 32_011,
  });
});

test("leaves a clock regression unlocated instead of placing its drops in a bucket", () => {
  const probe = setup(1100, 0, true);
  probe.observe(20, 0);
  probe.observe(19, 1);
  const { windowTiming } = probe.snapshot(1);
  assert.equal(windowTiming.observedDrops, 1);
  assert.equal(windowTiming.unlocatedDrops, 1);
  assert.equal(windowTiming.unlocatedIncreases, 1);
  assert.equal(windowTiming.firstIncrease, null);
  assert.equal(windowTiming.lastIncrease, null);
  assert.deepEqual(windowTiming.buckets, []);
});

test("retains the final sustained bucket and excludes the count after cutoff", () => {
  const probe = setup(301_010, 0, true, true);
  probe.observe(299_900, 0);
  probe.observe(300_010, 2);
  probe.observe(300_011, 5);

  const { windowTiming, unbracketedTerminalDelta } = probe.snapshot(5);
  assert.equal(windowTiming.bucketCapacity, 300);
  assert.equal(windowTiming.observedDrops, 2);
  assert.equal(windowTiming.overflowDrops, 0);
  assert.deepEqual(windowTiming.buckets, [
    { index: 299, drops: 2, increases: 1, boundarySpanningDrops: 0 },
  ]);
  assert.equal(unbracketedTerminalDelta, 3);
});

test("retains the first eligible burst once the detailed bracket cap has filled", () => {
  const probe = setup(301_010, 0, true, true, true);
  for (let count = 1; count <= 17; count++) probe.observe(40 + 33 * count, count, 360);
  probe.observe(3990, 17);
  probe.observe(4015, 25); // Eight drops spanning the 4s boundary do not qualify.
  probe.observe(4030, 28);
  probe.observe(4050, 31);
  assert.equal(probe.snapshot(31).nativeBurst, null);
  probe.observe(4090, 34);
  probe.observe(4120, 44);

  const receipt = probe.snapshot(44);
  const { before, after, ...burst } = receipt.nativeBurst;
  assert.deepEqual(burst, { onsetEpochMs: 5015, detectedEpochMs: 5090, drops: 9 });
  assert.deepEqual([before.mediaTime, after.mediaTime], [4.015, 4.09]);
  assert.equal(after.droppedFrames - before.droppedFrames, burst.drops);
  assert.equal(before.presentationEpochMs, 5014);
  assert.equal(after.presentationEpochMs, 5089);
  assert.equal(receipt.brackets.length, 16);
  assert.equal(receipt.windowTiming.observedDrops, 44);
  assert.equal(receipt.windowTiming.buckets.at(-1).boundarySpanningDrops, 8);
  assert.equal(probe.reads(), 1);
});

test("a burst requires consecutive visible in-viewport UHD frames with playable buffer", () => {
  for (const [name, height, scene] of [["hidden", 2160, { visible: false }], ["off screen", 2160, { inViewport: false }],
    ["HD", 360, {}], ["empty buffer", 2160, { buffered: false }], ["buffering", 2160, { readyState: 2 }]]) {
    const probe = setup(301_010, 0, true, true, true);
    probe.observe(20, 0);
    probe.observe(40, 5);
    probe.observe(60, 15, height, scene);
    probe.observe(80, 23);
    probe.observe(90, 30);
    assert.equal(probe.snapshot(30).nativeBurst, null, name);
    probe.observe(110, 31);
    const burst = probe.snapshot(31).nativeBurst;
    assert.deepEqual([burst.onsetEpochMs, burst.detectedEpochMs, burst.drops], [1080, 1110, 8], name);
  }
});

test("does not infer a burst from the baseline, counter reset or post-cutoff samples", () => {
  const probe = setup(1130, 0, true, true, true);
  probe.observe(20, 10); // No preceding confirmed frame.
  probe.observe(50, 15);
  probe.observe(60, 1);
  probe.observe(130, 8);
  probe.observe(131, 9);

  const evidence = probe.snapshot(9);
  assert.equal(evidence.nativeBurst, null);
  assert.equal(evidence.counterResets, 1);
  assert.equal(evidence.windowTiming.observedDrops, 22);
  assert.equal(evidence.unbracketedTerminalDelta, 1);
  assert.equal(Object.hasOwn(setup(1130).snapshot(0), "nativeBurst"), false);
});
