import { compareMatchedMedia, matchedMediaCatalogue } from "./playback-qualification-media.mjs";

export const PLAYBACK_MODES = Object.freeze([
  "origin-only",
  "peer-first-steady-off",
  "peer-first-steady-on",
]);

const [ORIGIN, STEADY_OFF, STEADY_ON] = PLAYBACK_MODES;
const DEFAULT_STARTUP_TARGETS = Object.freeze({ firstFrameP95Ms: 2000, maxAddedFirstFrameP95Ms: 100 });
export const MIN_PAIRED_REPETITIONS = 20;
const MIN_PEER_SHARE = 0.05;
const MIN_MEDIA_PROGRESS_SHARE = 0.9;
const MEDIA_FIELDS = [
  "firstFrameMs", "timeTo4kMs", "timeToSustained4kMs", "stalls", "stalledMs", "droppedFrames", "presentedFrames", "totalVideoFrames",
  "fatalErrors", "fourKMediaMs", "elapsedMediaMs", "liveLatencyMs",
];
const ROOM_HTTP_FIELDS = ["originBodyBytes", "originIncompleteBytes", "originOverlappingBodyBytes", "originUnlocatedBodyBytes",
  "originRequests", "originIncompleteRequests", "originFailedRequests"];
const DELIVERY_FIELDS = ["verifiedPeerBytes", "consumedMediaBytes", "uploadedBytes", ...ROOM_HTTP_FIELDS, "firstOriginRequestMs", "firstOriginResponseMs"];
const NAVIGATION_FIELDS = ["navigationToReadyMs", "clientResponseEndMs", "clientEncodedBodyBytes", "clientDecodedBodyBytes"];
const METRICS = [...MEDIA_FIELDS, ...DELIVERY_FIELDS, ...NAVIGATION_FIELDS, "rawFourKShare", "fourKShare", "firstFrameTo4kMs", "firstFrameToSustained4kMs",
  "rawDroppedFrameShare", "droppedFrameShare", "verifiedPeerShare"];
const REQUIRED = ["firstFrameMs", "stalledMs", "droppedFrames", "presentedFrames", "totalVideoFrames", "fatalErrors", "fourKMediaMs", "elapsedMediaMs"];

const nonnegative = value => Number.isFinite(value) && value >= 0;
const uniqueNames = values => Array.isArray(values) && values.every(value => typeof value === "string" && value.length > 0) && new Set(values).size === values.length;
const key = (...parts) => JSON.stringify(parts);

function validatePlan(plan) {
  if (plan?.profile !== "loopback" || !Number.isSafeInteger(plan.repeats) || plan.repeats < 1 ||
      !Number.isSafeInteger(plan.observationMs) || plan.observationMs <= 0 ||
      !Number.isSafeInteger(plan.startupTimeoutMs) || plan.startupTimeoutMs <= 0 || !Array.isArray(plan.regimes) || !plan.regimes.length) {
    throw new TypeError("Expected a loopback plan with positive repeats and at least one regime");
  }
  if (!uniqueNames(plan.regimes.map(regime => regime?.id))) throw new TypeError("Expected unique regime IDs");
  for (const { id, roles, healthyStart, sharingRoles } of plan.regimes) {
    if (!uniqueNames(roles) || !roles.length || typeof healthyStart !== "boolean" || !uniqueNames(sharingRoles) || sharingRoles.some(role => !roles.includes(role))) {
      throw new TypeError(`Invalid role or eligibility plan for ${id}`);
    }
  }
  const targets = { ...DEFAULT_STARTUP_TARGETS, ...plan.startupTargets };
  for (const name of Object.keys(DEFAULT_STARTUP_TARGETS)) {
    if (!nonnegative(targets[name]) || targets[name] > DEFAULT_STARTUP_TARGETS[name]) {
      throw new TypeError(`Invalid startup target ${name}`);
    }
  }
  const { min4kShare } = plan;
  if (min4kShare !== undefined && (!Number.isFinite(min4kShare) || min4kShare <= 0 || min4kShare > 1)) {
    throw new TypeError("Invalid minimum 4K share");
  }
  return { firstFrameP95Ms: targets.firstFrameP95Ms, maxAddedFirstFrameP95Ms: targets.maxAddedFirstFrameP95Ms,
    ...(min4kShare === undefined ? {} : { min4kShare }) };
}

export function hasUsableVideoVisibility(visibility) {
  return [visibility?.atClick, visibility?.atCapture].every(sample =>
    sample?.documentState === "visible" && sample.videoCssVisible === true && sample.videoIntersection === 1);
}

function navigationValues(navigation) {
  const { navigationToReadyMs, clientResponseEndMs, clientEncodedBodyBytes, clientDecodedBodyBytes } = navigation ?? {};
  if (!nonnegative(clientResponseEndMs) || !nonnegative(navigationToReadyMs) || clientResponseEndMs > navigationToReadyMs ||
      !Number.isSafeInteger(clientEncodedBodyBytes) || clientEncodedBodyBytes <= 0 ||
      !Number.isSafeInteger(clientDecodedBodyBytes) || clientDecodedBodyBytes < clientEncodedBodyBytes) return null;
  return { navigationToReadyMs, clientResponseEndMs, clientEncodedBodyBytes, clientDecodedBodyBytes };
}

function valuesOf(viewer, observationMs) {
  const values = Object.fromEntries([...MEDIA_FIELDS, ...DELIVERY_FIELDS].map(name => [name, nonnegative(viewer[name]) ? viewer[name] : null]));
  const { firstFrameMs, timeTo4kMs, timeToSustained4kMs, fourKMediaMs, elapsedMediaMs,
    droppedFrames, totalVideoFrames, verifiedPeerBytes, consumedMediaBytes } = values;
  const { horizonMs, coveredMs, fourKMs } = viewer.fourKWindow ?? {};
  const fourKShare = horizonMs === observationMs && coveredMs === observationMs && nonnegative(fourKMs) && fourKMs <= observationMs
    ? fourKMs / observationMs : null;
  const videoVisible = hasUsableVideoVisibility(viewer.visibility);
  const rawDroppedFrameShare = droppedFrames !== null && totalVideoFrames > 0 && droppedFrames <= totalVideoFrames ? droppedFrames / totalVideoFrames : null;
  const afterFirstFrame = time => firstFrameMs !== null && time !== null && time >= firstFrameMs ? time - firstFrameMs : null;
  return {
    ...values,
    ...navigationValues(viewer.navigation),
    rawFourKShare: fourKMediaMs !== null && elapsedMediaMs > 0 && fourKMediaMs <= elapsedMediaMs ? fourKMediaMs / elapsedMediaMs : null,
    fourKShare,
    visibleFourKShare: videoVisible ? fourKShare : null,
    firstFrameTo4kMs: afterFirstFrame(timeTo4kMs),
    firstFrameToSustained4kMs: afterFirstFrame(timeToSustained4kMs),
    rawDroppedFrameShare,
    droppedFrameShare: videoVisible ? rawDroppedFrameShare : null,
    verifiedPeerShare: verifiedPeerBytes !== null && consumedMediaBytes > 0 && verifiedPeerBytes <= consumedMediaBytes ? verifiedPeerBytes / consumedMediaBytes : null,
  };
}

function roomHttpValues(room, roles) {
  if (!Number.isSafeInteger(room?.captureEpochMs) || room.captureEpochMs <= 0 || !Array.isArray(room.viewers) || room.viewers.length !== roles.length) return null;
  const byRole = new Map(room.viewers.map(viewer => [viewer?.role, viewer]));
  if (!roles.every(role => byRole.has(role))) return null;
  const viewers = roles.map(role => byRole.get(role));
  if (!viewers.every(viewer => ROOM_HTTP_FIELDS.every(field => Number.isSafeInteger(viewer[field]) && viewer[field] >= 0) &&
      viewer.originIncompleteBytes <= viewer.originBodyBytes && viewer.originOverlappingBodyBytes <= viewer.originBodyBytes &&
      viewer.originUnlocatedBodyBytes <= viewer.originBodyBytes && viewer.originIncompleteRequests <= viewer.originRequests &&
      viewer.originFailedRequests <= viewer.originIncompleteRequests)) return null;
  const totals = Object.fromEntries(ROOM_HTTP_FIELDS.map(field => [field, viewers.reduce((sum, viewer) => sum + viewer[field], 0)]));
  return Object.values(totals).every(Number.isSafeInteger) ? totals : null;
}

function describe(samples) {
  const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, min: null, p50: null, p95: null, max: null };
  return { n: sorted.length, min: sorted[0], p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

function bound(distribution, expected, limit, { lower = false, applicable = true } = {}) {
  const statistic = lower ? "min" : "p95";
  const observed = distribution[statistic];
  const withinTarget = observed === null ? null : lower ? observed >= limit : observed <= limit;
  let status = "pass";
  if (!applicable) status = "not-applicable";
  else if (distribution.n < expected) status = "incomplete";
  else if (distribution.n < MIN_PAIRED_REPETITIONS) status = "insufficient-samples";
  else if (!withinTarget) status = "fail";
  return { status, statistic, limit, observed, withinTarget: applicable ? withinTarget : null, samples: distribution.n, expected };
}

function describeByMetric(samples, fields = METRICS) {
  return Object.fromEntries(fields.map(name => [name, describe(samples.map(row => row?.[name]))]));
}

function describeDeltas(mode, reference, fields = METRICS) {
  return Object.fromEntries(fields.map(name => [name, describe(mode.map((row, index) => {
    const left = row?.[name];
    const right = reference[index]?.[name];
    return Number.isFinite(left) && Number.isFinite(right) ? left - right : null;
  }))]));
}

function roleCohort({ id, healthyStart, sharingRoles }, role, samples, expected, targets) {
  const metrics = Object.fromEntries(PLAYBACK_MODES.map(mode => [mode, describeByMetric(samples[mode])]));
  const peerModes = [STEADY_OFF, STEADY_ON];
  const againstOrigin = Object.fromEntries(peerModes.map(mode => [mode, describeDeltas(samples[mode], samples[ORIGIN])]));
  const startup = Object.fromEntries(PLAYBACK_MODES.map(mode => [mode, {
    absolute: bound(metrics[mode].firstFrameMs, expected, targets.firstFrameP95Ms, { applicable: healthyStart }),
    ...(mode === ORIGIN ? {} : { added: bound(againstOrigin[mode].firstFrameMs, expected, targets.maxAddedFirstFrameP95Ms, { applicable: healthyStart }) }),
  }]));
  const quality = Object.fromEntries(peerModes.map(mode => [mode, {
    stalledMs: bound(againstOrigin[mode].stalledMs, expected, 0),
    droppedFrameShare: bound(againstOrigin[mode].droppedFrameShare, expected, 0),
    fourKShare: bound(againstOrigin[mode].fourKShare, expected, 0, { lower: true }),
    timeTo4kMs: bound(againstOrigin[mode].timeTo4kMs, expected, 0),
    timeToSustained4kMs: bound(againstOrigin[mode].timeToSustained4kMs, expected, 0),
    liveLatencyMs: bound(againstOrigin[mode].liveLatencyMs, expected, 0, {
      applicable: metrics[ORIGIN].liveLatencyMs.n > 0 || metrics[mode].liveLatencyMs.n > 0,
    }),
  }]));
  const applicable = sharingRoles.includes(role);
  const sharing = Object.fromEntries(peerModes.map(mode => {
    const target = bound(metrics[mode].verifiedPeerShare, expected, MIN_PEER_SHARE, { lower: true, applicable });
    const belowTargetTrials = applicable ? samples[mode].flatMap((row, index) => Number.isFinite(row?.verifiedPeerShare) && row.verifiedPeerShare < MIN_PEER_SHARE ? [index + 1] : []) : [];
    return [mode, { ...target, status: belowTargetTrials.length ? "fail" : target.status, belowTargetTrials }];
  }));
  const cohort = { regime: id, role, metrics, againstOrigin, steadyOnMinusOff: describeDeltas(samples[STEADY_ON], samples[STEADY_OFF]), startup, quality, sharing };
  if (targets.min4kShare !== undefined) {
    cohort.absoluteFourKShare = Object.fromEntries(PLAYBACK_MODES.map(mode => [mode,
      bound(describe(samples[mode].map(row => row?.visibleFourKShare)), expected, targets.min4kShare, { lower: true }),
    ]));
  }
  return cohort;
}

// A loopback manifest defines every expected attempt and role before playback.
// A receipt keeps the raw records. This summary pairs them without reusing samples from a failed attempt or a retry.
export function summarizePlaybackQualification({ v, media, plan, trials, failures }) {
  const targets = validatePlan(plan);
  const issues = [];
  const attemptsByKey = new Map();
  const regimesById = new Map(plan.regimes.map(regime => [regime.id, regime]));
  if (!Array.isArray(trials)) issues.push("Missing trial records");
  if (!Array.isArray(failures)) issues.push("Missing run failure records");
  else for (const message of failures) issues.push(`Run: ${String(message)}`);

  for (const attempt of Array.isArray(trials) ? trials : []) {
    const { trial, regime, mode } = attempt ?? {};
    if (!Number.isSafeInteger(trial) || trial < 1 || trial > plan.repeats || !regimesById.has(regime) || !PLAYBACK_MODES.includes(mode)) {
      issues.push(`Unexpected attempt ${key(trial, regime, mode)}`);
      continue;
    }
    const id = key(trial, regime, mode);
    if (!attemptsByKey.has(id)) attemptsByKey.set(id, []);
    attemptsByKey.get(id).push(attempt);
  }

  const samplesByKey = new Map();
  const roomSamplesByKey = new Map();
  const matchedRooms = new Map();
  let completeAttempts = 0;
  for (const regime of plan.regimes) {
    for (const mode of PLAYBACK_MODES) {
      for (let trial = 1; trial <= plan.repeats; trial++) {
        const id = key(trial, regime.id, mode);
        const records = attemptsByKey.get(id) ?? [];
        if (records.length !== 1) {
          issues.push(`${id}: ${records.length ? "duplicate attempt" : "missing attempt"}`);
          for (const record of records) {
            if (Array.isArray(record.failures)) for (const message of record.failures) issues.push(`${id}: ${String(message)}`);
          }
          continue;
        }
        const [{ viewers, roomHttp, failures: attemptFailures }] = records;
        if (!Array.isArray(viewers) || !Array.isArray(attemptFailures)) {
          issues.push(`${id}: missing viewer or failure records`);
          continue;
        }
        if (attemptFailures.length) {
          for (const message of attemptFailures) issues.push(`${id}: ${String(message)}`);
          continue;
        }
        const issuesBefore = issues.length;
        const attemptSamples = new Map();
        for (const viewer of viewers) {
          const role = viewer?.role;
          if (!regime.roles.includes(role)) {
            issues.push(`${id}: unexpected viewer ${String(role)}`);
            continue;
          }
          if (attemptSamples.has(role)) {
            issues.push(`${id}: duplicate viewer ${role}`);
            continue;
          }
          const values = valuesOf(viewer, plan.observationMs);
          attemptSamples.set(role, values);
          if (REQUIRED.some(name => values[name] === null) || values.presentedFrames <= 0 ||
              values.rawFourKShare === null || values.rawDroppedFrameShare === null || values.fatalErrors > 0) {
            issues.push(`${id}: incomplete playback or fatal error for ${role}`);
          }
          if (values.firstFrameMs !== null && values.firstFrameMs > plan.startupTimeoutMs) issues.push(`${id}: first-frame deadline missed by ${role}`);
          if (v >= 4 && values.navigationToReadyMs === undefined) issues.push(`${id}: incomplete navigation sample for ${role}`);
          if (values.elapsedMediaMs !== null && values.elapsedMediaMs < plan.observationMs * MIN_MEDIA_PROGRESS_SHARE) {
            issues.push(`${id}: insufficient rendered media progress for ${role}`);
          }
          if (mode === ORIGIN && values.verifiedPeerBytes > 0) issues.push(`${id}: origin-only viewer ${role} consumed peer media`);
        }
        for (const role of regime.roles) if (!attemptSamples.has(role)) issues.push(`${id}: missing viewer ${role}`);
        const roomSample = roomHttpValues(roomHttp, regime.roles);
        if (v >= 3 && !roomSample) issues.push(`${id}: incomplete room HTTP sample`);
        if (issues.length !== issuesBefore) continue;
        for (const [role, values] of attemptSamples) samplesByKey.set(key(trial, regime.id, mode, role), values);
        if (roomSample) {
          roomSamplesByKey.set(id, roomSample);
          if (v >= 5) matchedRooms.set(id, roomHttp);
        }
        completeAttempts++;
      }
    }
  }

  const cohorts = plan.regimes.flatMap(regime => regime.roles.map(role => {
    const samples = Object.fromEntries(PLAYBACK_MODES.map(mode => [mode, Array.from({ length: plan.repeats }, (_, index) => samplesByKey.get(key(index + 1, regime.id, mode, role)))]));
    return roleCohort(regime, role, samples, plan.repeats, targets);
  }));
  const matchedMedia = { status: "unavailable" };
  const matchedDeltas = new Map();
  if (v >= 5) {
    const sizes = matchedMediaCatalogue(media);
    const comparisons = plan.regimes.flatMap(({ id: regime, roles }) => Array.from({ length: plan.repeats }, (_, index) => {
      const trial = index + 1, reference = matchedRooms.get(key(trial, regime, ORIGIN));
      return [STEADY_OFF, STEADY_ON].map(mode => {
        const id = key(trial, regime, mode);
        const comparison = compareMatchedMedia(reference, matchedRooms.get(id), roles, sizes);
        if (comparison.status === "complete") matchedDeltas.set(id, comparison.matchedDeltaBytes);
        return { trial, regime, mode, ...comparison };
      });
    }).flat());
    Object.assign(matchedMedia, { status: comparisons.every(row => row.status === "complete") ? "complete" : "incomplete", comparisons });
  }

  const rooms = plan.regimes.map(({ id, sharingRoles }) => {
    const peerModes = [STEADY_OFF, STEADY_ON];
    const samples = Object.fromEntries(PLAYBACK_MODES.map(mode => [mode, Array.from({ length: plan.repeats }, (_, index) => roomSamplesByKey.get(key(index + 1, id, mode)))]));
    const metrics = Object.fromEntries(PLAYBACK_MODES.map(mode => [mode, describeByMetric(samples[mode], ROOM_HTTP_FIELDS)]));
    const againstOrigin = Object.fromEntries(peerModes.map(mode => [mode, describeDeltas(samples[mode], samples[ORIGIN], ROOM_HTTP_FIELDS)]));
    const applicable = sharingRoles.length > 0;
    const originDisplacement = Object.fromEntries(peerModes.map(mode => {
      const matched = describe(Array.from({ length: plan.repeats }, (_, index) => matchedDeltas.get(key(index + 1, id, mode))));
      return [mode, {
        originBodyBytes: bound(againstOrigin[mode].originBodyBytes, plan.repeats, -1, { applicable }),
        matchedOriginBodyBytes: bound(matched, plan.repeats, -1, { applicable }),
      }];
    }));
    return { regime: id, metrics, againstOrigin, originDisplacement };
  });

  return {
    profile: plan.profile,
    thresholds: { ...targets, minimumRepetitions: MIN_PAIRED_REPETITIONS, minVerifiedPeerShare: MIN_PEER_SHARE,
      minObservedMediaProgressShare: MIN_MEDIA_PROGRESS_SHARE },
    execution: { ok: issues.length === 0, expectedAttempts: plan.repeats * plan.regimes.length * PLAYBACK_MODES.length, completeAttempts, issues },
    acceptance: { product: "not-assessed", servingCost: "not-assessed", reason: "Loopback playback and payload measurements do not measure physical devices, public paths, wire egress or cost." },
    cohorts,
    rooms,
    matchedMedia,
  };
}

export function evaluatePairedPlaybackGates(summary, candidate) {
  if (candidate !== STEADY_OFF && candidate !== STEADY_ON) {
    throw new TypeError("Expected a peer-first candidate mode");
  }
  const failedGates = [];
  for (const { regime, role, startup, quality, sharing, absoluteFourKShare } of summary.cohorts) {
    const groups = [
      [ORIGIN, "startup", startup[ORIGIN]],
      [candidate, "startup", startup[candidate]],
      [candidate, "quality", quality[candidate]],
      [candidate, "sharing", { verifiedPeerShare: sharing[candidate] }],
    ];
    if (summary.thresholds?.min4kShare !== undefined) {
      groups.push(
        [ORIGIN, "quality", { absoluteFourKShare: absoluteFourKShare[ORIGIN] }],
        [candidate, "quality", { absoluteFourKShare: absoluteFourKShare[candidate] }],
      );
    }
    for (const [mode, group, gates] of groups) {
      for (const [metric, gate] of Object.entries(gates)) {
        if (gate.status !== "pass" && gate.status !== "not-applicable") {
          failedGates.push({ regime, role, mode, group, metric, ...gate });
        }
      }
    }
  }
  for (const { regime, originDisplacement } of summary.rooms) {
    for (const [metric, gate] of Object.entries(originDisplacement[candidate])) {
      if (gate.status !== "pass" && gate.status !== "not-applicable") {
        failedGates.push({ regime, mode: candidate, group: "originDisplacement", metric, ...gate });
      }
    }
  }
  return { candidate, ok: summary.execution.ok && failedGates.length === 0, failedGates };
}
