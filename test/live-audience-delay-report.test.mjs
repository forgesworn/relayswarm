import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { summarizeLiveAudienceDelay } from "./live-audience-delay-report.mjs";
import { summarizeLiveAudienceHorizon } from "./live-audience-horizon-report.mjs";
import { SUSTAINED_LIVE_WINDOW_MS, summarizeLiveEngineComparison } from "./live-engine-comparison-report.mjs";
import { attributeFrameDropSegments, installLiveAudienceHorizon } from "./support/live-audience-horizon-probe.mjs";

const WINDOW_MS = 30_000;
const visible = { documentState: "visible", videoCssVisible: true, videoIntersection: 1 };

function receipt(repeats = 1, observationMs = WINDOW_MS) {
  const trials = [];
  for (let trial = 1; trial <= repeats; trial++) {
    for (const delaySeconds of [0, 3]) {
      const publicationEpochMs = 1_800_000_000_000 + trial * 120_000 + delaySeconds * 20_000 + 0.125;
      const cutoffEpochMs = publicationEpochMs + observationMs;
      const timeline = Array.from({ length: observationMs / 2000 }, (_, index) => ({ atEpochMs: publicationEpochMs + index * 2000 + (index ? 20 : 0),
        publishedSegments: index + 8, firstSequence: Math.max(0, index - 4), lastSequence: index + 7, driftMs: index ? 20 : 0 }));
      trials.push({ trial, delaySeconds, failures: [], cutoffEpochMs,
        publication: { publicationEpochMs, publishedSegments: timeline.at(-1).publishedSegments, segmentMs: 2000, timeline, error: null, exhausted: false },
        viewers: ["donor", "audience"].map(role => {
          const audience = role === "audience";
          const targetLatencyMs = audience && delaySeconds === 3 ? 11_000 : 8000;
          return { role, targetLatencyMs, firstFrameMs: 400, firstFrameEpochMs: publicationEpochMs + 400,
            stalls: 0, stalledMs: 0, droppedFrames: 0, fatalErrors: 0,
            visibility: { atClick: { ...visible }, atCapture: { ...visible } },
            fourKWindow: { horizonMs: observationMs, coveredMs: observationMs, fourKMs: observationMs * 0.9 },
            liveLagSamples: Array.from({ length: observationMs / 1000 }, (_, index) => ({ atEpochMs: publicationEpochMs + (index + 1) * 1000,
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
  return { v: 1, plan: { repeats, observationMs }, trials, failures: [] };
}

function receiptWithMatchedMedia(repeats = 1, observationMs = WINDOW_MS) {
  const input = receipt(repeats, observationMs);
  input.v = 2;
  const objectSize = 6_000_000;
  input.media = { sha256: "a".repeat(64), objects: [[1, 4, objectSize], [1, 5, objectSize], [1, 6, objectSize]] };
  for (const { delaySeconds, viewers, roomHttp } of input.trials) {
    if (delaySeconds === 0) viewers.find(viewer => viewer.role === "audience").verifiedPeerBytes = 1_000_000;
    for (const sample of roomHttp.viewers) {
      const audience = sample.role === "audience";
      const id = audience ? 1 : 0;
      const commonBodyBytes = audience ? (delaySeconds === 0 ? 5_000_000 : 2_000_000) : objectSize;
      sample.originRequests = 21;
      sample.matchedMedia = { acceptedBefore: 1, acceptedAfter: 1, accepted: [[id, objectSize]],
        http: [[id, commonBodyBytes, 1], [2, sample.originBodyBytes - commonBodyBytes, 20]] };
    }
  }
  return input;
}

function capReceipt(row, peerRoom) {
  const capture = (epochMs, traffic) => ({ qdisc: { ok: true, operation: "readback", namespaceInode: "101", interfaces: ["lo", "peer0"],
    qdiscReadStartedEpochMs: epochMs, qdiscReadFinishedEpochMs: epochMs + 10,
    profile: { id: "fixture-donor-peer-link-10mbit", capBitsPerSecond: 10_000_000, device: "peer0",
      selector: { direction: "egress", traffic: "all" } },
    qdiscs: [{ root: true, handle: "10:", kind: "tbf", bytes: traffic * 1000, packets: traffic, drops: 0, overlimits: traffic }] } });
  const path = expected => ({ supported: true, dropped: 0, status: peerRoom ? "expected" : "no-connection", observations: [],
    beforeCutoff: { expected }, terminalRead: { sampled: true, cutoffEpochMs: row.cutoffEpochMs } });
  return { before: capture(row.cutoffEpochMs - 500, 0), after: capture(row.cutoffEpochMs + 5, peerRoom ? 50 : 0),
    paths: { donor: path({ sent: peerRoom ? 900 : 0 }), audience: path({ received: peerRoom ? 900 : 0 }) },
    browserVersions: { donor: "158.0", audience: "158.0" }, teardown: { ok: true, namespacesRemoved: 2 } };
}

test("engine comparison checks actual lag and scopes Novage whole-peer bytes to the accepted HTTP window", () => {
  const input = receiptWithMatchedMedia();
  const [, relayswarm] = input.trials;
  const origin = { ...structuredClone(relayswarm), engine: "origin" };
  Object.assign(relayswarm, { engine: "relayswarm" });
  const novage = { ...structuredClone(relayswarm), engine: "novage", tracker: { forwardedAnswers: 1 } };
  input.trials = [origin, relayswarm, novage];
  for (const row of input.trials) for (const viewer of row.viewers) viewer.visibleThroughout = true;
  const originAudienceHttp = origin.roomHttp.viewers.find(viewer => viewer.role === "audience");
  originAudienceHttp.matchedMedia.http[0][1] += 4_000_000;
  originAudienceHttp.originBodyBytes += 4_000_000;
  const novageAudienceHttp = novage.roomHttp.viewers.find(viewer => viewer.role === "audience");
  const { matchedMedia } = novageAudienceHttp;
  matchedMedia.http[0][1] = 0;
  novageAudienceHttp.originBodyBytes -= 2_000_000;
  const [donor, audience] = novage.viewers;
  const validated = [{ id: 1, epochMs: novage.cutoffEpochMs - 1 }];
  donor.novage = { upload: true, downloadedBytes: 0, queuedUploadBytes: 6_000_000, peerConnects: 1 };
  audience.novage = { upload: false, downloadedBytes: 8_000_000, queuedUploadBytes: 0, peerConnects: 1, validated };
  const score = () => summarizeLiveEngineComparison(input);
  let summary = score();
  assert.equal(summary.execution.ok, true);
  assert.equal(summary.uploadLimitsEquivalent, false);
  assert.equal(summary.comparisons[0].controls.novage.comparableLag, true);
  assert.equal(summary.comparisons[0].controls.novage.playbackQuality, true);
  assert.equal(summary.comparisons[0].controls.novage.matchedOriginBodies.matchedDeltaBytes, -6_000_000);
  assert.deepEqual(summary.comparisons[0].novageWholePeerMedia, { objects: 1, bytes: 6_000_000 });

  const capped = structuredClone(input);
  capped.plan.profile = "equal-peer-egress";
  for (const row of capped.trials) {
    const peerRoom = row.engine !== "origin";
    row.egress = capReceipt(row, peerRoom);
    if (!peerRoom) for (const viewer of row.viewers) viewer.verifiedPeerBytes = 0;
  }
  const scoreCap = () => summarizeLiveEngineComparison(capped);
  assert.equal(scoreCap().peerNetworkCapVerified, true);
  assert.equal(scoreCap().uploadLimitsEquivalent, false);
  const candidateEgress = capped.trials[1].egress;
  candidateEgress.paths.audience.beforeCutoff.expected.received = 0;
  assert.equal(scoreCap().peerNetworkCapVerified, false);
  candidateEgress.paths.audience.beforeCutoff.expected.received = 900;
  candidateEgress.paths.audience.status = "unassessed";
  assert.equal(scoreCap().peerNetworkCapVerified, true);
  assert.equal(scoreCap().comparisons[0].egress.relayswarm.fullyAttributed, false);
  const { qdisc } = candidateEgress.after;
  qdisc.qdiscReadFinishedEpochMs += 500;
  assert.equal(scoreCap().peerNetworkCapVerified, false);
  qdisc.qdiscReadFinishedEpochMs -= 500;
  candidateEgress.after.qdisc.namespaceInode = "102";
  assert.equal(scoreCap().peerNetworkCapVerified, false);

  validated[0].epochMs += 2;
  donor.liveLagSamples.forEach(sample => { sample.latencyMs += 1200; });
  summary = score();
  assert.equal(summary.execution.ok, true);
  assert.equal(summary.comparisons[0].controls.novage.comparableLag, false);
  assert.deepEqual(summary.comparisons[0].novageWholePeerMedia, { objects: 0, bytes: 0 });
  novageAudienceHttp.matchedMedia = null;
  assert.equal(score().execution.ok, false);
  novageAudienceHttp.matchedMedia = matchedMedia;
  audience.novage.queuedUploadBytes = 1;
  assert.equal(score().execution.ok, false);
  audience.novage.queuedUploadBytes = 0;
  novage.delaySeconds = 0;
  assert.equal(score().execution.ok, false);
  novage.delaySeconds = 3;
  novage.tracker.forwardedAnswers = 0;
  assert.equal(score().execution.ok, false);
});

function sustainedReceipt(repeats = 1, observationMs = SUSTAINED_LIVE_WINDOW_MS) {
  const input = receiptWithMatchedMedia(repeats, observationMs);
  input.plan = { ...input.plan, sustained: true, profile: "equal-peer-egress", engines: ["origin", "relayswarm"] };
  input.trials = input.trials.filter(row => row.delaySeconds === 3).flatMap(relayswarm => {
    const origin = { ...structuredClone(relayswarm), engine: "origin" };
    relayswarm.engine = "relayswarm";
    const originAudience = origin.roomHttp.viewers.find(viewer => viewer.role === "audience");
    originAudience.matchedMedia.http[0][1] += 4_000_000;
    originAudience.originBodyBytes += 4_000_000;
    return relayswarm.trial % 2 ? [origin, relayswarm] : [relayswarm, origin];
  });
  const first = input.trials[0].publication.publicationEpochMs;
  for (const [index, row] of input.trials.entries()) {
    const peerRoom = row.engine === "relayswarm";
    const offsetMs = first + index * (observationMs + 1000) - row.publication.publicationEpochMs;
    row.publication.publicationEpochMs += offsetMs;
    row.cutoffEpochMs += offsetMs;
    for (const tick of row.publication.timeline) tick.atEpochMs += offsetMs;
    for (const viewer of row.viewers) {
      viewer.visibleThroughout = true;
      viewer.firstFrameEpochMs += offsetMs;
      for (const sample of viewer.liveLagSamples) sample.atEpochMs += offsetMs;
      if (!peerRoom) viewer.verifiedPeerBytes = 0;
    }
    row.egress = capReceipt(row, peerRoom);
  }
  return input;
}

test("sustained engine comparison requires the complete capped pair and scores playback and savings separately", () => {
  const input = sustainedReceipt();
  const [, relayswarm] = input.trials;
  const score = () => summarizeLiveEngineComparison(input);
  const passing = score();
  assert.deepEqual(passing.execution, { ok: true, expectedArms: 2, completeArms: 2, issues: [] });
  assert.equal(passing.sustainedOutcome, "pass");
  assert.deepEqual(Object.keys(passing.comparisons[0].controls), ["relayswarm"]);
  const audience = relayswarm.viewers.find(viewer => viewer.role === "audience");
  audience.droppedFrames++;
  assert.equal(score().execution.ok, true);
  assert.equal(score().sustainedOutcome, "fail");
  audience.droppedFrames--;
  audience.verifiedPeerBytes = 0;
  assert.equal(score().sustainedOutcome, "fail");
  input.trials.pop();
  assert.equal(score().sustainedOutcome, "incomplete");
  input.trials.push(relayswarm, { ...relayswarm, engine: "novage" });
  assert.equal(score().sustainedOutcome, "incomplete");
  input.trials.pop();
  input.plan.observationMs = WINDOW_MS;
  assert.equal(score().sustainedOutcome, "incomplete");
});

test("two sustained repeats require four serial arms in reversed order on one Chrome build", () => {
  const input = sustainedReceipt(2);
  const [, , secondPeer, secondOrigin] = input.trials;
  const score = () => summarizeLiveEngineComparison(input);
  const passing = score();
  assert.deepEqual(passing.execution, { ok: true, expectedArms: 4, completeArms: 4, issues: [] });
  assert.equal(passing.sustainedOutcome, "pass");
  assert.deepEqual(passing.comparisons.map(pair => pair.sustainedOutcome), ["pass", "pass"]);

  secondPeer.viewers[1].droppedFrames++;
  assert.equal(score().execution.ok, true);
  assert.deepEqual(score().comparisons.map(pair => pair.sustainedOutcome), ["pass", "fail"]);
  assert.equal(score().sustainedOutcome, "fail");
  secondPeer.viewers[1].droppedFrames--;

  input.trials.pop();
  assert.equal(score().sustainedOutcome, "incomplete");
  input.trials.push(secondOrigin);

  for (const row of [secondPeer, secondOrigin]) row.egress.browserVersions = { donor: "159.0", audience: "159.0" };
  assert.match(score().execution.issues.join("\n"), /different Chrome builds across repeats/u);
  for (const row of [secondPeer, secondOrigin]) row.egress.browserVersions = { donor: "158.0", audience: "158.0" };

  input.trials.splice(2, 2, secondOrigin, secondPeer);
  assert.match(score().execution.issues.join("\n"), /serial arms in reversed order/u);
  input.trials.splice(2, 2, secondPeer, secondOrigin);
  input.trials[1].cutoffEpochMs = secondPeer.publication.publicationEpochMs + 1;
  assert.match(score().execution.issues.join("\n"), /serial arms in reversed order/u);
});

test("adaptive delivery scores two capped 8s/8s pairs and preserves measured quality failures", () => {
  const input = sustainedReceipt(2, WINDOW_MS);
  delete input.plan.sustained;
  Object.assign(input.plan, { adaptiveDelivery: true, targetLatencySeconds: { donor: 8, audience: 8 } });
  for (const row of input.trials) {
    row.delaySeconds = 0;
    const [donor, audience] = row.viewers;
    audience.targetLatencyMs = 8000;
    for (const sample of audience.liveLagSamples) sample.latencyMs -= 3000;
    donor.uploadedBytes = row.engine === "origin" ? 0 : 4_000_000;
    audience.verifiedPeerBytes = row.engine === "origin" ? 0 : 4_000_000;
  }
  const [firstOrigin, firstPeer, secondPeer, secondOrigin] = input.trials;
  const score = () => summarizeLiveEngineComparison(input);
  const passing = score();
  assert.deepEqual(passing.execution, { ok: true, expectedArms: 4, completeArms: 4, issues: [] });
  assert.equal(passing.peerNetworkCapVerified, true);
  assert.equal(passing.adaptiveDeliveryOutcome, "pass");
  assert.ok(!Object.hasOwn(passing, "sustainedOutcome"));
  assert.deepEqual(passing.comparisons.map(pair => pair.verifiedAudiencePeerBytes), [4_000_000, 4_000_000]);
  assert.deepEqual(passing.comparisons.map(pair => pair.controls.relayswarm.matchedOriginBodies.matchedDeltaBytes), [-4_000_000, -4_000_000]);

  secondPeer.viewers[1].droppedFrames = 1;
  const measuredRed = score();
  assert.equal(measuredRed.execution.ok, true);
  assert.equal(measuredRed.adaptiveDeliveryOutcome, "fail");
  assert.deepEqual(measuredRed.comparisons.map(pair => pair.adaptiveDeliveryOutcome), ["pass", "fail"]);
  assert.equal(measuredRed.comparisons[1].controls.relayswarm.playbackQuality, false);
  assert.equal(measuredRed.comparisons[1].controls.relayswarm.roomOriginBodyDeltaBytes, -4_000_000);

  delete secondPeer.egress.paths.audience.terminalRead;
  const incomplete = score();
  assert.equal(incomplete.execution.completeArms, 3);
  assert.match(incomplete.execution.issues.join("\n"), /incomplete calibrated peer egress/u);
  assert.equal(incomplete.adaptiveDeliveryOutcome, "incomplete");
  assert.equal(incomplete.comparisons[1].adaptiveDeliveryOutcome, "incomplete");
  assert.equal(incomplete.comparisons[1].controls.relayswarm.playbackQuality, false);
  secondPeer.egress.paths.audience.terminalRead = { sampled: true, cutoffEpochMs: secondPeer.cutoffEpochMs };

  secondPeer.failures.push("Non-playback capture failed");
  const captureFailed = score();
  assert.match(captureFailed.execution.issues.join("\n"), /Non-playback capture failed/u);
  assert.equal(captureFailed.adaptiveDeliveryOutcome, "incomplete");
  assert.equal(captureFailed.comparisons[1].controls.relayswarm.playbackQuality, false);
  secondPeer.failures.pop();

  firstOrigin.viewers[0].uploadedBytes = 1;
  assert.match(score().execution.issues.join("\n"), /peer traffic counters contradict/u);
  firstOrigin.viewers[0].uploadedBytes = 0;
  input.trials = [firstOrigin, firstPeer, secondOrigin, secondPeer];
  assert.match(score().execution.issues.join("\n"), /serial arms in reversed order/u);
  input.trials = [firstOrigin, firstPeer, secondPeer, secondOrigin];
  input.plan.targetLatencySeconds.audience = 11;
  assert.match(score().execution.issues.join("\n"), /8s targets in both seats/u);
});

function horizonReceipt() {
  const input = receiptWithMatchedMedia(2);
  input.plan.profile = "equal-peer-egress";
  input.trials = input.trials.filter(row => row.delaySeconds === 3).flatMap(stock => [stock, structuredClone(stock)]);
  for (const [index, row] of input.trials.entries()) {
    const treatment = (index % 2) === 1;
    row.horizon = treatment ? "audience-6s" : "stock";
    row.engine = "relayswarm";
    row.egress = capReceipt(row, true);
    for (const viewer of row.viewers) {
      const audience = viewer.role === "audience", cap = treatment && audience;
      const config = { maxBufferLength: cap ? 6 : 20, maxMaxBufferLength: cap ? 6 : 30, liveSyncDuration: audience ? 11 : 8,
        autoLevelEnabled: true, enableWorker: true };
      const reason = cap ? "have-at-entry" : "have-after-wait";
      Object.assign(viewer, { mode: "peer-first", serving: !audience, uploadLimit: 1_250_000, warmAheadEnabled: false,
        core: "ready", steadyPeerWindow: false, visibleThroughout: true,
        acquisitionHorizon: { initial: { ...config }, terminal: { ...config }, mounts: 1, dropped: 0,
          loads: [{ atEpochMs: row.cutoffEpochMs - 1000, sequence: 5, level: 1, discontinuity: 0,
            playing: true, fragmentStart: 12, currentTime: cap ? 8 : 4 }] },
        peerTimeline: { eligibility: { dropped: 0, records: [{ reason, matchingHave: true }],
          counters: { "have-at-entry": Number(cap), "have-after-wait": Number(!cap) } } } });
      if (cap) viewer.verifiedPeerBytes += 1_000_000;
    }
    if (treatment) {
      const audience = row.roomHttp.viewers.find(viewer => viewer.role === "audience");
      audience.matchedMedia.http[0][1] -= 1_000_000;
      audience.originBodyBytes -= 1_000_000;
    }
  }
  return input;
}

test("audience horizon joins unique playing demands for the same rendition, continuity and sequence", () => {
  const input = horizonReceipt();
  const room = input.trials[0];
  const [donor, audience] = room.viewers;
  const at = room.cutoffEpochMs - 2000;
  const load = (sequence, ms, { level = 1, discontinuity = 0, playing = true } = {}) => ({
    sequence, level, discontinuity, playing, atEpochMs: at + ms, fragmentStart: 12, currentTime: 4,
  });
  donor.acquisitionHorizon.loads = [
    load(5, 0), load(6, 100, { playing: false }), load(6, 120), load(7, 200), load(8, 300),
    load(9, 400, { playing: false }), load(10, 500, { discontinuity: 1 }), load(15, 600, { level: 0 }),
  ];
  audience.acquisitionHorizon.loads = [
    load(5, 10), load(6, 150), load(7, 205, { level: 0 }), load(8, 310, { discontinuity: 1 }),
    load(9, 480), load(10, 495, { discontinuity: 1 }), load(15, 700, { level: 0 }),
  ];
  const { execution, comparison } = summarizeLiveAudienceHorizon(input);
  assert.equal(execution.ok, true);
  assert.deepEqual(comparison.pairs[0].stock.matchedDemand, {
    repeatedObjects: 1,
    renditions: [
      { level: 0, objects: 1, audienceMinusDonorMs: { min: 100, p50: 100, max: 100 } },
      { level: 1, objects: 2, audienceMinusDonorMs: { min: -5, p50: -5, max: 10 } },
    ],
  });
});

test("audience horizon compares the same-role accepted media and observable lag under the same calibrated cap", () => {
  const input = horizonReceipt();
  const score = () => summarizeLiveAudienceHorizon(input);
  const summary = score();
  assert.equal(summary.execution.ok, true);
  assert.equal(summary.comparison.status, "pass");
  const [pair] = summary.comparison.pairs;
  assert.equal(pair.roomOriginBodyBytes.delta, -1_000_000);
  assert.equal(pair.matched.commonBodyBytes.delta, -1_000_000);
  assert.equal(pair.matched.viewers.find(viewer => viewer.role === "donor").commonBodyBytes.delta, 0);
  assert.equal(pair.entryHaveDecisions.delta, 1);
  assert.equal(pair.audienceAcquisitionLeadP50Ms.delta, -4000);
  assert.equal(pair.lag.audience.p95Ms.delta, 0);

  const candidate = input.trials[1], audience = candidate.viewers.find(viewer => viewer.role === "audience");
  audience.droppedFrames = 1;
  assert.equal(score().execution.ok, true);
  assert.equal(score().comparison.pairs[0].quality, "fail");
  assert.equal(score().comparison.status, "fail");
  audience.droppedFrames = 0;
  audience.liveLagSamples.forEach(sample => { sample.latencyMs += 1200; });
  assert.equal(score().comparison.pairs[0].lagStatus, "fail");
  audience.liveLagSamples.forEach(sample => { sample.latencyMs -= 1200; });
  const http = candidate.roomHttp.viewers.find(viewer => viewer.role === "audience");
  http.originBodyBytes += 2_000_000;
  http.matchedMedia.http[1][1] += 2_000_000;
  assert.equal(score().comparison.pairs[0].matched.commonBodyBytes.delta, -1_000_000);
  assert.equal(score().comparison.pairs[0].roomOriginBodyBytes.delta, 1_000_000);
  assert.equal(score().comparison.status, "fail");
});

test("audience horizon treats capped-arm divergence and missing evidence separately", () => {
  const input = horizonReceipt();
  const score = () => summarizeLiveAudienceHorizon(input);
  const candidate = input.trials[1], donor = candidate.viewers.find(viewer => viewer.role === "donor");
  const audience = candidate.viewers.find(viewer => viewer.role === "audience");
  audience.peerTimeline.eligibility.dropped = 1;
  assert.equal(score().execution.ok, true);
  assert.equal(score().comparison.status, "incomplete");
  audience.peerTimeline.eligibility.dropped = 0;
  donor.acquisitionHorizon.terminal.maxMaxBufferLength = 6;
  assert.equal(score().execution.ok, false);
  donor.acquisitionHorizon.terminal.maxMaxBufferLength = 30;
  audience.acquisitionHorizon.loads[0].atEpochMs = candidate.cutoffEpochMs + 1;
  assert.equal(score().execution.ok, false);
  audience.acquisitionHorizon.loads[0].atEpochMs = candidate.cutoffEpochMs;
  candidate.egress.paths.audience.beforeCutoff.expected.received = 0;
  assert.equal(score().execution.ok, false);
  candidate.egress.paths.audience.beforeCutoff.expected.received = 900;
  input.trials.pop();
  assert.equal(score().execution.ok, false);
  assert.equal(score().comparison.status, "incomplete");
});

test("audience horizon probe changes the treatment buffer and captures ABR within the observation window", () => {
  for (const capAudience of [false, true]) {
    let now = 10;
    const handlers = new Map();
    const window = { playbackQualificationBounds: { publicationEpochMs: 1000, cutoffEpochMs: 1100 } };
    runInNewContext(`(${installLiveAudienceHorizon.toString()})(config)`, { window,
      config: { capAudience, recordLadder: true, sustained: capAudience },
      performance: { timeOrigin: 1000, now: () => now } });
    const hls = { config: { maxBufferLength: 20, maxMaxBufferLength: 30, liveSyncDuration: 11, unrelated: 7 },
      autoLevelEnabled: true, bandwidthEstimate: 35_000_000,
      levels: [{ width: 1280, height: 720 }, { width: 3840, height: 2160, maxBitrate: 30_000_000, averageBitrate: 25_000_000 }],
      on: (event, record) => handlers.set(event, data => record(event, data)) };
    window.observeQualificationStartup(hls, { FRAG_LOADING: "loading", FRAG_LOADED: "loaded", FRAG_BUFFERED: "buffered",
      FRAG_LOAD_EMERGENCY_ABORTED: "emergency", ERROR: "error" });
    assert.deepEqual(hls.config, { maxBufferLength: capAudience ? 6 : 20, maxMaxBufferLength: capAudience ? 6 : 30,
      liveSyncDuration: 11, unrelated: 7 });
    const frag = { type: "main", sn: 1, level: 1, cc: 0, start: 4, stats: { loading: { start: 9.5 } } };
    handlers.get("loading")({ frag });
    handlers.get("emergency")({ frag });
    handlers.get("emergency")({ frag, part: {} });
    now = 11;
    handlers.get("loaded")?.({ frag });
    now = 12;
    hls.bandwidthEstimate = 34_000_000;
    handlers.get("buffered")?.({ frag: { ...frag } });
    handlers.get("buffered")?.({ frag: { ...frag, stats: { ...frag.stats } } });
    now = 101;
    handlers.get("loading")({ frag });
    handlers.get("emergency")({ frag });
    handlers.get("loaded")?.({ frag });
    const result = window.playbackQualificationAudienceHorizon();
    assert.equal(result.initial.maxMaxBufferLength, capAudience ? 6 : 30);
    assert.equal(result.loads.length, 1);
    assert.equal(result.loads[0].atEpochMs, 1010);
    assert.equal(result.loads[0].loaderStatsStartEpochMs, 1009.5);
    assert.equal(result.loads[0].bandwidthEstimateBps, 35_000_000);
    assert.equal(result.loads[0].maxBitrateBps, 30_000_000);
    assert.equal(result.loads[0].averageBitrateBps, 25_000_000);
    assert.equal(result.emergencyAborts.length, 1);
    assert.equal(result.emergencyAborts[0].sequence, frag.sn);
    assert.equal(result.dropSegments, undefined);
    if (capAudience) {
      assert.equal(result.bandwidthEventsOmitted, 0);
      assert.deepEqual(structuredClone(result.bandwidthEvents.map(row =>
        [row.stage, row.atEpochMs, row.bandwidthEstimateBps, row.loadedAtEpochMs, row.sameFragment])), [
        ["loaded", 1011, 35_000_000, undefined, undefined],
        ["buffered", 1012, 34_000_000, 1011, false],
        ["buffered", 1012, 34_000_000, null, null],
      ]);
    } else {
      assert.equal(result.bandwidthEvents, undefined);
    }
  }
});

function dropSegmentProbe() {
  let now = 0;
  const handlers = new Map();
  const window = { playbackQualificationBounds: { publicationEpochMs: 1000, cutoffEpochMs: 1100 } };
  runInNewContext(`(${installLiveAudienceHorizon})(config)`, { window, config: { recordDropSegments: true },
    performance: { timeOrigin: 1000, now: () => now } });
  const hls = { config: {}, on: (event, record) => handlers.set(event, data => record(event, data)) };
  window.observeQualificationStartup(hls, { FRAG_LOADING: "loading", BUFFER_APPENDED: "append", MEDIA_DETACHING: "detach" });
  return {
    append(at, frag, spans, type = "video", part) {
      now = at;
      const buffered = { length: spans.length, start: index => spans[index][0], end: index => spans[index][1] };
      handlers.get("append")({ frag, part, type, timeRanges: { [type]: buffered } });
    },
    detach(at) { now = at; handlers.get("detach")(); },
    read: () => structuredClone(window.playbackQualificationAudienceHorizon()),
  };
}

const videoFragment = (sn, level, cc, startPTS, endPTS) => ({ type: "main", sn, level, cc,
  elementaryStreams: { video: { startPTS, endPTS }, audiovideo: { startPTS, endPTS } } });
const presentedFrame = (mediaTime, presentationEpochMs, atEpochMs = presentationEpochMs + 1) =>
  ({ mediaTime, presentationEpochMs, atEpochMs });

test("drop diagnostic endpoints resolve only unique video PTS available at frame submission", () => {
  const probe = dropSegmentProbe();
  const hd = videoFragment(13, 0, 0, 3.75, 4.5);
  const uhd = videoFragment(14, 1, 1, 4.25, 5);
  probe.append(10, hd, [[3, 4.25]]);
  probe.append(20, hd, [[3.8, 4.25]]); // A second append of the same fragment stays one identity.
  probe.append(50, uhd, [[4.25, 6]], "audiovideo");
  probe.append(75, videoFragment(15, 0, 1, 4.9, 5.3), [[4.9, 5.3]]);
  probe.append(80, uhd, [[4.25, 6]], "audio");
  probe.append(90, { ...uhd, type: "audio" }, [[4.25, 6]]);
  probe.append(91, { ...uhd, gap: true }, [[4.25, 6]]);
  probe.append(92, { ...uhd, sn: "initSegment" }, [[4.25, 6]]);
  probe.append(93, uhd, [[4.25, 6]], "video", { index: 0 });
  probe.append(94, uhd, [[5, 6]]);
  probe.append(101, uhd, [[4.25, 6]]);
  const horizon = probe.read();
  assert.deepEqual(horizon.dropSegments.rows.map(({ ranges }) => ranges), [
    [[3.75, 4.25]], [[3.8, 4.25]], [[4.25, 5]], [[4.9, 5.3]],
  ]);
  const frameDropDiagnostics = { samples: 90, unbracketedTerminalDelta: 1, brackets: [
    { before: presentedFrame(4.23, 1049, 1048.7), after: presentedFrame(4.25, 1055), readyState: 4 },
    { before: presentedFrame(4.93, 1074, 1077), after: presentedFrame(4.95, 1079) },
    { before: { atEpochMs: 1010 }, after: presentedFrame(3.6, 1059) },
    { before: presentedFrame(4.25, 1050, 1053), after: presentedFrame(4.75, 1099, 1101) },
    { before: presentedFrame(4.93, 1077, 1074), after: presentedFrame(5.01, 1077, 1074) },
  ] };
  const result = attributeFrameDropSegments(frameDropDiagnostics, horizon);
  const endpoint = point => [point.fragment, point.fragmentAttribution];
  const hdIdentity = { level: 0, sequence: 13, cc: 0 }, uhdIdentity = { level: 1, sequence: 14, cc: 1 };
  assert.deepEqual(result.brackets.map(({ before, after }) => [endpoint(before), endpoint(after)]), [
    [[hdIdentity, "unique"], [uhdIdentity, "unique"]],
    [[uhdIdentity, "unique"], [null, "ambiguous"]],
    [[null, "unavailable"], [null, "unavailable"]],
    [[null, "unavailable"], [null, "unavailable"]],
    [[null, "ambiguous"], [null, "unavailable"]],
  ]);
  assert.equal(result.samples, 90);
  assert.equal(result.unbracketedTerminalDelta, 1);
  assert.equal(result.brackets[0].readyState, 4);
  assert.equal(frameDropDiagnostics.brackets[0].after.fragment, undefined);
  assert.equal(attributeFrameDropSegments(frameDropDiagnostics, {}), frameDropDiagnostics);
  assert.equal(attributeFrameDropSegments(null, horizon), null);
});

test("drop fragment attribution stays unavailable after append overflow or media detach", () => {
  const probe = dropSegmentProbe();
  const fragment = videoFragment(13, 0, 0, 3.75, 4.5);
  const frameDropDiagnostics = { brackets: [{ before: presentedFrame(4, 1030), after: presentedFrame(4.03, 1060) }] };
  const attribute = horizon => attributeFrameDropSegments(frameDropDiagnostics, horizon).brackets[0].before.fragmentAttribution;
  probe.append(10, fragment, [[3, 4.5]]);
  const complete = probe.read();
  assert.equal(attribute(complete), "unique");
  assert.equal(attribute({ ...complete, mounts: 2 }), "unavailable");
  probe.detach(70);
  assert.equal(probe.read().dropSegments.detached, true);
  assert.equal(attribute(probe.read()), "unavailable");

  const overflow = dropSegmentProbe();
  for (let index = 0; index <= 384; index++) overflow.append(10, fragment, [[3, 4.5]]);
  const truncated = overflow.read();
  assert.equal(truncated.dropSegments.rows.length, 384);
  assert.equal(truncated.dropSegments.omitted, 1);
  assert.equal(attribute(truncated), "unavailable");
});

test("scores complete measured stagger pairs independently of receipt ordering", () => {
  const input = receipt(2);
  input.trials.reverse();
  const summary = summarizeLiveAudienceDelay(input);
  assert.deepEqual(summary.execution, { ok: true, expectedArms: 4, completeArms: 4, issues: [] });
  assert.equal(summary.comparison.ok, true);
  assert.equal(summary.comparison.status, "pass");
  assert.deepEqual(summary.comparison.matchedMedia, { status: "unavailable" });
  assert.deepEqual(summary.pairs.map(pair => pair.trial), [1, 2]);
  const [pair] = summary.pairs;
  assert.deepEqual(pair.matchedMedia, { status: "unavailable" });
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

test("does not lose a live-lag series to epoch rounding at the first frame", () => {
  const input = receipt();
  const viewer = input.trials[0].viewers[0];
  viewer.liveLagSamples.unshift({ atEpochMs: viewer.firstFrameEpochMs - 0.000244140625, latencyMs: 8000 });
  const lag = () => summarizeLiveAudienceDelay(input).pairs[0].lag.status;
  assert.equal(lag(), "pass");
  viewer.liveLagSamples[0].atEpochMs = viewer.firstFrameEpochMs - 0.01;
  assert.equal(lag(), "incomplete");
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

test("v2 matches accepted objects in two peer-first arms and reconciles signed common and residual HTTP bodies", () => {
  const input = receiptWithMatchedMedia();
  const candidateAudience = input.trials[1].roomHttp.viewers.find(viewer => viewer.role === "audience");
  const original = summarizeLiveAudienceDelay(input);
  assert.equal(original.execution.ok, true);
  assert.equal(original.comparison.ok, true);
  assert.equal(original.comparison.matchedMedia.status, "pass");
  assert.deepEqual(original.comparison.matchedMedia.commonBodyBytes, { control: 11_000_000, candidate: 8_000_000, delta: -3_000_000 });
  assert.deepEqual(original.comparison.matchedMedia.residualBodyBytes, { control: 195_000_000, candidate: 169_000_000, delta: -26_000_000 });
  assert.deepEqual(original.pairs[0].matchedMedia.viewers.map(({ role, commonObjects }) => [role, commonObjects]), [["donor", 1], ["audience", 1]]);

  candidateAudience.originBodyBytes += 30_000_000;
  candidateAudience.matchedMedia.http[1][1] += 30_000_000;
  const summary = summarizeLiveAudienceDelay(input);
  assert.equal(summary.execution.ok, true);
  assert.equal(summary.comparison.ok, false);
  assert.equal(summary.comparison.originHttp.status, "fail");
  assert.equal(summary.comparison.matchedMedia.status, "pass");
  assert.equal(summary.pairs[0].matchedMedia.commonBodyBytes.delta, -3_000_000);
  assert.equal(summary.pairs[0].matchedMedia.residualBodyBytes.delta, 4_000_000);
  assert.equal(summary.pairs[0].originHttp.bodyBytes.delta, 1_000_000);
});

test("v2 requires a strict common-body reduction in every pair even when total HTTP falls", () => {
  const input = receiptWithMatchedMedia(2);
  const room = input.trials[3].roomHttp;
  const viewer = room.viewers.find(row => row.role === "audience");
  viewer.matchedMedia.http[0][1] += 3_000_000;
  viewer.matchedMedia.http[1][1] -= 3_000_000;
  const summary = summarizeLiveAudienceDelay(input);
  assert.equal(summary.execution.ok, true);
  assert.equal(summary.comparison.originHttp.status, "pass");
  assert.equal(summary.comparison.matchedMedia.status, "fail");
  assert.equal(summary.comparison.matchedMedia.commonBodyBytes.delta, -3_000_000);
  assert.equal(summary.pairs[1].matchedMedia.commonBodyBytes.delta, 0);
  assert.equal(summary.comparison.ok, false);

  delete input.trials[0].roomHttp.viewers[0].matchedMedia;
  const missing = summarizeLiveAudienceDelay(input);
  assert.equal(missing.execution.ok, true);
  assert.equal(missing.pairs[1].matchedMedia.status, "fail");
  assert.deepEqual(missing.comparison.matchedMedia, { status: "incomplete", completePairs: 1, expectedPairs: 2,
    commonBodyBytes: null, residualBodyBytes: null });
});

test("v2 cannot match accepted objects across viewer roles", () => {
  const input = receiptWithMatchedMedia();
  const [audience, donor] = input.trials[1].roomHttp.viewers;
  [audience.matchedMedia.accepted, donor.matchedMedia.accepted] = [donor.matchedMedia.accepted, audience.matchedMedia.accepted];
  const summary = summarizeLiveAudienceDelay(input);
  assert.equal(summary.execution.ok, true);
  assert.equal(summary.comparison.ok, false);
  assert.equal(summary.comparison.matchedMedia.status, "incomplete");
  assert.deepEqual(summary.pairs[0].matchedMedia.viewers.map(({ role, reason }) => [role, reason]), [
    ["donor", "no-common-accepted-objects"], ["audience", "no-common-accepted-objects"],
  ]);
});

test("v2 leaves absent or invalid accepted-object accounting incomplete without marking execution failed", () => {
  for (const mutate of [input => { delete input.media; },
    (_, sample) => { delete sample.matchedMedia; },
    (_, sample) => { sample.matchedMedia.acceptedAfter++; },
    (_, sample) => { sample.matchedMedia.http[0][1]--; }]) {
    const input = receiptWithMatchedMedia();
    mutate(input, input.trials[0].roomHttp.viewers[0]);
    const summary = summarizeLiveAudienceDelay(input);
    assert.equal(summary.execution.ok, true);
    assert.equal(summary.comparison.originHttp.status, "pass");
    assert.equal(summary.comparison.matchedMedia.status, "incomplete");
    assert.equal(summary.comparison.matchedMedia.commonBodyBytes, null);
    assert.equal(summary.comparison.ok, false);
  }
});
