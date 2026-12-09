import assert from "node:assert/strict";
import test from "node:test";
import { summarizeSapflowAdaptiveDelivery } from "./sapflow-adaptive-delay-report.mjs";
import { fixtureDigest } from "./support/prepare-live-boundary-packagers.mjs";

const PACKAGERS = ["sapflow", "ffmpeg"];
const ROLES = ["donor", "audience"];
const LADDER = [[1280, 720], [3840, 2160]];
const digest = char => char.repeat(64);
const chrome = "159.0.8154.58";
const chromeSha = digest("d");

function fixture() {
  const snapshotSegments = 31, firstSequence = 7, masterSha256 = digest("f");
  const inputs = LADDER.map(([width, height], index) => ({ name: index === 0 ? "hd" : "uhd", width, height,
    sha256: digest(index === 0 ? "c" : "b"), audioSha256: digest("a"),
    keyframes: Array.from({ length: 32 }, () => ({ sha256: digest("e") })) }));
  const publications = Object.fromEntries(PACKAGERS.map(packager => [packager, inputs.map(({ name, keyframes }) => ({
    name, initFile: "init.mp4", initBytes: 100, initSha256: digest("a"), playlistSha256: digest("b"),
    segments: Array.from({ length: snapshotSegments }, (_, index) => ({ sequence: firstSequence + index,
      name: `segment-${index}.mp4`, bytes: name === "hd" ? 2_000 : 8_000, sha256: digest(packager === "sapflow" ? "c" : "d"),
      keyframeSha256: keyframes[index].sha256 })),
  }))]));
  const fixtureSha256ByPackager = Object.fromEntries(PACKAGERS.map(packager => [packager, fixtureDigest(masterSha256, publications[packager])]));
  return { version: 1, profile: "adaptive-audience", segmentSeconds: 2, firstSequence, snapshotSegments, masterSha256,
    inputs, publications, fixtureSha256ByPackager,
    tools: Object.fromEntries(["sapflow", "rtmp-publish", "ffmpeg", "ffprobe"].map((tool, i) => [tool, { sha256: digest(String(i)) }])) };
}

function egress(start, cutoff, peer) {
  const readback = (at, packets) => ({ ok: true, operation: "readback", namespaceInode: "fixture-donor", interfaces: ["lo", "peer0"],
    profile: { id: "fixture-donor-peer-link-10mbit", capBitsPerSecond: 10_000_000, device: "peer0",
      selector: { direction: "egress", traffic: "all" } },
    qdiscReadStartedEpochMs: at, qdiscReadFinishedEpochMs: at + 1,
    qdiscs: [{ root: true, handle: "10:", kind: "tbf", bytes: 1000 * packets, packets, drops: 0, overlimits: 0 }] });
  return {
    before: { qdisc: readback(start - 10, 0) }, after: { qdisc: readback(cutoff + 5, peer ? 4 : 0) },
    browserVersions: { donor: chrome, audience: chrome }, browserSha256: { donor: chromeSha, audience: chromeSha },
    paths: Object.fromEntries(ROLES.map(role => [role, {
      supported: true, dropped: 0, observations: [], status: peer ? "expected" : "no-connection",
      terminalRead: { sampled: true, cutoffEpochMs: cutoff },
      beforeCutoff: { expected: { sent: Number(peer && role === "donor"), received: Number(peer && role === "audience") } },
    }])),
    teardown: { ok: true, namespacesRemoved: 2 },
  };
}

function trialRow(engine, trial, start) {
  const peer = engine === "relayswarm", cutoffEpochMs = start + 30_000;
  const timeline = Array.from({ length: 15 }, (_, index) => ({ atEpochMs: start + index * 2000, driftMs: 0,
    publishedSegments: 8 + index, firstSequence: Math.max(7, index + 3), lastSequence: 14 + index }));
  const visibility = { documentState: "visible", videoCssVisible: true, videoIntersection: 1 };
  const viewers = ROLES.map(role => {
    const donor = role === "donor", serving = peer && donor;
    const configuration = { maxBufferLength: donor ? 20 : 6, maxMaxBufferLength: donor ? 30 : 6,
      liveSyncDuration: 8, autoLevelEnabled: true, enableWorker: true };
    return { role, engine: "hls.js 1.7.3", mode: peer ? "peer-first" : "off", core: peer ? "ready" : "off",
      serving, uploadedBytes: serving ? 1000 : 0, verifiedPeerBytes: peer && !donor ? 1000 : 0,
      connected: Number(peer), uploadLimit: serving ? 1_250_000 : null,
      warmAheadEnabled: false, steadyPeerWindow: false, targetLatencyMs: 8000,
      firstFrameMs: 200, firstFrameEpochMs: start + 200, captureEpochMs: cutoffEpochMs,
      visibility: { atClick: visibility, atCapture: visibility }, visibleThroughout: true,
      fourKWindow: { horizonMs: 30_000, coveredMs: 30_000, fourKMs: 28_000 },
      droppedFrames: 0, stalls: 0, stalledMs: 0, fatalErrors: 0,
      liveLagSamples: Array.from({ length: 30 }, (_, index) => ({ atEpochMs: start + 200 + index * 1000, latencyMs: 8000 })),
      observationQuality: { lastFrameEpochMs: cutoffEpochMs - 20, lastDroppedFrames: 0, terminalDroppedFrames: 0, cutoffUncertainDrops: 0,
        positiveAudio: true, inViewportThroughout: true, nativeErrors: 0 },
      acquisitionHorizon: { mounts: 1, initial: { ...configuration }, terminal: { ...configuration }, dropped: 0, ladder: LADDER,
        loads: [0, 1].map(level => ({ level, sequence: 7 + level, discontinuity: 0, autoLevelEnabled: true,
          atEpochMs: start + 100 + level * 1000 })) },
    };
  });
  const roomHttp = { viewers: ROLES.map(role => {
    const fragmentBody = peer && role === "audience" ? 7_000 : 8_000;
    return { role, originBodyBytes: 100 + 2000 + fragmentBody, originIncompleteBytes: 0, originRequests: 3,
      matchedMedia: { accepted: [[1, 2_000], [34, 8_000]], acceptedBefore: 2, acceptedAfter: 2,
        http: [[0, 100, 1], [1, 2_000, 1], [34, fragmentBody, 1]] } };
  }) };
  return { trial, engine, cutoffEpochMs, delaySeconds: 0, failures: [], viewers, roomHttp, egress: egress(start, cutoffEpochMs, peer),
    publication: { publicationEpochMs: start, publishedSegments: 22, segmentMs: 2000, timeline, error: null, exhausted: false } };
}

function receipts(source) {
  return Object.fromEntries(PACKAGERS.map((packager, index) => {
    const sha256 = source.fixtureSha256ByPackager[packager];
    const objects = source.publications[packager].flatMap((row, level) => [[level, null, row.initBytes],
      ...row.segments.map(({ sequence, bytes }) => [level, sequence, bytes])]);
    const start = 1_000_000 + index * 200_000;
    return [packager, { v: 1, kind: "relayswarm-live-engine-comparison", source: { commit: "a".repeat(40), dirty: false },
      environment: { platform: "linux", kernel: "fixture", arch: "x64", browser: "headless Chromium", browserVersion: chrome,
        chromeSha256: chromeSha },
      finishedAt: new Date(start + 180_000).toISOString(), playbackPackager: { name: packager, fixtureSha256: sha256 },
      media: { sha256, objects, kind: "live", container: "fmp4", segmentSeconds: 2, packager,
        packagerBinarySha256: source.tools[packager].sha256, encoderBinarySha256: source.tools.ffmpeg.sha256 },
      plan: { repeats: 2, observationMs: 30_000, adaptiveDelivery: true, profile: "equal-peer-egress", warmAhead: false,
        originMedia: "unpaced", engines: ["origin", "relayswarm"], targetLatencySeconds: { donor: 8, audience: 8 },
        audienceForwardBufferSeconds: [6, 6], donorUploadBytesPerSecond: 1_250_000, packagerOrigin: packager },
      failures: [], trials: ["origin", "relayswarm", "relayswarm", "origin"].map((engine, i) => trialRow(engine, 1 + Math.floor(i / 2), start + i * 40_000)),
    }];
  }));
}

test("adaptive delivery requires both matched and whole-room savings in every capped pair", () => {
  const source = fixture(), arms = receipts(source);
  const score = summarizeSapflowAdaptiveDelivery(source, arms);
  assert.equal(score.ok, true, JSON.stringify(score.packagers.sapflow.scored?.execution));
  assert.equal(score.comparable, true);
  assert.equal(score.strictPlayback, true);
  assert.equal(score.verifiedOriginReduction, true);
  const audience = arms.ffmpeg.trials[1].roomHttp.viewers[1];
  audience.matchedMedia.http[0][1] += 2_000;
  audience.originBodyBytes += 2_000;
  const extra = summarizeSapflowAdaptiveDelivery(source, arms);
  assert.equal(extra.ok, false);
  assert.equal(extra.strictPlayback, true);
  assert.equal(extra.comparable, true);
  assert.equal(extra.verifiedOriginReduction, false);
  const pair = extra.packagers.ffmpeg.scored.comparisons[0].controls.relayswarm;
  assert.equal(pair.roomOriginBodyDeltaBytes, 1000);
  assert.equal(pair.matchedOriginBodies.matchedDeltaBytes, -1000);
});

test("adaptive delivery rejects proof gaps for the executing Chrome, cap, and origin role", () => {
  const source = fixture();
  for (const mutate of [
    row => { row.egress.browserSha256.audience = digest("a"); },
    row => { row.egress.before.qdisc.profile.capBitsPerSecond = 0; },
    row => { row.viewers[0].uploadedBytes = 1; },
  ]) {
    const arms = receipts(source);
    mutate(arms.sapflow.trials[0]);
    const score = summarizeSapflowAdaptiveDelivery(source, arms);
    assert.equal(score.ok, false);
    assert.equal(score.comparable, false);
  }
});

test("adaptive delivery retains measurable savings when playback fails the zero-drop gate", () => {
  const source = fixture(), arms = receipts(source);
  const donor = arms.ffmpeg.trials[2].viewers[0];
  donor.droppedFrames = 1;
  donor.observationQuality.lastDroppedFrames = 1;
  donor.observationQuality.terminalDroppedFrames = 1;
  const score = summarizeSapflowAdaptiveDelivery(source, arms);
  assert.equal(score.ok, false);
  assert.equal(score.comparable, true);
  assert.equal(score.strictPlayback, false);
  assert.equal(score.verifiedOriginReduction, true);
});
