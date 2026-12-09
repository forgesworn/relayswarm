import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { installPlaybackFrameDrops } from "./support/playback-frame-drops.mjs";

function setup(cutoffEpochMs, baseline = 0) {
  let drops = baseline, reads = 0;
  const window = {};
  const video = { currentTime: 10, readyState: 4, buffered: { length: 1, start: () => 9, end: () => 15 },
    getVideoPlaybackQuality() { reads++; return { droppedVideoFrames: drops }; } };
  runInNewContext(`(${installPlaybackFrameDrops})()`, { window, document: { visibilityState: "visible" }, performance: { timeOrigin: 1000 } });
  const witness = window.createPlaybackFrameDrops(video, 1010, cutoffEpochMs);
  return {
    observe(now, count, height = 2160) {
      drops = count;
      return witness.observe(now, { mediaTime: now / 1000, width: height === 2160 ? 3840 : 640, height, presentedFrames: now,
        presentationTime: now - 1, expectedDisplayTime: now + 2, processingDuration: 0.004 });
    },
    snapshot: terminal => structuredClone(witness.snapshot(terminal)),
    reads: () => reads,
  };
}

test("brackets counter changes using adjacent frames, and keeps post-cutoff counts unbracketed", () => {
  const probe = setup(1100);
  assert.equal(probe.observe(28, 0, 360), undefined);
  const bracket = probe.observe(60, 1);
  assert.equal(bracket.before.presentedFrames, 28);
  assert.equal(bracket.after.presentedFrames, 60);
  probe.observe(92, 1);
  probe.observe(125, 2);
  assert.deepEqual(probe.snapshot(2), {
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
});
