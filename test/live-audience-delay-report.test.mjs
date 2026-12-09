import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { summarizeLiveAudienceDelay } from "./live-audience-delay-report.mjs";
import { summarizeLiveAudienceHorizon } from "./live-audience-horizon-report.mjs";
import { PROJECTION_COMPARISON_KIND, PROJECTION_POLICIES, SUSTAINED_LIVE_WINDOW_MS, summarizeLiveEngineComparison } from "./live-engine-comparison-report.mjs";
import { installLiveAudienceHorizon, liveAudienceHorizonDemandLimit } from "./support/live-audience-horizon-probe.mjs";
import { projectionCorePins, readProjectionCores } from "./support/live-projection-core.mjs";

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

function sustainedReceipt(repeats = 1) {
  const input = receiptWithMatchedMedia(repeats, SUSTAINED_LIVE_WINDOW_MS);
  input.plan = { ...input.plan, sustained: true, profile: "equal-peer-egress", engines: ["origin", "relayswarm"] };
  input.trials = input.trials.filter(row => row.delaySeconds === 3).flatMap(relayswarm => {
    const origin = { ...structuredClone(relayswarm), engine: "origin" };
    relayswarm.engine = "relayswarm";
    const originAudience = origin.roomHttp.viewers.find(viewer => viewer.role === "audience");
    originAudience.matchedMedia.http[0][1] += 4_000_000;
    originAudience.originBodyBytes += 4_000_000;
    return relayswarm.trial % 2 ? [origin, relayswarm] : [relayswarm, origin];
  });
  spaceSustainedArms(input.trials);
  for (const row of input.trials) {
    const peerRoom = row.engine === "relayswarm";
    for (const viewer of row.viewers) {
      viewer.visibleThroughout = true;
      if (!peerRoom) viewer.verifiedPeerBytes = 0;
    }
    row.egress = capReceipt(row, peerRoom);
  }
  return input;
}

function spaceSustainedArms(trials) {
  const first = trials[0].publication.publicationEpochMs;
  for (const [index, row] of trials.entries()) {
    const offsetMs = first + index * (SUSTAINED_LIVE_WINDOW_MS + 1000) - row.publication.publicationEpochMs;
    row.publication.publicationEpochMs += offsetMs;
    row.cutoffEpochMs += offsetMs;
    for (const tick of row.publication.timeline) tick.atEpochMs += offsetMs;
    for (const viewer of row.viewers) {
      viewer.firstFrameEpochMs += offsetMs;
      for (const sample of viewer.liveLagSamples) sample.atEpochMs += offsetMs;
    }
  }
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

test("sustained engine comparison distinguishes invalid matched media from a different publication phase", () => {
  const input = sustainedReceipt();
  const [origin, relayswarm] = input.trials;
  const score = () => summarizeLiveEngineComparison(input);
  const audienceObject = input.media.objects[1];
  const sequence = audienceObject[1];
  audienceObject[1] = origin.publication.timeline.at(-1).lastSequence + 1;
  const incomplete = score();
  assert.equal(incomplete.execution.ok, false);
  assert.equal(incomplete.sustainedOutcome, "incomplete");
  assert.deepEqual(incomplete.comparisons[0].controls.relayswarm.matchedOriginBodies.viewers.find(viewer => viewer.role === "audience"),
    { role: "audience", status: "incomplete", reason: "outside-publication-window" });

  audienceObject[1] = sequence;
  for (const tick of relayswarm.publication.timeline) {
    tick.firstSequence++;
    tick.lastSequence++;
  }
  const different = score();
  assert.equal(different.execution.ok, true);
  assert.equal(different.sustainedOutcome, "fail");
  assert.equal(different.comparisons[0].controls.relayswarm.comparablePublication, false);
  assert.equal(different.comparisons[0].controls.relayswarm.matchedOriginBodies.publicationCohorts, null);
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

function projectionReceipt() {
  const input = sustainedReceipt(2);
  input.kind = PROJECTION_COMPARISON_KIND;
  input.source = { commit: "b".repeat(40), dirty: false };
  delete input.plan.engines;
  input.plan.projectionPolicies = PROJECTION_POLICIES;
  input.plan.coreBuilds = {
    legacy: { commit: "a".repeat(40), sha256: "a".repeat(64) },
    "size-scoped": { commit: input.source.commit, sha256: "b".repeat(64) },
  };
  for (const row of input.trials) {
    const legacy = row.engine === "origin";
    row.projectionPolicy = legacy ? "legacy" : "size-scoped";
    row.engine = "relayswarm";
    row.egress = capReceipt(row, true);
    if (legacy) {
      const audienceHttp = row.roomHttp.viewers.find(viewer => viewer.role === "audience");
      audienceHttp.matchedMedia.http[0][1] -= 2_000_000;
      audienceHttp.originBodyBytes -= 2_000_000;
      row.viewers.find(viewer => viewer.role === "audience").verifiedPeerBytes = 6_000_000;
    }
    for (const viewer of row.viewers) {
      Object.assign(viewer, { mode: "peer-first", serving: viewer.role === "donor", uploadLimit: 1_250_000,
        warmAheadEnabled: false, steadyPeerWindow: false, core: "ready" });
      viewer.projectionCore = { selection: "wasm", fallbacks: 0, sha256: input.plan.coreBuilds[row.projectionPolicy].sha256 };
      viewer.peerTimeline = { eligibility: { dropped: 4, sizeScopedProjectionRelaxed: legacy ? 0 : 2,
        counters: { "projected-late": 3 }, records: [
        { reason: "projected-late", matchingHave: false, projection: { stage: "entry" } },
        { reason: "projected-late", matchingHave: true, projection: { stage: "entry" } },
      ] } };
    }
  }
  return input;
}

test("projection preflight rejects a stale Core baseline and changed candidate bytes", async t => {
  const repo = mkdtempSync(join(tmpdir(), "relayswarm-projection-pins-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  git("init", "--quiet");
  const write = (path, value) => {
    const file = join(repo, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  const commit = message => {
    git("add", ".");
    git("-c", "user.name=Projection fixture", "-c", "user.email=projection@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const wasmPath = "src/browser/relayswarm-core.wasm";
  const link = "core/relayswarm-proto/src/link.rs";
  const legacy = Buffer.from("0061736d01000000", "hex");
  const name = Buffer.from("rs_sel_project_observed_at");
  // One exported function with an empty body. Both modules are valid WASM.
  const sized = Buffer.concat([legacy, Buffer.from([1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0,
    7, name.length + 4, 1, name.length]), name, Buffer.from([0, 0, 10, 4, 1, 2, 0, 0x0b])]);
  write(wasmPath, legacy);
  write(link, "old link");
  const stale = commit("Legacy before link fix");
  write(link, "fixed link");
  const baseline = commit("Same link policy as trial");
  write("core/relayswarm-proto/src/selection.rs", "size-scoped selection");
  write("core/relayswarm-wasm/src/lib.rs", "freshness export");
  write(wasmPath, sized);
  const source = { commit: commit("Size-scoped candidate"), dirty: false };

  const cores = await readProjectionCores(repo, source, baseline);
  const pins = projectionCorePins(cores);
  assert.deepEqual(cores.legacy.bytes, legacy);
  assert.deepEqual(cores["size-scoped"].bytes, sized);
  assert.deepEqual([pins.legacy.commit, pins["size-scoped"].commit], [baseline, source.commit]);
  assert.notEqual(pins.legacy.sha256, pins["size-scoped"].sha256);
  await assert.rejects(readProjectionCores(repo, source, stale), /differ only by the size-scoped selection sources/u);
  write(wasmPath, legacy);
  await assert.rejects(readProjectionCores(repo, source, baseline), /WASM must match the tracked bytes/u);
});

test("projection comparison requires the two pinned WASM builds to drive selection", () => {
  const input = projectionReceipt();
  const score = () => summarizeLiveEngineComparison(input);
  const passing = score();
  assert.deepEqual(passing.execution, { ok: true, expectedArms: 4, completeArms: 4, issues: [] });
  assert.equal(passing.sustainedOutcome, "pass");
  assert.equal(passing.uploadLimitsEquivalent, true);
  assert.equal(passing.comparisons[0].controls["size-scoped"].matchedOriginBodies.matchedDeltaBytes, -2_000_000);
  assert.deepEqual(passing.comparisons[0].projectionEvidence.legacy,
    { projectedLate: 3, evictedDecisions: 4, sizeScopedProjectionRelaxed: 0, retainedNoHaveEntryDeclines: 1 });
  assert.deepEqual(passing.comparisons[0].projectionGates, {
    sizeScopedDecisionObserved: true, audienceMatchedOriginReduced: true, audienceVerifiedPeerBytesIncreased: true,
  });
  const candidate = input.trials[1].viewers[1];
  const legacy = input.trials[0].viewers[1];
  const eligibility = candidate.peerTimeline.eligibility;
  delete eligibility.sizeScopedProjectionRelaxed;
  assert.equal(score().sustainedOutcome, "incomplete");
  eligibility.sizeScopedProjectionRelaxed = 0;
  assert.equal(score().execution.ok, true);
  assert.equal(score().sustainedOutcome, "fail");
  assert.equal(score().comparisons[0].projectionGates.sizeScopedDecisionObserved, false);
  eligibility.sizeScopedProjectionRelaxed = 2;
  legacy.peerTimeline.eligibility.sizeScopedProjectionRelaxed = 1;
  assert.equal(score().sustainedOutcome, "incomplete");
  legacy.peerTimeline.eligibility.sizeScopedProjectionRelaxed = 0;
  const originalPeerBytes = candidate.verifiedPeerBytes;
  candidate.verifiedPeerBytes = legacy.verifiedPeerBytes;
  assert.equal(score().sustainedOutcome, "fail");
  assert.equal(score().comparisons[0].projectionGates.audienceVerifiedPeerBytesIncreased, false);
  candidate.verifiedPeerBytes = originalPeerBytes;
  const [audienceHttp, donorHttp] = ["audience", "donor"].map(role =>
    input.trials[1].roomHttp.viewers.find(viewer => viewer.role === role));
  audienceHttp.matchedMedia.http[0][1] += 2_000_000;
  audienceHttp.originBodyBytes += 2_000_000;
  donorHttp.matchedMedia.http[0][1] -= 2_000_000;
  donorHttp.originBodyBytes -= 2_000_000;
  const donorSavingsOnly = score();
  assert.equal(donorSavingsOnly.execution.ok, true);
  assert.equal(donorSavingsOnly.comparisons[0].controls["size-scoped"].matchedOriginBodies.matchedDeltaBytes, -2_000_000);
  assert.equal(donorSavingsOnly.comparisons[0].projectionGates.audienceMatchedOriginReduced, false);
  assert.equal(donorSavingsOnly.sustainedOutcome, "fail");
  audienceHttp.matchedMedia.http[0][1] -= 2_000_000;
  audienceHttp.originBodyBytes -= 2_000_000;
  donorHttp.matchedMedia.http[0][1] += 2_000_000;
  donorHttp.originBodyBytes += 2_000_000;
  const core = { ...candidate.projectionCore };
  for (const wrong of [{ sha256: input.plan.coreBuilds.legacy.sha256 }, { selection: "js" }, { fallbacks: 1 }]) {
    candidate.projectionCore = { ...core, ...wrong };
    assert.match(score().execution.issues.join("\n"), /expected stock playback settings and verified WASM selection/u);
    assert.equal(score().sustainedOutcome, "incomplete");
  }
  candidate.projectionCore = core;
  const donor = input.trials[1].viewers[0];
  donor.uploadLimit = 2_000_000;
  assert.equal(score().execution.ok, false);
  assert.equal(score().uploadLimitsEquivalent, false);
  donor.uploadLimit = 1_250_000;
  candidate.droppedFrames++;
  assert.equal(score().execution.ok, true);
  assert.equal(score().sustainedOutcome, "fail");
});

test("sustained publication cohorts distinguish opening-only and later savings on the same accepted media", () => {
  const input = projectionReceipt();
  const bytes = 6_000_000;
  // Sequence 7 is primed. The later UHD objects are nominally available at
  // exactly 60 and 120 seconds, even though their publication timers run late.
  const firstLaterId = input.media.objects.push([1, 37, bytes]) - 1;
  const secondLaterId = input.media.objects.push([1, 67, bytes]) - 1;
  const otherRendition = input.media.objects.push([0, 37, bytes]) - 1;
  for (const row of input.trials) {
    for (const viewer of row.roomHttp.viewers) {
      const media = viewer.matchedMedia;
      const ids = [...(viewer.role === "audience" && row.projectionPolicy === "size-scoped" ? [otherRendition] : []),
        firstLaterId, secondLaterId];
      for (const id of ids) {
        media.accepted.push([id, bytes]);
        media.http.push([id, bytes, 1]);
        viewer.originBodyBytes += bytes;
        viewer.originRequests++;
      }
      if (ids.includes(otherRendition)) {
        media.http[1][1] -= bytes;
        viewer.originBodyBytes -= bytes;
      }
      media.acceptedBefore = media.acceptedAfter = media.accepted.length;
    }
  }

  const score = () => summarizeLiveEngineComparison(input);
  const cohorts = result => result.comparisons[0].controls["size-scoped"].matchedOriginBodies.publicationCohorts;
  const roleDeltas = (result, role) => cohorts(result).viewers.find(viewer => viewer.role === role).cohorts
    .map(row => [row.startMs, row.commonObjects, row.deltaBytes]);
  const opening = score();
  // Keep aggregate and matched totals equal while moving savings to later media.
  for (const row of input.trials.filter(row => row.projectionPolicy === "size-scoped")) {
    const { http } = row.roomHttp.viewers.find(viewer => viewer.role === "audience").matchedMedia;
    http[0][1] += 1_000_000;
    http.find(([id]) => id === firstLaterId)[1] -= 750_000;
    http.find(([id]) => id === secondLaterId)[1] -= 250_000;
  }
  const distributed = score();
  assert.equal(opening.sustainedOutcome, "pass");
  assert.equal(distributed.sustainedOutcome, opening.sustainedOutcome);
  assert.equal(cohorts(distributed).timeBasis, "nominal-publication");
  assert.deepEqual(roleDeltas(opening, "audience"), [[0, 1, -2_000_000], [60_000, 1, 0], [120_000, 1, 0], [180_000, 0, 0], [240_000, 0, 0]]);
  assert.deepEqual(roleDeltas(distributed, "audience"),
    [[0, 1, -1_000_000], [60_000, 1, -750_000], [120_000, 1, -250_000], [180_000, 0, 0], [240_000, 0, 0]]);
  assert.deepEqual(roleDeltas(distributed, "donor"), [[0, 1, 0], [60_000, 1, 0], [120_000, 1, 0], [180_000, 0, 0], [240_000, 0, 0]]);
  // A common ID outside the witnessed playlist cannot be assigned a cohort.
  input.media.objects[secondLaterId][1] = 159;
  const unwitnessed = score();
  assert.equal(unwitnessed.execution.ok, false);
  assert.equal(unwitnessed.sustainedOutcome, "incomplete");
  assert.deepEqual(unwitnessed.comparisons[0].controls["size-scoped"].matchedOriginBodies.viewers, ["donor", "audience"]
    .map(role => ({ role, status: "incomplete", reason: "outside-publication-window" })));
});

function horizonReceipt(sustained = false) {
  const input = receiptWithMatchedMedia(2, sustained ? SUSTAINED_LIVE_WINDOW_MS : WINDOW_MS);
  input.plan.profile = "equal-peer-egress";
  input.trials = input.trials.filter(row => row.delaySeconds === 3).flatMap(stock => {
    const capped = { ...structuredClone(stock), horizon: "audience-6s" };
    stock.horizon = "stock";
    return sustained && stock.trial === 2 ? [capped, stock] : [stock, capped];
  });
  if (sustained) {
    input.plan.sustained = true;
    spaceSustainedArms(input.trials);
  }
  for (const row of input.trials) {
    const treatment = row.horizon === "audience-6s";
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
          ...(sustained && { priorPeerFirstSessions: 0 }),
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

test("sustained audience horizon verifies reversed serial arms, one Chrome and retained demand", () => {
  const input = horizonReceipt(true);
  const score = () => summarizeLiveAudienceHorizon(input);
  const [, , secondCapped, secondStock] = input.trials;
  const [, audience] = secondCapped.viewers;
  const probe = audience.acquisitionHorizon;
  const [load] = probe.loads;
  probe.loads = Array.from({ length: 120 }, (_, index) =>
    ({ ...load, sequence: load.sequence + index, atEpochMs: load.atEpochMs - (119 - index) * 2000 }));
  assert.deepEqual(score().execution, { ok: true, issues: [], expectedArms: 4, completeArms: 4 });
  assert.equal(score().comparison.status, "pass");
  const { publicationCohorts } = score().comparison.pairs[0].matched;
  assert.equal(publicationCohorts.timeBasis, "nominal-publication");
  assert.equal(publicationCohorts.viewers.find(viewer => viewer.role === "audience").cohorts[0].deltaBytes, -1_000_000);
  const audienceObject = input.media.objects[1];
  const sequence = audienceObject[1];
  audienceObject[1] = input.trials[0].publication.timeline.at(-1).lastSequence + 1;
  const incomplete = score();
  assert.equal(incomplete.comparison.status, "incomplete");
  assert.deepEqual(incomplete.comparison.pairs[0].matched.viewers.find(viewer => viewer.role === "audience"),
    { role: "audience", status: "incomplete", reason: "outside-publication-window" });
  audienceObject[1] = sequence;
  probe.dropped = 1;
  assert.equal(score().execution.ok, false);
  probe.dropped = 0;
  probe.priorPeerFirstSessions = 1;
  assert.equal(score().execution.ok, false);
  probe.priorPeerFirstSessions = 0;

  for (const row of [secondCapped, secondStock]) row.egress.browserVersions = { donor: "159.0", audience: "159.0" };
  assert.match(score().execution.issues.join("\n"), /different Chrome builds/u);
  for (const row of [secondCapped, secondStock]) row.egress.browserVersions = { donor: "158.0", audience: "158.0" };
  input.trials.splice(2, 2, secondStock, secondCapped);
  assert.match(score().execution.issues.join("\n"), /serial arms in reversed order/u);
  input.trials.splice(2, 2, secondCapped, secondStock);
  input.trials[1].cutoffEpochMs = secondCapped.publication.publicationEpochMs + 1;
  assert.match(score().execution.issues.join("\n"), /serial arms in reversed order/u);
});

test("audience horizon uses cumulative HAVE evidence when eligibility rows were evicted", () => {
  const input = horizonReceipt(true);
  const score = () => summarizeLiveAudienceHorizon(input);
  const eligibility = input.trials[1].viewers[1].peerTimeline.eligibility;
  const atEntry = { reason: "projected-late", matchingHave: true, projection: { stage: "entry" } };
  const atCommitment = { ...atEntry, projection: { stage: "commitment" } };
  Object.assign(eligibility, {
    records: [atEntry, atCommitment, ...Array.from({ length: 62 }, () => ({ reason: "have-after-wait", matchingHave: true }))],
    dropped: 65, counters: { "have-at-entry": 5, "have-after-wait": 120, "projected-late": 4 },
    projectedLateWithHaveAtEntry: 2,
  });
  assert.equal(score().comparison.status, "pass");
  assert.deepEqual(score().comparison.pairs[0].audience6s.acquisition.audience.have,
    { decisionRows: 129, haveAtEntry: 5, haveAfterWait: 120, projectedLateWithHaveAtEntry: 2 });
  assert.equal(score().comparison.pairs[0].entryHaveDecisions.delta, 7);
  for (const invalid of [undefined, 0, 4]) {
    eligibility.projectedLateWithHaveAtEntry = invalid;
    assert.equal(score().comparison.status, "incomplete");
  }
  eligibility.projectedLateWithHaveAtEntry = 2;
  eligibility.counters["have-after-wait"]--;
  assert.equal(score().comparison.status, "incomplete");
});

test("audience horizon probe changes only the treatment buffer and omits post-cutoff demand", () => {
  for (const capAudience of [false, true]) {
    let now = 10, loading;
    const window = { playbackQualificationBounds: { publicationEpochMs: 1000, cutoffEpochMs: 1100 } };
    const demandLimit = liveAudienceHorizonDemandLimit(WINDOW_MS);
    runInNewContext(`(${installLiveAudienceHorizon.toString()})(config)`, { window, config: { capAudience, demandLimit },
      performance: { timeOrigin: 1000, now: () => now } });
    const hls = { config: { maxBufferLength: 20, maxMaxBufferLength: 30, liveSyncDuration: 11, unrelated: 7 },
      autoLevelEnabled: true, on: (_event, record) => { loading = record; } };
    window.observeQualificationStartup(hls, { FRAG_LOADING: "loading" });
    assert.deepEqual(hls.config, { maxBufferLength: capAudience ? 6 : 20, maxMaxBufferLength: capAudience ? 6 : 30,
      liveSyncDuration: 11, unrelated: 7 });
    const frag = { type: "main", sn: 1, level: 1, cc: 0, start: 4, stats: { loading: { start: 9.5 } } };
    loading("loading", { frag });
    now = 101;
    loading("loading", { frag });
    const result = window.playbackQualificationAudienceHorizon();
    assert.equal(result.initial.maxMaxBufferLength, capAudience ? 6 : 30);
    assert.equal(result.loads.length, 1);
    assert.equal(result.loads[0].atEpochMs, 1010);
    assert.equal(result.loads[0].loaderStatsStartEpochMs, 1009.5);
  }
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
