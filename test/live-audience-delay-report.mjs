import { compareMatchedMedia, matchedMediaCatalogue } from "./playback-qualification-media.mjs";
import { hasUsableVideoVisibility } from "./playback-qualification-report.mjs";

const ROLES = ["donor", "audience"];
const DELAYS = [0, 3];
const MIN_4K_SHARE = 0.9;
const LAG_SAMPLE_MS = 1000;
const MAX_SAMPLE_GAP_MS = 1500;
const MIN_LAG_CONTRAST_MS = 2000;
const EPOCH_ROUNDING_MS = 0.001;
const nonnegative = value => Number.isFinite(value) && value >= 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const pass = ok => ok ? "pass" : "fail";

function statusOf(statuses) {
  if (statuses.includes("fail")) return "fail";
  if (statuses.includes("incomplete")) return "incomplete";
  return "pass";
}

function byRole(rows) {
  if (!Array.isArray(rows) || rows.length !== ROLES.length) return null;
  const result = new Map(rows.map(row => [row?.role, row]));
  return ROLES.every(role => result.has(role)) ? result : null;
}

function sampleVisibility(probe) {
  const anchors = [probe?.atClick, probe?.atCapture];
  if (!anchors.every(sample => typeof sample?.documentState === "string" && sample.documentState.length > 0 &&
      typeof sample.videoCssVisible === "boolean" && nonnegative(sample.videoIntersection) && sample.videoIntersection <= 1)) return null;
  return hasUsableVideoVisibility(probe);
}

function scoreLag(samples, start, end, publicationEpochMs) {
  if (!Array.isArray(samples) || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  const minimumSamples = Math.max(3, Math.floor((end - start) / LAG_SAMPLE_MS) - 1);
  if (samples.length < minimumSamples || samples[0]?.atEpochMs - start > MAX_SAMPLE_GAP_MS ||
      end - samples.at(-1)?.atEpochMs > MAX_SAMPLE_GAP_MS) return null;
  if (!samples.every((sample, index) => {
    if (!Number.isFinite(sample?.atEpochMs) || sample.atEpochMs < publicationEpochMs ||
        start - sample.atEpochMs > EPOCH_ROUNDING_MS || sample.atEpochMs > end ||
        !Number.isFinite(sample.latencyMs) || sample.latencyMs <= 0) return false;
    const gap = index ? sample.atEpochMs - samples[index - 1].atEpochMs : LAG_SAMPLE_MS;
    return gap >= LAG_SAMPLE_MS / 2 && gap <= MAX_SAMPLE_GAP_MS;
  })) return null;
  const sorted = samples.map(sample => sample.latencyMs).sort((a, b) => a - b);
  return { samples: sorted.length, firstSampleOffsetMs: samples[0].atEpochMs - publicationEpochMs,
    lastSampleOffsetMs: samples.at(-1).atEpochMs - publicationEpochMs,
    p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1], p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

function readViewer(viewer, start, end, observationMs, expectedTarget, segmentMs) {
  const { horizonMs, coveredMs, fourKMs } = viewer.fourKWindow ?? {};
  const { firstFrameMs, firstFrameEpochMs, stalls, stalledMs, droppedFrames, fatalErrors } = viewer;
  const frameSeen = nonnegative(firstFrameMs) && Number.isFinite(firstFrameEpochMs);
  const lagStart = frameSeen ? Math.max(firstFrameEpochMs, start) : null;
  const possibleFourKMs = frameSeen ? Math.max(0, end - lagStart) : 0;
  // Epoch conversion and the wall-time score can round at different boundaries.
  const fourKShare = horizonMs === observationMs && coveredMs === observationMs && nonnegative(fourKMs) &&
      fourKMs <= observationMs && fourKMs <= possibleFourKMs + EPOCH_ROUNDING_MS && (frameSeen || fourKMs === 0)
    ? fourKMs / observationMs : null;
  const visible = sampleVisibility(viewer.visibility);
  const counts = [stalls, droppedFrames, fatalErrors];
  const targetLatencyMs = nonnegative(viewer.targetLatencyMs) ? viewer.targetLatencyMs : null;
  const targetStatus = targetLatencyMs === null ? "incomplete" : pass(targetLatencyMs === expectedTarget ||
    (count(stalls) && stalls > 0 && targetLatencyMs > expectedTarget && targetLatencyMs <= expectedTarget + segmentMs));
  const quality = fourKShare === null || visible === null || !counts.every(count) || !nonnegative(stalledMs) ||
      (!frameSeen && (firstFrameMs !== null || firstFrameEpochMs !== null))
    ? "incomplete"
    : pass(visible && fourKShare >= MIN_4K_SHARE && frameSeen && firstFrameEpochMs <= end &&
      counts.every(value => value === 0) && stalledMs === 0);
  return { fourKShare, visible, visibleThroughout: typeof viewer.visibleThroughout === "boolean" ? viewer.visibleThroughout : null,
    quality, firstFrameMs, firstFrameEpochMs, captureAfterCutoffMs: Number.isFinite(viewer.captureEpochMs) ? viewer.captureEpochMs - end : null,
    stalls, stalledMs, droppedFrames, fatalErrors,
    targetLatencyMs, expectedTargetLatencyMs: expectedTarget, targetStatus,
    verifiedPeerBytes: viewer.verifiedPeerBytes, uploadedBytes: viewer.uploadedBytes,
    lag: scoreLag(viewer.liveLagSamples, lagStart, end, start) };
}

function publicationPhase(publication, end, observationMs) {
  const { publicationEpochMs, publishedSegments, segmentMs, timeline, error, exhausted } = publication ?? {};
  if (!Number.isFinite(publicationEpochMs) || publicationEpochMs <= 0 || !Number.isFinite(end) ||
      end - publicationEpochMs !== observationMs || !Number.isSafeInteger(segmentMs) || segmentMs <= 0 ||
      !Array.isArray(timeline) || !timeline.length || error !== null || exhausted !== false) return null;
  const first = timeline[0], last = timeline.at(-1);
  if (first?.atEpochMs !== publicationEpochMs || first.driftMs !== 0 || last?.publishedSegments !== publishedSegments) return null;
  if (!timeline.every((row, index) => {
    if (!count(row?.publishedSegments) || row.publishedSegments === 0 || !count(row.firstSequence) || !count(row.lastSequence) ||
        row.firstSequence > row.lastSequence || !Number.isFinite(row.atEpochMs) || row.atEpochMs > end || !nonnegative(row.driftMs) ||
        Math.abs(row.atEpochMs - publicationEpochMs - index * segmentMs - row.driftMs) > EPOCH_ROUNDING_MS) return false;
    if (!index) return true;
    const prior = timeline[index - 1];
    return row.atEpochMs > prior.atEpochMs && row.publishedSegments === prior.publishedSegments + 1 &&
      row.lastSequence === prior.lastSequence + 1 && row.firstSequence >= prior.firstSequence && row.firstSequence <= prior.firstSequence + 1;
  })) return null;
  return { publicationEpochMs, publishedSegments, segmentMs, primedSegments: first.publishedSegments,
    sequenceWindows: timeline.map(row => [row.firstSequence, row.lastSequence]),
    maxPublicationDriftMs: Math.max(...timeline.map(row => row.driftMs)),
    keptPace: timeline.length >= Math.ceil(observationMs / segmentMs) && timeline.every(row => row.driftMs < segmentMs) };
}

export function readLivePlaybackArm(row, observationMs, issues, label) {
  const { publication, cutoffEpochMs, delaySeconds } = row;
  const phase = publicationPhase(publication, cutoffEpochMs, observationMs);
  const viewers = byRole(row.viewers);
  const http = byRole(row.roomHttp?.viewers);
  if (!viewers || !http) issues.push(`${label}: expected both distinct viewer and HTTP roles`);
  if (!phase) issues.push(`${label}: missing exact cutoff or valid publication timeline`);
  if (!viewers || !http || !phase) return null;
  const viewerStats = {};
  const byViewerHttp = {};
  for (const role of ROLES) {
    const viewer = viewers.get(role);
    const expectedTarget = role === "audience" ? (8 + delaySeconds) * 1000 : 8000;
    if (!count(viewer.verifiedPeerBytes) || !count(viewer.uploadedBytes)) issues.push(`${label}: incomplete ${role} peer counters`);
    viewerStats[role] = readViewer(viewer, phase.publicationEpochMs, cutoffEpochMs, observationMs, expectedTarget, phase.segmentMs);
    const { originBodyBytes, originIncompleteBytes } = http.get(role);
    if (!count(originBodyBytes) || !count(originIncompleteBytes) || originIncompleteBytes > originBodyBytes) {
      issues.push(`${label}: incomplete ${role} HTTP counters`);
    }
    byViewerHttp[role] = { originBodyBytes, originIncompleteBytes };
  }
  const originBodyBytes = Object.values(byViewerHttp).reduce((sum, viewer) => sum + viewer.originBodyBytes, 0);
  const originIncompleteBytes = Object.values(byViewerHttp).reduce((sum, viewer) => sum + viewer.originIncompleteBytes, 0);
  const uploadedBytes = Object.values(viewerStats).reduce((sum, viewer) => sum + viewer.uploadedBytes, 0);
  if (![originBodyBytes, originIncompleteBytes, uploadedBytes].every(count)) issues.push(`${label}: unusable room totals`);
  return { delaySeconds, cutoffEpochMs, publication: phase, viewers: viewerStats,
    roomHttp: { originBodyBytes, originIncompleteBytes, viewers: byViewerHttp }, uploadedBytes };
}

function delta(control, candidate) {
  return Number.isFinite(control) && Number.isFinite(candidate) ? { control, candidate, delta: candidate - control } : null;
}

function matchedBodyTotals(sample) {
  return { commonObjects: sample.commonObjects, commonAcceptedBytes: sample.commonAcceptedBytes,
    commonBodyBytes: delta(sample.originOnlyMatchedBytes, sample.candidateMatchedBytes),
    residualBodyBytes: delta(sample.originOnlyResidualBytes, sample.candidateResidualBytes) };
}

function scoreMatchedMedia(control, candidate, sizes) {
  const measurement = compareMatchedMedia(control, candidate, ROLES, sizes, { referenceOriginOnly: false });
  const viewers = measurement.viewers?.map(({ role, status, reason, originReason, candidateReason, ...sample }) => ({ role, status,
    ...(status === "complete" ? matchedBodyTotals(sample) : {
      ...(reason && { reason }), ...(originReason && { controlReason: originReason }), ...(candidateReason && { candidateReason }),
    }) }));
  if (measurement.status !== "complete") return { status: "incomplete",
    ...(measurement.reason && { reason: measurement.reason }), ...(viewers && { viewers }) };
  return { status: pass(measurement.matchedDeltaBytes < 0), ...matchedBodyTotals(measurement), viewers };
}

export function sameLivePublication(control, candidate) {
  return control.keptPace && candidate.keptPace && control.segmentMs === candidate.segmentMs &&
    control.primedSegments === candidate.primedSegments && control.publishedSegments === candidate.publishedSegments &&
    control.sequenceWindows.every(([first, last], index) =>
      candidate.sequenceWindows[index]?.[0] === first && candidate.sequenceWindows[index]?.[1] === last);
}

function scorePair(trial, control, candidate) {
  const result = { trial, control, candidate, exposure: { status: "incomplete" }, quality: { status: "incomplete" }, lag: { status: "incomplete" },
    sharing: { status: "incomplete" }, originHttp: { status: "incomplete" }, uploadReservations: { bytes: null } };
  if (!control || !candidate) return result;
  const viewers = [control, candidate].flatMap(arm => Object.values(arm.viewers));
  const samePublication = sameLivePublication(control.publication, candidate.publication);
  result.exposure.status = statusOf([pass(samePublication), ...viewers.map(viewer =>
    viewer.fourKShare === null ? "incomplete" : viewer.targetStatus)]);
  result.quality.status = statusOf(viewers.map(viewer => viewer.quality));
  const a = control.viewers, b = candidate.viewers;
  if (viewers.every(viewer => viewer.lag !== null)) {
    const p50DeltaMs = b.audience.lag.p50Ms - a.audience.lag.p50Ms;
    const p95DeltaMs = b.audience.lag.p95Ms - a.audience.lag.p95Ms;
    const donorP50DeltaMs = b.donor.lag.p50Ms - a.donor.lag.p50Ms;
    const audienceContrastMs = p50DeltaMs - donorP50DeltaMs;
    result.lag = { status: pass(p50DeltaMs >= MIN_LAG_CONTRAST_MS && audienceContrastMs >= MIN_LAG_CONTRAST_MS),
      p50DeltaMs, p95DeltaMs, donorP50DeltaMs, audienceContrastMs };
  }
  const audienceVerifiedPeerBytes = delta(a.audience.verifiedPeerBytes, b.audience.verifiedPeerBytes);
  result.sharing = { status: pass(audienceVerifiedPeerBytes.candidate > 0), audienceVerifiedPeerBytes };
  const bodyBytes = delta(control.roomHttp.originBodyBytes, candidate.roomHttp.originBodyBytes);
  const incompleteBytes = delta(control.roomHttp.originIncompleteBytes, candidate.roomHttp.originIncompleteBytes);
  result.originHttp = { status: pass(bodyBytes.delta < 0), bodyBytes, incompleteBytes };
  result.uploadReservations.bytes = delta(control.uploadedBytes, candidate.uploadedBytes);
  return result;
}

function totalPairedBytes(rows) {
  if (rows.some(row => !row)) return null;
  const control = rows.reduce((sum, row) => sum + row.control, 0);
  const candidate = rows.reduce((sum, row) => sum + row.candidate, 0);
  return count(control) && count(candidate) ? delta(control, candidate) : null;
}

export function summarizeLiveAudienceDelay({ v = 1, media, plan, trials, failures }) {
  if (!Number.isSafeInteger(plan?.repeats) || plan.repeats <= 0 || !Number.isSafeInteger(plan.observationMs) || plan.observationMs <= 0) {
    throw new TypeError("Expected a live audience-delay plan with positive repeats and observationMs");
  }
  const issues = Array.isArray(failures) ? failures.map(message => `Run: ${message}`) : ["Missing run failure records"];
  if (!Array.isArray(trials)) issues.push("Missing arm records");
  const requiresMatchedMedia = v >= 2;
  const sizes = requiresMatchedMedia ? matchedMediaCatalogue(media) : null;
  const attempts = new Map();
  for (const row of Array.isArray(trials) ? trials : []) {
    const { trial, delaySeconds } = row ?? {};
    if (!Number.isSafeInteger(trial) || trial <= 0 || trial > plan.repeats || !DELAYS.includes(delaySeconds)) {
      issues.push(`Unexpected arm ${trial}/${delaySeconds}`);
      continue;
    }
    const key = `${trial}/${delaySeconds}`;
    if (!attempts.has(key)) attempts.set(key, []);
    attempts.get(key).push(row);
  }
  let completeArms = 0;
  const pairs = Array.from({ length: plan.repeats }, (_, index) => {
    const trial = index + 1;
    const arms = DELAYS.map(delaySeconds => {
      const key = `${trial}/${delaySeconds}`;
      const rows = attempts.get(key) ?? [];
      if (!rows.length) issues.push(`${key}: missing arm`);
      if (rows.length > 1) issues.push(`${key}: duplicate arm`);
      const before = issues.length;
      for (const row of rows) {
        if (!Array.isArray(row.failures)) issues.push(`${key}: missing arm failure records`);
        else for (const message of row.failures) issues.push(`${key}: ${message}`);
      }
      if (rows.length !== 1 || issues.length !== before) return null;
      const arm = readLivePlaybackArm(rows[0], plan.observationMs, issues, key);
      if (issues.length !== before) return null;
      completeArms++;
      return { arm, room: rows[0].roomHttp };
    });
    const [control, candidate] = arms;
    const pair = scorePair(trial, control?.arm ?? null, candidate?.arm ?? null);
    pair.matchedMedia = requiresMatchedMedia ? scoreMatchedMedia(control?.room, candidate?.room, sizes) : { status: "unavailable" };
    return pair;
  });
  const execution = { ok: issues.length === 0, expectedArms: plan.repeats * DELAYS.length, completeArms, issues };
  const groups = ["exposure", "quality", "lag", "sharing", "originHttp"];
  const comparison = Object.fromEntries(groups.map(name => [name, { status: statusOf(pairs.map(pair => pair[name].status)) }]));
  comparison.originHttp.bodyBytes = totalPairedBytes(pairs.map(pair => pair.originHttp.bodyBytes));
  comparison.originHttp.incompleteBytes = totalPairedBytes(pairs.map(pair => pair.originHttp.incompleteBytes));
  comparison.originHttp.status = statusOf([comparison.originHttp.status,
    comparison.originHttp.bodyBytes && comparison.originHttp.incompleteBytes ? "pass" : "incomplete"]);
  comparison.uploadReservations = { bytes: totalPairedBytes(pairs.map(pair => pair.uploadReservations.bytes)) };
  comparison.matchedMedia = { status: "unavailable" };
  if (requiresMatchedMedia) {
    const matched = pairs.map(pair => pair.matchedMedia);
    const commonBodyBytes = totalPairedBytes(matched.map(pair => pair.commonBodyBytes));
    const residualBodyBytes = totalPairedBytes(matched.map(pair => pair.residualBodyBytes));
    comparison.matchedMedia = {
      status: commonBodyBytes && residualBodyBytes ? statusOf(matched.map(pair => pair.status)) : "incomplete",
      completePairs: matched.filter(pair => pair.status !== "incomplete").length, expectedPairs: pairs.length,
      commonBodyBytes, residualBodyBytes,
    };
    groups.push("matchedMedia");
  }
  comparison.status = execution.ok ? statusOf(groups.map(name => comparison[name].status)) : "incomplete";
  comparison.ok = comparison.status === "pass";
  return { execution, comparison, pairs, thresholds: { min4kShare: MIN_4K_SHARE, maxStalls: 0, maxDroppedFrames: 0, maxFatalErrors: 0,
    minAudienceLagContrastMs: MIN_LAG_CONTRAST_MS, lagSampleIntervalMs: LAG_SAMPLE_MS, maxLagSampleGapMs: MAX_SAMPLE_GAP_MS },
  scope: "Paired live loopback media bodies, verified accepted peer media and upload reservation charges. Reservation charges do not establish bytes sent. Provider traffic and cost are unassessed." };
}
