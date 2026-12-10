import assert from "node:assert/strict";
import test from "node:test";
import { summarizeSapflowAdaptiveDelivery } from "./sapflow-adaptive-delay-report.mjs";
import { summarizeSapflowAdaptiveProbe } from "./sapflow-adaptive-probe-report.mjs";
import { fixtureDigest } from "./support/prepare-live-boundary-packagers.mjs";

const PACKAGERS = ["sapflow", "ffmpeg"];
const ROLES = ["donor", "audience"];
const LADDER = [[1280, 720], [3840, 2160]];
const digest = char => char.repeat(64);
const chrome = "159.0.8154.58";
const chromeSha = digest("d");

function fixture({ sustained = false } = {}) {
  const sourceSeconds = sustained ? 320 : 64;
  const snapshotSegments = sourceSeconds / 2 - 1, firstSequence = 7, masterSha256 = digest("f");
  const inputs = LADDER.map(([width, height], index) => ({ name: index === 0 ? "hd" : "uhd", width, height,
    sha256: digest(index === 0 ? "c" : "b"), audioSha256: digest("a"),
    keyframes: Array.from({ length: sourceSeconds / 2 }, () => ({ sha256: digest("e") })) }));
  const publications = Object.fromEntries(PACKAGERS.map(packager => [packager, inputs.map(({ name, keyframes }) => ({
    name, initFile: "init.mp4", initBytes: 100, initSha256: digest("a"), playlistSha256: digest("b"),
    segments: Array.from({ length: snapshotSegments }, (_, index) => ({ sequence: firstSequence + index,
      name: `segment-${index}.mp4`, bytes: name === "hd" ? 2_000 : 8_000, sha256: digest(packager === "sapflow" ? "c" : "d"),
      keyframeSha256: keyframes[index].sha256 })),
  }))]));
  const fixtureSha256ByPackager = Object.fromEntries(PACKAGERS.map(packager => [packager, fixtureDigest(masterSha256, publications[packager])]));
  return { version: 1, profile: "adaptive-audience", segmentSeconds: 2, frameRate: 30, sourceSeconds, firstSequence, snapshotSegments, masterSha256,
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

function trialRow(engine, trial, start, observationMs, totalSegments) {
  const peer = engine === "relayswarm", cutoffEpochMs = start + observationMs;
  const timeline = Array.from({ length: observationMs / 2000 }, (_, index) => ({ atEpochMs: start + index * 2000, driftMs: 0,
    publishedSegments: 8 + index, firstSequence: Math.max(7, index + 3), lastSequence: 14 + index }));
  const uhdId = totalSegments + 3;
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
      fourKWindow: { horizonMs: observationMs, coveredMs: observationMs, fourKMs: observationMs - 2000 },
      droppedFrames: 0, stalls: 0, stalledMs: 0, fatalErrors: 0,
      liveLagSamples: Array.from({ length: observationMs / 1000 }, (_, index) => ({ atEpochMs: start + 200 + index * 1000, latencyMs: 8000 })),
      observationQuality: { lastFrameEpochMs: cutoffEpochMs - 20, lastDroppedFrames: 0, terminalDroppedFrames: 0, cutoffUncertainDrops: 0,
        positiveAudio: true, inViewportThroughout: true, nativeErrors: 0 },
      acquisitionHorizon: { mounts: 1, initial: { ...configuration }, terminal: { ...configuration }, dropped: 0, ladder: LADDER,
        loads: Array.from({ length: observationMs === 300_000 ? 150 : 2 }, (_, index) => ({
          level: Number(index > 0), sequence: 7 + index, discontinuity: 0, autoLevelEnabled: true,
          atEpochMs: start + 100 + index * 2000 })) },
    };
  });
  const roomHttp = { viewers: ROLES.map(role => {
    const fragmentBody = peer && role === "audience" ? 7_000 : 8_000;
    return { role, originBodyBytes: 100 + 2000 + fragmentBody, originIncompleteBytes: 0, originRequests: 3,
      matchedMedia: { accepted: [[1, 2_000], [uhdId, 8_000]], acceptedBefore: 2, acceptedAfter: 2,
        http: [[0, 100, 1], [1, 2_000, 1], [uhdId, fragmentBody, 1]] } };
  }) };
  return { trial, engine, cutoffEpochMs, delaySeconds: 0, failures: [], viewers, roomHttp, egress: egress(start, cutoffEpochMs, peer),
    publication: { publicationEpochMs: start, publishedSegments: timeline.at(-1).publishedSegments, totalSegments,
      segmentMs: 2000, timeline, error: null, exhausted: false } };
}

function receipts(source, { sustained = false, epoch = 1_000_000 } = {}) {
  const observationMs = sustained ? 300_000 : 30_000;
  const stride = observationMs + 10_000;
  return Object.fromEntries(PACKAGERS.map((packager, index) => {
    const sha256 = source.fixtureSha256ByPackager[packager];
    const objects = source.publications[packager].flatMap((row, level) => [[level, null, row.initBytes],
      ...row.segments.map(({ sequence, bytes }) => [level, sequence, bytes])]);
    const start = epoch + index * 5 * stride;
    return [packager, { v: 1, kind: "relayswarm-live-engine-comparison", source: { commit: "a".repeat(40), dirty: false },
      environment: { platform: "linux", kernel: "fixture", arch: "x64", browser: "headless Chromium", browserVersion: chrome,
        chromeSha256: chromeSha },
      finishedAt: new Date(start + 4 * stride).toISOString(), playbackPackager: { name: packager, fixtureSha256: sha256 },
      media: { sha256, objects, kind: "live", container: "fmp4", segmentSeconds: 2, packager,
        durationSeconds: source.snapshotSegments * 2, frameRate: 30,
        packagerBinarySha256: source.tools[packager].sha256, encoderBinarySha256: source.tools.ffmpeg.sha256 },
      plan: { repeats: 2, observationMs, adaptiveDelivery: true, ...(sustained && { sustained }), profile: "equal-peer-egress", warmAhead: false,
        originMedia: "unpaced", engines: ["origin", "relayswarm"], targetLatencySeconds: { donor: 8, audience: 8 },
        audienceForwardBufferSeconds: [6, 6], donorUploadBytesPerSecond: 1_250_000, packagerOrigin: packager },
      failures: [], trials: ["origin", "relayswarm", "relayswarm", "origin"].map((engine, i) =>
        trialRow(engine, 1 + Math.floor(i / 2), start + i * stride, observationMs, source.snapshotSegments)),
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

test("sustained adaptive delivery scores two reversed five-minute pairs on the full fixture for each packager", () => {
  const source = fixture({ sustained: true }), arms = receipts(source, { sustained: true });
  const score = summarizeSapflowAdaptiveDelivery(source, arms);
  assert.equal(score.ok, true, JSON.stringify(score.packagers.sapflow.issues));
  assert.equal(score.sustained, true);
  assert.equal(score.observationMs, 300_000);
  for (const packager of Object.values(score.packagers)) {
    assert.equal(packager.scored.execution.completeArms, 4);
    assert.equal(packager.scored.sustainedOutcome, "pass");
    assert.equal(packager.scored.adaptiveDeliveryOutcome, "pass");
    assert.equal(packager.arms[0].adaptive[0].loadsByRendition[1].requests, 149);
  }
});

test("sustained adaptive delivery withholds promotion for incorrect horizons, gaps, or source", () => {
  for (const mutate of [
    ({ arms }) => { delete arms.sapflow.plan.sustained; },
    ({ arms }) => { arms.sapflow.plan.observationMs = 30_000; },
    ({ arms }) => { arms.sapflow.trials[0].cutoffEpochMs -= 1; },
    ({ arms }) => { arms.sapflow.trials[0].viewers[1].liveLagSamples.splice(150, 1); },
    ({ arms }) => { arms.sapflow.trials[0].publication.timeline.splice(75, 1); },
    ({ arms }) => { arms.sapflow.trials[0].publication.totalSegments = 31; },
    ({ arms }) => { arms.sapflow.trials[0].viewers[1].acquisitionHorizon.dropped = 1; },
    ({ arms }) => { arms.sapflow.media.durationSeconds = 64; },
    ({ source }) => { source.sourceSeconds = 64; },
    ({ source }) => { source.inputs[1].keyframes.pop(); },
    ({ source }) => { source.publications.sapflow[1].segments[75].sha256 = digest("e"); },
  ]) {
    const source = fixture({ sustained: true }), arms = receipts(source, { sustained: true });
    mutate({ source, arms });
    const score = summarizeSapflowAdaptiveDelivery(source, arms);
    assert.equal(score.ok, false, mutate.toString());
    assert.equal(score.comparable, false, mutate.toString());
  }
});

test("short and sustained adaptive acquisition witnesses retain their separate trace limits", () => {
  for (const [sustained, limit] of [[false, 96], [true, 384]]) {
    const source = fixture({ sustained }), arms = receipts(source, { sustained });
    const horizon = arms.sapflow.trials[0].viewers[1].acquisitionHorizon;
    horizon.loads = Array.from({ length: limit }, () => ({ ...horizon.loads[0] }));
    assert.equal(summarizeSapflowAdaptiveDelivery(source, arms).comparable, true);
    horizon.loads.push({ ...horizon.loads[0] });
    assert.equal(summarizeSapflowAdaptiveDelivery(source, arms).comparable, false);
  }
});

function boundedCampaign(source, { sustained = true, measured = false } = {}) {
  const off = receipts(source, { sustained }), on = receipts(source, { sustained, epoch: 5_000_000 });
  for (const [setting, packagers] of [[measured ? "bounded" : "off", off], [measured ? "measured" : "bounded", on]]) {
    for (const receipt of Object.values(packagers)) {
      receipt.plan.measuredAdaptiveProbe = setting;
      for (const row of receipt.trials) {
        const peer = row.engine === "relayswarm";
        for (const viewer of row.viewers) {
          const active = setting !== "off" && peer && viewer.role === "audience";
          viewer.adaptiveProbeConfigured = active;
          viewer.adaptivePeerWindowConfigured = active && (setting === "measured" ? "measured" : true);
          if (peer) viewer.swarmTrace = { v: 1, capacity: 8192, dropped: 0, epochAtBaseMs: row.publication.publicationEpochMs, rows: [] };
          if (!active) continue;
          viewer.verifiedPeerBytes += 1000;
          const http = row.roomHttp.viewers.find(viewer => viewer.role === "audience");
          http.originBodyBytes -= 1000;
          http.matchedMedia.http.at(-1)[1] -= 1000;
          viewer.swarmTrace.rows = [
            { k: "load", load: 1, at: 1000, sn: 8, level: 1, cc: 0, budgetGeometry: { durationMs: 2000 }, limitMs: 1500 },
            { k: "xfer", op: "start", load: 1, at: 1001, deadline: 1800, size: 8000, pieceSize: 1000, pieces: 8,
              holders: [[1, 1]], qualificationAdaptivePeerWindowMs: 800, out: { finished: false,
                c: [{ t: "request", peer: 1, p: [0, 1] }, { t: "origin", p: [1, 8] }] } },
            { k: "xfer", op: "delivered", load: 1, at: 1300, source: 1, p: [0, 1], bytes: 1000, out: { c: [] } },
          ];
          if (setting === "measured") {
            const [, start, delivered] = viewer.swarmTrace.rows;
            start.deadline = 2500;
            start.qualificationAdaptivePeerWindowMs = 1500;
            start.qualificationAdaptivePeerWindowDecision = { policy: "measured", shortMs: 800, normalMs: 1500,
              sampleAgeMs: 500, shortPieces: 2, normalPieces: 4 };
            delivered.at = 1900;
          }
          if (measured) {
            const delivered = viewer.swarmTrace.rows.at(-1).at;
            viewer.swarmTrace.rows.splice(2, 0, { k: "request", load: 1, at: delivered - 1, holder: 1, range: [0, 1],
              outcome: "payload", expectedBytes: 1000, receivedBytes: 1000 });
            viewer.swarmTrace.rows.push({ k: "xferFinish", load: 1, at: delivered + 1, delivered: true,
              verifiedBytes: 8000, originBytes: 7000 });
          }
        }
      }
    }
  }
  return measured ? { bounded: off, measured: on } : { off, on };
}

test("bounded sustained adaptive comparison requires all sixteen five-minute windows", () => {
  const source = fixture({ sustained: true }), campaign = boundedCampaign(source);
  const score = summarizeSapflowAdaptiveProbe(source, campaign, { bounded: true });
  assert.equal(score.execution.ok, true, JSON.stringify(score.execution));
  assert.equal(score.ok, true);
  assert.equal(score.sustained, true);
  assert.equal(score.observationMs, 300_000);
  assert.equal(score.packagers.ffmpeg[1].completedBoundedRange, true);
  campaign.on.ffmpeg.trials[3].cutoffEpochMs -= 1;
  const incomplete = summarizeSapflowAdaptiveProbe(source, campaign, { bounded: true });
  assert.equal(incomplete.execution.separateWindows, false);
  assert.equal(incomplete.ok, false);
});

test("measured adaptive comparison qualifies exposure independently of origin savings", () => {
  for (const sustained of [false, true]) {
    const source = fixture({ sustained }), campaign = boundedCampaign(source, { sustained, measured: true });
    const summary = summarizeSapflowAdaptiveProbe(source, campaign, { measured: true });
    assert.equal(summary.ok, true, JSON.stringify(summary.execution));
    assert.equal(summary.strictPlayback, true);
    assert.equal(summary.policyExposure, true);
    assert.equal(summary.verifiedOriginImprovement, false);
    assert.deepEqual(summary.exposureByPackager, { sapflow: true, ffmpeg: true });
    assert.deepEqual(summary.packagers.ffmpeg[0].originHttp.matchedBytes,
      { off: 18_000, on: 18_000, delta: 0 });
    assert.equal(summary.packagers.ffmpeg[0].measuredExposure.extensions[0].deliveredAfterShortDeadline, 1);
    assert.equal(summary.sustained, sustained || undefined);
  }
});

test("measured policy requires real extended deadlines on matched media in each packager", () => {
  const source = fixture(), campaign = boundedCampaign(source, { sustained: false, measured: true });
  const audienceTraces = campaign.measured.ffmpeg.trials.filter(row => row.engine === "relayswarm")
    .map(row => row.viewers.find(viewer => viewer.role === "audience").swarmTrace.rows);
  for (const [, start] of audienceTraces) start.deadline = 1800;
  const unapplied = summarizeSapflowAdaptiveProbe(source, campaign, { measured: true });
  assert.equal(unapplied.ok, false);
  assert.equal(unapplied.policyExposure, false);
  assert.equal(unapplied.packagers.ffmpeg[0].originHttp.matchedBytes.delta, 0);

  for (const [load, start] of audienceTraces) {
    start.deadline = 2500;
    load.sn = 9;
  }
  const otherObject = summarizeSapflowAdaptiveProbe(source, campaign, { measured: true });
  assert.equal(otherObject.comparable, true);
  assert.equal(otherObject.policyExposure, false);
  assert.deepEqual(otherObject.exposureByPackager, { sapflow: true, ffmpeg: false });
});

test("measured policy refuses missing payload and invalid prior sample geometry", () => {
  for (const alter of [
    rows => { rows[1].qualificationAdaptivePeerWindowDecision.sampleAgeMs = 30_001; },
    rows => { rows[1].qualificationAdaptivePeerWindowDecision.shortPieces = 1; },
    rows => { rows[1].qualificationAdaptivePeerWindowDecision.normalPieces = 8; },
    rows => { rows[2].outcome = "abort"; },
    rows => { rows.at(-1).originBytes = 8000; },
  ]) {
    const source = fixture(), campaign = boundedCampaign(source, { sustained: false, measured: true });
    for (const row of campaign.measured.ffmpeg.trials.filter(row => row.engine === "relayswarm")) {
      alter(row.viewers.find(viewer => viewer.role === "audience").swarmTrace.rows);
    }
    const summary = summarizeSapflowAdaptiveProbe(source, campaign, { measured: true });
    assert.equal(summary.policyExposure, false, alter.toString());
    assert.equal(summary.packagers.ffmpeg[0].originHttp.matchedBytes.delta, 0);
  }
});

test("measured policy preserves both strict playback and signed traffic when quality is red", () => {
  const source = fixture(), campaign = boundedCampaign(source, { sustained: false, measured: true });
  const arm = campaign.measured.ffmpeg.trials[1];
  const [donor] = arm.viewers;
  donor.droppedFrames = 1;
  donor.observationQuality.lastDroppedFrames = 1;
  donor.observationQuality.terminalDroppedFrames = 1;
  const http = arm.roomHttp.viewers.find(viewer => viewer.role === "audience");
  http.matchedMedia.http.at(-1)[1] += 500;
  http.originBodyBytes += 500;
  const summary = summarizeSapflowAdaptiveProbe(source, campaign, { measured: true });
  assert.equal(summary.ok, false);
  assert.equal(summary.comparable, true);
  assert.equal(summary.strictPlayback, false);
  assert.equal(summary.policyExposure, true);
  assert.equal(summary.packagers.ffmpeg[0].originHttp.wholeBytes.delta, 500);
  assert.equal(summary.packagers.ffmpeg[0].originHttp.matchedBytes.delta, 500);
});
