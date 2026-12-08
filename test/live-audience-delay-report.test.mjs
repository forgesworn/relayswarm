import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeLiveAudienceDelay } from "./live-audience-delay-report.mjs";

const WINDOW_MS = 30_000;
const visible = { documentState: "visible", videoCssVisible: true, videoIntersection: 1 };

function receipt(repeats = 1) {
  const trials = [];
  for (let trial = 1; trial <= repeats; trial++) {
    for (const delaySeconds of [0, 3]) {
      const publicationEpochMs = 1_800_000_000_000 + trial * 120_000 + delaySeconds * 20_000 + 0.125;
      const cutoffEpochMs = publicationEpochMs + WINDOW_MS;
      const timeline = Array.from({ length: 15 }, (_, index) => ({ atEpochMs: publicationEpochMs + index * 2000 + (index ? 20 : 0),
        publishedSegments: index + 8, firstSequence: Math.max(0, index - 4), lastSequence: index + 7, driftMs: index ? 20 : 0 }));
      trials.push({ trial, delaySeconds, failures: [], cutoffEpochMs,
        publication: { publicationEpochMs, publishedSegments: timeline.at(-1).publishedSegments, segmentMs: 2000, timeline, error: null, exhausted: false },
        viewers: ["donor", "audience"].map(role => {
          const audience = role === "audience";
          const targetLatencyMs = audience && delaySeconds === 3 ? 11_000 : 8000;
          return { role, targetLatencyMs, firstFrameMs: 400, firstFrameEpochMs: publicationEpochMs + 400,
            stalls: 0, stalledMs: 0, droppedFrames: 0, fatalErrors: 0,
            visibility: { atClick: { ...visible }, atCapture: { ...visible } },
            fourKWindow: { horizonMs: WINDOW_MS, coveredMs: WINDOW_MS, fourKMs: 27_000 },
            liveLagSamples: Array.from({ length: 30 }, (_, index) => ({ atEpochMs: publicationEpochMs + (index + 1) * 1000,
              latencyMs: targetLatencyMs + index })),
            verifiedPeerBytes: audience && delaySeconds === 3 ? 28_000_000 : 0,
            uploadedBytes: !audience && delaySeconds === 3 ? 31_000_000 : 0,
          };
        }),
        roomHttp: { viewers: [{ role: "audience", originBodyBytes: delaySeconds === 3 ? 71_000_000 : 100_000_000, originIncompleteBytes: 3_000_000 },
          { role: "donor", originBodyBytes: 106_000_000, originIncompleteBytes: 1_000_000 }] },
      });
    }
  }
  return { plan: { repeats, observationMs: WINDOW_MS }, trials, failures: [] };
}

test("scores complete measured stagger pairs independently of receipt ordering", () => {
  const input = receipt(2);
  input.trials.reverse();
  const summary = summarizeLiveAudienceDelay(input);
  assert.deepEqual(summary.execution, { ok: true, expectedArms: 4, completeArms: 4, issues: [] });
  assert.equal(summary.comparison.ok, true);
  assert.equal(summary.comparison.status, "pass");
  assert.deepEqual(summary.pairs.map(pair => pair.trial), [1, 2]);
  const [pair] = summary.pairs;
  assert.equal(pair.control.viewers.audience.fourKShare, 0.9);
  assert.equal(pair.lag.p50DeltaMs, 3000);
  assert.equal(pair.lag.donorP50DeltaMs, 0);
  assert.equal(pair.lag.p95DeltaMs, 3000);
  assert.deepEqual(pair.originHttp.bodyBytes, { control: 206_000_000, candidate: 177_000_000, delta: -29_000_000 });
  assert.deepEqual(pair.originHttp.incompleteBytes, { control: 4_000_000, candidate: 4_000_000, delta: 0 });
  assert.deepEqual(pair.uploadReservations.bytes, { control: 0, candidate: 31_000_000, delta: 31_000_000 });
  assert.equal(pair.sharing.audienceVerifiedPeerBytes.candidate, 28_000_000);
});

test("retains measured quality failures without calling an executed benchmark broken", () => {
  const input = receipt();
  const [control, candidate] = input.trials;
  control.viewers[0].fourKWindow.fourKMs--;
  candidate.viewers[0].stalledMs = 0.1;
  candidate.viewers[0].stalls = 1;
  candidate.viewers[0].targetLatencyMs = 9000;
  candidate.viewers[1].droppedFrames = 1;
  candidate.viewers[1].visibility.atCapture.videoIntersection = 0.9;
  const summary = summarizeLiveAudienceDelay(input);
  assert.equal(summary.execution.ok, true);
  assert.equal(summary.comparison.quality.status, "fail");
  assert.equal(summary.comparison.exposure.status, "pass");
  assert.equal(summary.comparison.status, "fail");
  assert.equal(summary.comparison.lag.status, "pass");
  assert.equal(summary.comparison.originHttp.status, "pass");
  assert.equal(summary.comparison.ok, false);

  candidate.viewers[0].liveLagSamples.splice(8, 3);
  const withLagGap = summarizeLiveAudienceDelay(input);
  assert.equal(withLagGap.execution.ok, true);
  assert.equal(withLagGap.comparison.lag.status, "incomplete");
  assert.equal(withLagGap.comparison.status, "fail");
});

test("requires observed lag separation and rejects gaps, window borrowing and a terminal-only result", () => {
  const input = receipt();
  const audience = input.trials[1].viewers[1];
  const samples = structuredClone(audience.liveLagSamples);
  audience.liveLagSamples = samples.map(row => ({ ...row, latencyMs: row.latencyMs - 3000 }));
  const lag = () => summarizeLiveAudienceDelay(input).pairs[0].lag;
  assert.equal(lag().status, "fail");
  audience.liveLagSamples = [samples.at(-1)];
  assert.equal(lag().status, "incomplete");
  audience.liveLagSamples = samples.filter((_, index) => index !== 10);
  assert.equal(lag().status, "incomplete");
  audience.liveLagSamples = samples.map((row, index) => index === 29 ? { ...row, atEpochMs: row.atEpochMs + 1 } : row);
  assert.equal(lag().status, "incomplete");
  audience.liveLagSamples = samples.map((row, index) => index === 10 ? { ...row, latencyMs: 0 } : row);
  assert.equal(lag().status, "incomplete");
  audience.liveLagSamples = samples;
  input.trials[1].viewers[0].liveLagSamples.forEach(row => { row.latencyMs += 3000; });
  assert.equal(lag().p50DeltaMs, 3000);
  assert.equal(lag().audienceContrastMs, 0);
  assert.equal(lag().status, "fail");
});

test("retains failed, missing and duplicate arms without choosing a retry", () => {
  const input = receipt(2);
  const [control1, candidate1, control2] = input.trials;
  candidate1.failures.push("collector closed early");
  input.trials = [control1, candidate1, control2, { ...candidate1, failures: [] }];
  const summary = summarizeLiveAudienceDelay(input);
  assert.equal(summary.execution.ok, false);
  assert.equal(summary.execution.completeArms, 2);
  for (const expected of [/duplicate arm/u, /collector closed early/u, /missing arm/u]) {
    assert.ok(summary.execution.issues.some(issue => expected.test(issue)));
  }
  assert.equal(summary.comparison.status, "incomplete");
  assert.equal(summary.comparison.ok, false);
});

test("requires the same fixed exposure and publication progress in both arms", () => {
  const input = receipt();
  const [, candidate] = input.trials;
  candidate.viewers[1].fourKWindow.coveredMs--;
  let summary = summarizeLiveAudienceDelay(input);
  assert.equal(summary.comparison.exposure.status, "incomplete");
  assert.equal(summary.comparison.ok, false);
  candidate.viewers[1].fourKWindow.coveredMs++;
  candidate.publication.timeline.pop();
  candidate.publication.publishedSegments--;
  summary = summarizeLiveAudienceDelay(input);
  assert.equal(summary.comparison.exposure.status, "fail");
  assert.equal(summary.comparison.ok, false);
});

test("keeps verified audience delivery and whole-room HTTP gates independent", () => {
  const input = receipt();
  const [, candidate] = input.trials;
  candidate.viewers[1].verifiedPeerBytes = 0;
  candidate.roomHttp.viewers[1].originBodyBytes += 30_000_000;
  const summary = summarizeLiveAudienceDelay(input);
  assert.equal(summary.execution.ok, true);
  assert.equal(summary.comparison.quality.status, "pass");
  assert.equal(summary.comparison.lag.status, "pass");
  assert.equal(summary.comparison.sharing.status, "fail");
  assert.equal(summary.comparison.originHttp.status, "fail");
  assert.equal(summary.pairs[0].originHttp.bodyBytes.delta, 1_000_000);
  assert.equal(summary.comparison.status, "fail");
});
