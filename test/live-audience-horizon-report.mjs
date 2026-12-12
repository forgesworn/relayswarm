import { readLivePlaybackArm, sameLivePublication } from "./live-audience-delay-report.mjs";
import { readPeerEgress, SUSTAINED_LIVE_WINDOW_MS } from "./live-engine-comparison-report.mjs";
import { compareMatchedMedia, matchedMediaCatalogue } from "./playback-qualification-media.mjs";
import { liveAudienceHorizonDemandLimit } from "./support/live-audience-horizon-probe.mjs";

export const AUDIENCE_HORIZON_ARMS = ["stock", "audience-6s"];
const ROLES = ["donor", "audience"];
const LAG_TOLERANCE_MS = 1000;
const count = n => Number.isSafeInteger(n) && n >= 0;
const delta = (control, candidate) => ({ control, candidate, delta: candidate - control });
const pass = ok => ok ? "pass" : "fail";

function summariseLoads(probe, start, cutoff, tight, role, observationMs) {
  const { initial, terminal, mounts, dropped, loads, priorPeerFirstSessions } = probe ?? {};
  const target = role === "audience" ? 11 : 8;
  const onePeerSession = priorPeerFirstSessions === 0 || (observationMs === 30_000 && priorPeerFirstSessions === undefined);
  if (!onePeerSession || mounts !== 1 || dropped !== 0 || ![initial, terminal].every(config =>
    config?.maxBufferLength === (tight ? 6 : 20) && config.maxMaxBufferLength === (tight ? 6 : 30) &&
    config.liveSyncDuration === target && config.autoLevelEnabled === true && config.enableWorker === true) ||
    !Array.isArray(loads) || !loads.length || loads.length > liveAudienceHorizonDemandLimit(observationMs) || !loads.every((row, index) =>
      Number.isFinite(row.atEpochMs) && row.atEpochMs >= (index ? loads[index - 1].atEpochMs : start) && row.atEpochMs <= cutoff &&
      [row.sequence, row.level, row.discontinuity].every(count) && typeof row.playing === "boolean")) return null;
  const leads = loads.filter(row => row.playing && Number.isFinite(row.currentTime) && Number.isFinite(row.fragmentStart))
    .map(row => (row.fragmentStart - row.currentTime) * 1000).sort((a, b) => a - b);
  return { demandRows: loads.length, playingLeadSamples: leads.length,
    playingLeadP50Ms: leads.length ? leads[Math.ceil(leads.length / 2) - 1] : null };
}

function matchDemandTiming(viewers) {
  const index = ({ acquisitionHorizon }) => {
    const byObject = new Map();
    for (const row of acquisitionHorizon.loads) {
      const key = JSON.stringify([row.discontinuity, row.level, row.sequence]);
      byObject.set(key, byObject.has(key) ? null : row);
    }
    return byObject;
  };
  const donor = index(viewers.find(viewer => viewer.role === "donor"));
  const audience = index(viewers.find(viewer => viewer.role === "audience"));
  const byLevel = new Map();
  let repeatedObjects = 0;
  for (const [key, request] of audience) {
    const source = donor.get(key);
    if (source === undefined) continue;
    if (source === null || request === null) {
      repeatedObjects++;
      continue;
    }
    if (!source.playing || !request.playing) continue;
    const times = byLevel.get(request.level) ?? [];
    if (!byLevel.has(request.level)) byLevel.set(request.level, times);
    times.push(request.atEpochMs - source.atEpochMs);
  }
  const renditions = [...byLevel].sort(([a], [b]) => a - b).map(([level, samples]) => {
    samples.sort((a, b) => a - b);
    const objects = samples.length;
    return { level, objects, audienceMinusDonorMs: { min: samples[0], p50: samples[Math.ceil(objects / 2) - 1], max: samples.at(-1) } };
  });
  return { repeatedObjects, renditions };
}

function haveDecisions(eligibility) {
  const { records, counters, dropped } = eligibility ?? {};
  if (!count(dropped) || !Array.isArray(records) || !records.length || records.length > 64 ||
      (dropped > 0 && records.length !== 64) || !counters) return null;
  const decisionRows = records.length + dropped;
  const totals = Object.values(counters);
  if (!count(decisionRows) || !totals.every(count) || totals.reduce((a, b) => a + b, 0) !== decisionRows ||
      !["have-at-entry", "have-after-wait"].every(reason => count(counters[reason]))) return null;
  // These are SDK decisions, including declined candidates. The first exact
  // holder check can follow key derivation and is distinct from FRAG_LOADING.
  const retained = new Map();
  let retainedProjectedEntry = 0;
  for (const row of records) {
    const reason = row?.reason;
    if (!Object.hasOwn(counters, reason) ||
        ((reason === "have-at-entry" || reason === "have-after-wait") && row.matchingHave !== true)) return null;
    const seen = (retained.get(reason) ?? 0) + 1;
    if (seen > counters[reason]) return null;
    retained.set(reason, seen);
    if (reason === "projected-late" && row.projection?.stage === "entry" && row.matchingHave === true) retainedProjectedEntry++;
  }
  const projectedEvictions = (counters["projected-late"] ?? 0) - (retained.get("projected-late") ?? 0);
  const projectedLateWithHaveAtEntry = eligibility.projectedLateWithHaveAtEntry === undefined && dropped === 0
    ? retainedProjectedEntry : eligibility.projectedLateWithHaveAtEntry;
  if (!count(projectedLateWithHaveAtEntry) || projectedLateWithHaveAtEntry < retainedProjectedEntry ||
      projectedLateWithHaveAtEntry > retainedProjectedEntry + projectedEvictions) return null;
  return { decisionRows, haveAtEntry: counters["have-at-entry"], haveAfterWait: counters["have-after-wait"], projectedLateWithHaveAtEntry };
}

function matchedHttp(control, candidate, sizes, nominalPublication) {
  const comparison = compareMatchedMedia(control, candidate, ROLES, sizes, { referenceOriginOnly: false, nominalPublication });
  const amounts = ({ commonObjects, commonAcceptedBytes, originOnlyMatchedBytes, candidateMatchedBytes,
    originOnlyResidualBytes, candidateResidualBytes }) => ({
    commonObjects, commonAcceptedBytes, commonBodyBytes: delta(originOnlyMatchedBytes, candidateMatchedBytes),
    residualBodyBytes: delta(originOnlyResidualBytes, candidateResidualBytes),
  });
  if (comparison.status !== "complete") return comparison;
  return { status: "complete", ...amounts(comparison), viewers: comparison.viewers.map(viewer => ({ role: viewer.role, ...amounts(viewer) })),
    ...(nominalPublication !== undefined && { publicationCohorts: comparison.publicationCohorts }) };
}

function readArm(row, expected, observationMs, issues, label) {
  if (!Array.isArray(row.failures) || row.failures.length || row.engine !== "relayswarm" || row.delaySeconds !== 3) {
    issues.push(`${label}: invalid or unsuccessful arm`);
    if (Array.isArray(row.failures)) issues.push(...row.failures.map(issue => `${label}: ${issue}`));
    return null;
  }
  const before = issues.length;
  const arm = readLivePlaybackArm(row, observationMs, issues, label);
  if (!arm || issues.length !== before) return null;
  const egress = readPeerEgress(row);
  if (!egress?.scopedTraffic) issues.push(`${label}: missing calibrated cap or connected peer path`);
  const witnesses = {};
  for (const viewer of row.viewers) {
    const { role } = viewer;
    const tight = expected === "audience-6s" && role === "audience";
    const loads = summariseLoads(viewer.acquisitionHorizon, arm.publication.publicationEpochMs, row.cutoffEpochMs, tight, role, observationMs);
    if (viewer.mode !== "peer-first" || viewer.serving !== (role === "donor") ||
        (role === "donor" && viewer.uploadLimit !== 1_250_000) || viewer.core !== "ready" ||
        viewer.warmAheadEnabled !== false || viewer.steadyPeerWindow !== false || !loads) {
      issues.push(`${label}: missing ${role} stock delivery, buffer, ABR, or upload witness`);
    }
    witnesses[role] = { loads, have: haveDecisions(viewer.peerTimeline?.eligibility) };
  }
  return issues.length === before ? { arm, row, egress, witnesses } : null;
}

function comparePair(trial, stock, tight, sizes, sustainedMedia) {
  if (!stock || !tight) return { trial, status: "incomplete" };
  const phase = stock.arm.publication;
  const comparablePublication = sameLivePublication(phase, tight.arm.publication);
  const nominalPublication = sustainedMedia ? { media: sustainedMedia, phase: comparablePublication ? phase : null,
    observationMs: SUSTAINED_LIVE_WINDOW_MS } : undefined;
  const matched = matchedHttp(stock.row.roomHttp, tight.row.roomHttp, sizes, nominalPublication);
  const sameChrome = stock.egress.chrome === tight.egress.chrome;
  const viewers = [...Object.values(stock.arm.viewers), ...Object.values(tight.arm.viewers)];
  const quality = viewers.some(viewer => viewer.quality === "incomplete" || viewer.visibleThroughout === null) ? "incomplete"
    : pass(viewers.every(viewer => viewer.quality === "pass" && viewer.targetStatus === "pass" && viewer.visibleThroughout));
  const lag = Object.fromEntries(ROLES.map(role => {
    const a = stock.arm.viewers[role].lag, b = tight.arm.viewers[role].lag;
    return [role, a && b ? { p50Ms: delta(a.p50Ms, b.p50Ms), p95Ms: delta(a.p95Ms, b.p95Ms) } : null];
  }));
  const lagStatus = Object.values(lag).some(value => !value) ? "incomplete" :
    pass(Object.values(lag).every(({ p50Ms, p95Ms }) =>
      Math.abs(p50Ms.delta) <= LAG_TOLERANCE_MS && Math.abs(p95Ms.delta) <= LAG_TOLERANCE_MS));
  const roomOriginBodyBytes = delta(stock.arm.roomHttp.originBodyBytes, tight.arm.roomHttp.originBodyBytes);
  const roomIncompleteBodyBytes = delta(stock.arm.roomHttp.originIncompleteBytes, tight.arm.roomHttp.originIncompleteBytes);
  const audienceVerifiedPeerBytes = delta(stock.arm.viewers.audience.verifiedPeerBytes, tight.arm.viewers.audience.verifiedPeerBytes);
  const a = stock.witnesses.audience.have, b = tight.witnesses.audience.have;
  const stockLead = stock.witnesses.audience.loads.playingLeadP50Ms, tightLead = tight.witnesses.audience.loads.playingLeadP50Ms;
  const audienceAcquisitionLeadP50Ms = stockLead !== null && tightLead !== null ? delta(stockLead, tightLead) : null;
  const entryHaveDecisions = a && b ? delta(a.haveAtEntry + a.projectedLateWithHaveAtEntry,
    b.haveAtEntry + b.projectedLateWithHaveAtEntry) : null;
  const status = matched.status !== "complete" || !entryHaveDecisions || !audienceAcquisitionLeadP50Ms ||
    [quality, lagStatus].includes("incomplete") ? "incomplete" :
    pass(comparablePublication && sameChrome && quality === "pass" && lagStatus === "pass" && matched.commonBodyBytes.delta < 0 &&
      roomOriginBodyBytes.delta < 0 && audienceVerifiedPeerBytes.delta > 0 && entryHaveDecisions.delta > 0 &&
      audienceAcquisitionLeadP50Ms.delta < 0);
  const evidence = ({ arm, row, egress, witnesses }) => ({ viewers: arm.viewers, egress, acquisition: witnesses,
    matchedDemand: matchDemandTiming(row.viewers) });
  return { trial, status, comparablePublication, sameChrome, quality, lagStatus, lag, roomOriginBodyBytes, roomIncompleteBodyBytes,
    matched, audienceVerifiedPeerBytes, entryHaveDecisions, audienceAcquisitionLeadP50Ms,
    stock: evidence(stock), audience6s: evidence(tight) };
}

export function summarizeLiveAudienceHorizon({ media, plan, trials, failures }) {
  const sustained = plan?.sustained === true;
  if (plan?.profile !== "equal-peer-egress" || !Number.isSafeInteger(plan.repeats) || plan.repeats < 2 ||
      (sustained ? plan.observationMs !== SUSTAINED_LIVE_WINDOW_MS || plan.repeats !== 2 : plan.observationMs !== 30_000)) {
    throw new TypeError("Expected paired 30-second capped arms or two sustained audience horizon pairs");
  }
  const issues = [...failures], sizes = matchedMediaCatalogue(media);
  const expectedArms = plan.repeats * AUDIENCE_HORIZON_ARMS.length;
  if (sustained && trials.length === expectedArms) {
    const order = [...AUDIENCE_HORIZON_ARMS, ...AUDIENCE_HORIZON_ARMS.toReversed()];
    const serial = trials.every((row, index) => row?.trial === 1 + Math.floor(index / AUDIENCE_HORIZON_ARMS.length) &&
      row.horizon === order[index] && (index === 0 || row.publication?.publicationEpochMs >= trials[index - 1]?.cutoffEpochMs));
    if (!serial) issues.push("Two sustained audience horizon pairs require serial arms in reversed order.");
  }
  const measurements = new Map();
  for (const row of trials) {
    const { trial, horizon } = row ?? {};
    const label = `${trial}/${horizon}`;
    if (!Number.isSafeInteger(trial) || trial < 1 || trial > plan.repeats || !AUDIENCE_HORIZON_ARMS.includes(horizon) || measurements.has(label)) {
      issues.push(`Unexpected or duplicate arm ${label}`);
      continue;
    }
    measurements.set(label, readArm(row, horizon, plan.observationMs, issues, label));
  }
  const complete = [...measurements.values()].filter(Boolean);
  const completeArms = complete.length;
  if (sustained && new Set(complete.map(({ egress }) => egress.chrome)).size > 1) {
    issues.push("Sustained audience horizon arms used different Chrome builds.");
  }
  const pairs = Array.from({ length: plan.repeats }, (_, index) => {
    const trial = index + 1;
    for (const horizon of AUDIENCE_HORIZON_ARMS) if (!measurements.has(`${trial}/${horizon}`)) issues.push(`Missing arm ${trial}/${horizon}`);
    return comparePair(trial, ...AUDIENCE_HORIZON_ARMS.map(horizon => measurements.get(`${trial}/${horizon}`)), sizes, sustained ? media : null);
  });
  const ok = !issues.length && completeArms === expectedArms;
  return { execution: { ok, issues, expectedArms, completeArms },
    comparison: { lagToleranceMs: LAG_TOLERANCE_MS, status: !ok || pairs.some(pair => pair.status === "incomplete") ? "incomplete" :
      pass(pairs.every(pair => pair.status === "pass")), pairs } };
}
