import { readLivePlaybackArm, sameLivePublication } from "./live-audience-delay-report.mjs";
import { readPeerEgress } from "./live-engine-comparison-report.mjs";
import { compareMatchedMedia, matchedMediaCatalogue } from "./playback-qualification-media.mjs";

export const AUDIENCE_HORIZON_ARMS = ["stock", "audience-6s"];
export const AUDIENCE_EXCLUSIVE_ARMS = ["ordinary", "exclusive-origin"];
const ROLES = ["donor", "audience"];
const LAG_TOLERANCE_MS = 1000;
const count = n => Number.isSafeInteger(n) && n >= 0;
const delta = (control, candidate) => ({ control, candidate, delta: candidate - control });
const pass = ok => ok ? "pass" : "fail";

function summariseLoads(probe, start, cutoff, tight, role) {
  const { initial, terminal, mounts, dropped, loads } = probe ?? {};
  const target = role === "audience" ? 11 : 8;
  if (mounts !== 1 || dropped !== 0 || ![initial, terminal].every(config =>
    config?.maxBufferLength === (tight ? 6 : 20) && config.maxMaxBufferLength === (tight ? 6 : 30) &&
    config.liveSyncDuration === target && config.autoLevelEnabled === true && config.enableWorker === true) ||
    !Array.isArray(loads) || !loads.length || loads.length > 96 || !loads.every((row, index) =>
      Number.isFinite(row.atEpochMs) && row.atEpochMs >= (index ? loads[index - 1].atEpochMs : start) && row.atEpochMs <= cutoff &&
      [row.sequence, row.level, row.discontinuity].every(count) && typeof row.playing === "boolean")) return null;
  const leads = loads.filter(row => row.playing && Number.isFinite(row.currentTime) && Number.isFinite(row.fragmentStart))
    .map(row => (row.fragmentStart - row.currentTime) * 1000).sort((a, b) => a - b);
  return { demandRows: loads.length, playingLeadSamples: leads.length,
    playingLeadP50Ms: leads.length ? leads[Math.ceil(leads.length / 2) - 1] : null };
}

function haveDecisions(eligibility) {
  const { records, counters, dropped } = eligibility ?? {};
  if (dropped !== 0 || !Array.isArray(records) || !records.length || records.length > 64 || !counters ||
      !Object.values(counters).every(count) || Object.values(counters).reduce((a, b) => a + b, 0) !== records.length ||
      !["have-at-entry", "have-after-wait"].every(reason => count(counters[reason])) ||
      !records.every(row => Object.hasOwn(counters, row?.reason))) return null;
  // These are SDK decisions, including declined candidates. The first exact
  // holder check can follow key derivation and is distinct from FRAG_LOADING.
  const atEntry = records.filter(row => row.reason === "have-at-entry" && row.matchingHave === true).length;
  const afterWait = records.filter(row => row.reason === "have-after-wait" && row.matchingHave === true).length;
  if (atEntry !== counters["have-at-entry"] || afterWait !== counters["have-after-wait"]) return null;
  const projectedLateWithHaveAtEntry = records.filter(row =>
    row.reason === "projected-late" && row.projection?.stage === "entry" && row.matchingHave === true).length;
  return { decisionRows: records.length, haveAtEntry: atEntry, haveAfterWait: afterWait, projectedLateWithHaveAtEntry };
}

function matchedHttp(control, candidate, sizes) {
  const comparison = compareMatchedMedia(control, candidate, ROLES, sizes, { referenceOriginOnly: false });
  const amounts = ({ commonObjects, commonAcceptedBytes, originOnlyMatchedBytes, candidateMatchedBytes,
    originOnlyResidualBytes, candidateResidualBytes }) => ({
    commonObjects, commonAcceptedBytes, commonBodyBytes: delta(originOnlyMatchedBytes, candidateMatchedBytes),
    residualBodyBytes: delta(originOnlyResidualBytes, candidateResidualBytes),
  });
  if (comparison.status !== "complete") return comparison;
  return { status: "complete", ...amounts(comparison), viewers: comparison.viewers.map(viewer => ({ role: viewer.role, ...amounts(viewer) })) };
}

function exclusiveGeometry(trace, treatment, from, cutoff) {
  const { rows, dropped, epochAtBaseMs } = trace ?? {};
  if (dropped !== 0 || !Number.isFinite(epochAtBaseMs) || !Array.isArray(rows) || !rows.length) return null;
  // Trace positions are floor-rounded monotonic times. Include a command only
  // if its whole recorded millisecond lies inside the common publication window.
  const inWindow = row => count(row?.at) && epochAtBaseMs + row.at >= from && epochAtBaseMs + row.at + 1 <= cutoff;
  const byLoad = new Map();
  for (const row of rows) {
    if (!count(row?.load)) continue;
    if (!byLoad.has(row.load)) byLoad.set(row.load, []);
    byLoad.get(row.load).push(row);
  }
  const starts = rows.filter(row => row?.k === "xfer" && row.op === "start");
  if (!treatment && starts.some(row => row.qualificationExclusiveOrigin === true)) return null;
  const marked = starts.filter(row => row.qualificationExclusiveOrigin === true && inWindow(row));
  const geometry = marked.map(start => {
    const loadRows = byLoad.get(start.load) ?? [];
    const demand = loadRows.find(row => row.k === "load");
    const commands = start.out?.c;
    if (!demand || ![demand.sn, demand.cc, demand.level].every(count) || !(demand.budgetMs > 0) ||
        start.exclusiveOrigin !== true || start.peerOnly === true || !Number.isFinite(start.at) ||
        !Number.isFinite(start.deadline) || start.deadline <= start.at || !count(start.pieceSize) ||
        start.pieceSize === 0 || !count(start.pieces) || start.pieces < 2 ||
        !(start.size > 0) || Math.ceil(start.size / start.pieceSize) !== start.pieces ||
        !Array.isArray(start.probePeers) || start.probePeers.length !== 1 ||
        !Array.isArray(commands) || commands.length !== 2) return null;
    const probe = commands.find(row => row.t === "request");
    const origin = commands.find(row => row.t === "origin");
    const withheld = Math.min(4, Math.floor(524_288 / start.pieceSize), start.pieces - 2);
    if (!probe || probe.peer !== start.probePeers[0] || probe.p?.[0] !== 0 || probe.p?.[1] !== 1 ||
        origin?.p?.[0] !== 1 || origin?.p?.[1] !== start.pieces - withheld) return null;
    const outcome = loadRows.find(row => row.k === "xferFinish" && inWindow(row));
    const source = loadRows.find(row => row.k === "origin" && row.ranged === true &&
      inWindow(row) && row.at >= start.at && row.range?.[0] === origin.p[0] && row.range?.[1] === origin.p[1]);
    const tail = [origin.p[1], start.pieces];
    const refillRequests = loadRows.filter(row => row.k === "xfer" && inWindow(row) && row.at < start.deadline)
      .flatMap(row => row.out?.c ?? []).filter(row => row.t === "request" && row.p?.[0] >= tail[0] && row.p?.[1] <= tail[1])
      .map(row => row.p);
    return { sequence: demand.sn, level: demand.level, discontinuity: demand.cc, pieceSize: start.pieceSize,
      size: start.size, budgetMs: demand.budgetMs, peerDeadlineRemainingMs: start.deadline - start.at, probe: probe.p,
      initialOrigin: origin.p, unassignedTail: tail, sourceInvokedAfterCoreStartMs: source ? source.at - start.at : null,
      refillRequests, delivered: outcome?.delivered ?? null,
      verifiedPeerBytes: outcome?.delivered && count(outcome.verifiedBytes) && count(outcome.originBytes) &&
        outcome.verifiedBytes === start.size && outcome.originBytes <= outcome.verifiedBytes
        ? outcome.verifiedBytes - outcome.originBytes : null };
  });
  const ordinaryUnknownStarts = starts.filter(row => inWindow(row) && row.exclusiveOrigin !== true && row.peerOnly !== true && row.probePeers?.length).length;
  if (geometry.some(row => !row)) return null;
  return { ordinaryUnknownStarts, qualifiedStarts: geometry.length,
    reservedTailStarts: geometry.filter(row => row.unassignedTail[1] > row.unassignedTail[0]).length,
    recordedPrefixStarts: geometry.filter(row => row.sourceInvokedAfterCoreStartMs !== null).length,
    refillStarts: geometry.filter(row => row.refillRequests.length).length, geometry };
}

function readArm(row, expected, observationMs, issues, label, exclusiveExperiment) {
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
    const tight = (exclusiveExperiment || expected === "audience-6s") && role === "audience";
    const loads = summariseLoads(viewer.acquisitionHorizon, arm.publication.publicationEpochMs, row.cutoffEpochMs, tight, role);
    if (viewer.mode !== "peer-first" || viewer.serving !== (role === "donor") ||
        (role === "donor" && viewer.uploadLimit !== 1_250_000) || viewer.core !== "ready" ||
        viewer.warmAheadEnabled !== false || viewer.steadyPeerWindow !== false || !loads) {
      issues.push(`${label}: missing ${role} stock delivery, buffer, ABR, or upload witness`);
    }
    witnesses[role] = { loads, have: haveDecisions(viewer.peerTimeline?.eligibility),
      ...(exclusiveExperiment && { exclusive: exclusiveGeometry(viewer.trace, expected === "exclusive-origin" && role === "audience",
        arm.publication.publicationEpochMs, row.cutoffEpochMs) }),
    };
  }
  return issues.length === before ? { arm, row, egress, witnesses } : null;
}

function comparePair(trial, stock, tight, sizes, exclusiveExperiment) {
  if (!stock || !tight) return { trial, status: "incomplete" };
  const matched = matchedHttp(stock.row.roomHttp, tight.row.roomHttp, sizes);
  const comparablePublication = sameLivePublication(stock.arm.publication, tight.arm.publication);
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
  const candidateCore = tight.witnesses.audience.exclusive;
  const controlCore = stock.witnesses.audience.exclusive;
  const coreGeometryObserved = Boolean(controlCore?.ordinaryUnknownStarts && candidateCore?.reservedTailStarts &&
    candidateCore.recordedPrefixStarts && stock.witnesses.donor.exclusive && tight.witnesses.donor.exclusive);
  const acquisitionObserved = entryHaveDecisions && audienceAcquisitionLeadP50Ms;
  const status = matched.status !== "complete" || !(exclusiveExperiment ? coreGeometryObserved : acquisitionObserved) ||
    [quality, lagStatus].includes("incomplete") ? "incomplete" :
    pass(comparablePublication && sameChrome && quality === "pass" && lagStatus === "pass" && matched.commonBodyBytes.delta < 0 &&
      roomOriginBodyBytes.delta < 0 && audienceVerifiedPeerBytes.delta > 0 &&
      (exclusiveExperiment || (entryHaveDecisions.delta > 0 && audienceAcquisitionLeadP50Ms.delta < 0)));
  const evidence = ({ arm, egress, witnesses }) => ({ viewers: arm.viewers, egress, acquisition: witnesses });
  return { trial, status, comparablePublication, sameChrome, quality, lagStatus, lag, roomOriginBodyBytes, roomIncompleteBodyBytes,
    matched, audienceVerifiedPeerBytes, entryHaveDecisions, audienceAcquisitionLeadP50Ms,
    ...(exclusiveExperiment ? { coreGeometryObserved, ordinary: evidence(stock), exclusiveOrigin: evidence(tight) }
      : { stock: evidence(stock), audience6s: evidence(tight) }) };
}

export function summarizeLiveAudienceHorizon({ media, plan, trials, failures }) {
  if (plan?.profile !== "equal-peer-egress" || !Number.isSafeInteger(plan.repeats) || plan.repeats < 2 || plan.observationMs !== 30_000) {
    throw new TypeError("Expected an audience horizon plan with paired 30-second capped arms");
  }
  const exclusiveExperiment = plan.experiment === "exclusive-origin";
  const arms = exclusiveExperiment ? AUDIENCE_EXCLUSIVE_ARMS : AUDIENCE_HORIZON_ARMS;
  const issues = [...failures], sizes = matchedMediaCatalogue(media);
  const expectedArms = plan.repeats * arms.length;
  const measurements = new Map();
  for (const row of trials) {
    const { trial, horizon } = row ?? {};
    const label = `${trial}/${horizon}`;
    if (!Number.isSafeInteger(trial) || trial < 1 || trial > plan.repeats || !arms.includes(horizon) || measurements.has(label)) {
      issues.push(`Unexpected or duplicate arm ${label}`);
      continue;
    }
    measurements.set(label, readArm(row, horizon, plan.observationMs, issues, label, exclusiveExperiment));
  }
  const completeArms = [...measurements.values()].filter(Boolean).length;
  const pairs = Array.from({ length: plan.repeats }, (_, index) => {
    const trial = index + 1;
    for (const horizon of arms) if (!measurements.has(`${trial}/${horizon}`)) issues.push(`Missing arm ${trial}/${horizon}`);
    return comparePair(trial, ...arms.map(horizon => measurements.get(`${trial}/${horizon}`)), sizes, exclusiveExperiment);
  });
  const ok = !issues.length && completeArms === expectedArms;
  return { execution: { ok, issues, expectedArms, completeArms },
    comparison: { lagToleranceMs: LAG_TOLERANCE_MS, status: !ok || pairs.some(pair => pair.status === "incomplete") ? "incomplete" :
      pass(pairs.every(pair => pair.status === "pass")), pairs } };
}
