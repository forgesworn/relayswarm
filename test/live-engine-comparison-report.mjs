import { readLivePlaybackArm, sameLivePublication } from "./live-audience-delay-report.mjs";
import { compareMatchedMedia, matchedMediaCatalogue } from "./playback-qualification-media.mjs";

export const LIVE_ENGINES = ["origin", "relayswarm", "novage"];
export const SUSTAINED_LIVE_ENGINES = ["origin", "relayswarm"];
export const PROJECTION_COMPARISON_KIND = "relayswarm-live-projection-comparison";
export const PROJECTION_POLICIES = ["legacy", "size-scoped"];
export const SUSTAINED_LIVE_MAX_REPEATS = 2;
export const SUSTAINED_LIVE_WINDOW_MS = 300_000;
const ROLES = ["donor", "audience"];
const LAG_TOLERANCE_MS = 1000;
const count = value => Number.isSafeInteger(value) && value >= 0;

export function readPeerEgress(row) {
  const { before, after, paths, browserVersions, teardown } = row.egress ?? {};
  const start = before?.qdisc, end = after?.qdisc;
  const timed = capture => Number.isFinite(capture.qdiscReadStartedEpochMs) && Number.isFinite(capture.qdiscReadFinishedEpochMs) &&
    capture.qdiscReadStartedEpochMs <= capture.qdiscReadFinishedEpochMs;
  if (!start?.ok || !end?.ok || start.operation !== "readback" || end.operation !== "readback" ||
      !start.namespaceInode || start.namespaceInode !== end.namespaceInode ||
      [start, end].some(capture => !Array.isArray(capture.interfaces) || capture.interfaces.join(",") !== "lo,peer0" ||
        !Array.isArray(capture.qdiscs) || capture.qdiscs.length !== 1) ||
      start.profile?.id !== "fixture-donor-peer-link-10mbit" || start.profile.capBitsPerSecond !== 10_000_000 ||
      start.profile.device !== "peer0" || start.profile.selector?.direction !== "egress" || start.profile.selector.traffic !== "all" ||
      JSON.stringify(start.profile) !== JSON.stringify(end.profile) ||
      !timed(start) || start.qdiscReadFinishedEpochMs >= row.cutoffEpochMs || !timed(end) ||
      end.qdiscReadStartedEpochMs < row.cutoffEpochMs - 10 || end.qdiscReadFinishedEpochMs > row.cutoffEpochMs + 500 ||
      !browserVersions?.donor || browserVersions.donor !== browserVersions.audience || !teardown?.ok || teardown.namespacesRemoved !== 2) return null;
  const [initial] = start.qdiscs, [final] = end.qdiscs;
  const names = ["bytes", "packets", "drops", "overlimits"];
  if (![initial, final].every(qdisc => qdisc?.root === true && qdisc.handle === "10:" && qdisc.kind === "tbf") ||
      names.some(name => !count(initial[name]) || !count(final[name]) || final[name] < initial[name])) return null;
  const shaped = Object.fromEntries(names.map(name => [name, final[name] - initial[name]]));
  const validPaths = ROLES.every(role => {
    const path = paths?.[role], read = path?.terminalRead;
    return path?.supported && read?.sampled && read.cutoffEpochMs === row.cutoffEpochMs && path.dropped === 0 &&
      !path.alternateWithData && Array.isArray(path.observations) && !path.observations.some(sample => sample.selection === "alternate");
  });
  if (!validPaths) return null;
  if (row.engine === "origin" && !ROLES.every(role => paths[role].status === "no-connection")) return null;
  const appPeerBytes = row.viewers.reduce((sum, viewer) => sum + (row.engine === "novage" ? viewer.novage.downloadedBytes : viewer.verifiedPeerBytes), 0);
  const scopedTraffic = paths.donor.beforeCutoff?.expected?.sent > 0 && paths.audience.beforeCutoff?.expected?.received > 0;
  if (!count(appPeerBytes) || (appPeerBytes > 0 && (!scopedTraffic || shaped.packets === 0))) return null;
  return { shaped, scopedTraffic, chrome: browserVersions.donor,
    // The root shaper caps all packets on the only peer interface even when
    // the browser could not attribute every data-channel interval.
    fullyAttributed: ROLES.every(role => paths[role].status !== "unassessed"), profile: start.profile.id };
}

function novageWholePeerMedia(row, sizes) {
  const role = "audience";
  const { novage } = row.viewers.find(viewer => viewer.role === role);
  const media = row.roomHttp.viewers.find(viewer => viewer.role === role)?.matchedMedia;
  if (!Array.isArray(novage?.validated) || !Array.isArray(media?.accepted) || !Array.isArray(media?.http)) return null;
  const { accepted, http } = media;
  if (!accepted.every(entry => Array.isArray(entry) && sizes?.[entry[0]] === entry[1] && count(entry[1])) ||
      !http.every(entry => Array.isArray(entry) && sizes?.[entry[0]] !== undefined && count(entry[1]))) return null;
  const counts = new Map();
  for (const witness of novage.validated) {
    const { id, epochMs } = witness ?? {};
    if (sizes?.[id] === undefined || !Number.isFinite(epochMs)) return null;
    if (epochMs <= row.cutoffEpochMs) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const httpBodies = new Set(http.filter(([, bodyBytes]) => bodyBytes > 0).map(([id]) => id));
  const objects = accepted.filter(([id]) => counts.get(id) === 1 && !httpBodies.has(id));
  const bytes = objects.reduce((total, [, size]) => total + size, 0);
  return bytes <= novage.downloadedBytes ? { objects: objects.length, bytes } : null;
}

function compareLivePair(control, candidate, sizes, referenceOriginOnly, sustainedMedia) {
  if (!control || !candidate) return null;
  const phase = control.arm.publication;
  const comparablePublication = sameLivePublication(phase, candidate.arm.publication);
  const matched = compareMatchedMedia(control.row.roomHttp, candidate.row.roomHttp, ROLES, sizes, { referenceOriginOnly,
    ...(sustainedMedia && { nominalPublication: { media: sustainedMedia, phase: comparablePublication ? phase : null,
      observationMs: SUSTAINED_LIVE_WINDOW_MS } }) });
  const lag = Object.fromEntries(ROLES.map(role => {
    const origin = control.arm.viewers[role].lag, peer = candidate.arm.viewers[role].lag;
    return [role, origin && peer ? { p50DifferenceMs: peer.p50Ms - origin.p50Ms, p95DifferenceMs: peer.p95Ms - origin.p95Ms } : null];
  }));
  const viewers = [...Object.values(control.arm.viewers), ...Object.values(candidate.arm.viewers)];
  return {
    comparablePublication,
    comparableLag: Object.values(lag).every(sample => sample && Object.values(sample).every(value => Math.abs(value) <= LAG_TOLERANCE_MS)),
    lag, playbackQuality: viewers.every(viewer => viewer.quality === "pass" && viewer.targetStatus === "pass" && viewer.visibleThroughout),
    roomOriginBodyDeltaBytes: candidate.arm.roomHttp.originBodyBytes - control.arm.roomHttp.originBodyBytes,
    matchedOriginBodies: matched,
  };
}

function projectionEvidence(row, expected) {
  if (!expected || row.engine !== "relayswarm" || row.delaySeconds !== 3 ||
      !row.viewers.every(viewer => viewer.mode === "peer-first" && viewer.serving === (viewer.role === "donor") &&
      (viewer.role !== "donor" || viewer.uploadLimit === 1_250_000) &&
      viewer.warmAheadEnabled === false && viewer.steadyPeerWindow === false && viewer.core === "ready" &&
      viewer.projectionCore?.sha256 === expected && viewer.projectionCore.selection === "wasm" &&
      viewer.projectionCore.fallbacks === 0)) return null;
  const audience = row.viewers.find(viewer => viewer.role === "audience");
  const eligibility = audience?.peerTimeline?.eligibility;
  if (!Array.isArray(eligibility?.records) || !count(eligibility.dropped) || !count(eligibility.counters?.["projected-late"]) ||
      !count(eligibility.sizeScopedProjectionRelaxed) || (row.projectionPolicy === "legacy" && eligibility.sizeScopedProjectionRelaxed !== 0)) return null;
  return { projectedLate: eligibility.counters["projected-late"], evictedDecisions: eligibility.dropped,
    sizeScopedProjectionRelaxed: eligibility.sizeScopedProjectionRelaxed,
    retainedNoHaveEntryDeclines: eligibility.records.filter(row => row?.reason === "projected-late" &&
      row.matchingHave === false && row.projection?.stage === "entry").length };
}

export function summarizeLiveEngineComparison({ kind, source, media, plan, trials, failures }) {
  const issues = [...failures];
  const equalPeerEgress = plan.profile === "equal-peer-egress";
  const sustained = plan.sustained === true;
  const projection = kind === PROJECTION_COMPARISON_KIND;
  const engines = projection ? PROJECTION_POLICIES : sustained ? SUSTAINED_LIVE_ENGINES : LIVE_ENGINES;
  const plannedArms = projection ? plan.projectionPolicies : plan.engines;
  const armName = row => projection ? row.projectionPolicy : row.engine;
  if (projection) {
    const [legacy, candidate] = engines.map(name => plan.coreBuilds?.[name]);
    if (!sustained || plan.repeats !== 2 || source?.dirty !== false || candidate?.commit !== source?.commit ||
        ![legacy, candidate].every(build => /^[0-9a-f]{40}$/u.test(build?.commit ?? "") && /^[0-9a-f]{64}$/u.test(build?.sha256 ?? "")) ||
        legacy.sha256 === candidate.sha256 || legacy.commit === candidate.commit) {
      issues.push("The projection comparison requires two reversed pairs and distinct pinned WASM builds on clean source.");
    }
  }
  if (sustained && (!equalPeerEgress || plan.observationMs !== SUSTAINED_LIVE_WINDOW_MS ||
      !Number.isSafeInteger(plan.repeats) || plan.repeats < 1 || plan.repeats > SUSTAINED_LIVE_MAX_REPEATS ||
      !Array.isArray(plannedArms) || plannedArms.length !== engines.length || engines.some((name, index) => plannedArms[index] !== name))) {
    issues.push(projection ? "The projection profile requires calibrated 300-second legacy and size-scoped pairs."
      : "The sustained profile requires one or two calibrated 300-second origin and RelaySwarm pairs.");
  }
  const sizes = matchedMediaCatalogue(media);
  const expectedArms = plan.repeats * engines.length;
  if (sustained && plan.repeats === 2 && trials.length === expectedArms) {
    const order = [...engines, ...engines.toReversed()];
    const serial = trials.every((row, index) => row.trial === 1 + Math.floor(index / engines.length) &&
      armName(row) === order[index] && (index === 0 || row.publication?.publicationEpochMs >= trials[index - 1].cutoffEpochMs));
    if (!serial) issues.push("Two sustained pairs require serial arms in reversed order.");
  }
  const chromeBuilds = new Set();
  let completeArms = 0;
  for (const row of trials) {
    if (!engines.includes(armName(row)) || !Number.isSafeInteger(row.trial) || row.trial < 1 || row.trial > plan.repeats) {
      issues.push(`Unexpected arm ${row.trial}/${armName(row)}`);
    }
  }
  const comparisons = Array.from({ length: plan.repeats }, (_, index) => {
    const trial = index + 1;
    const arms = Object.fromEntries(engines.map(engine => {
      const label = `${trial}/${engine}`;
      const rows = trials.filter(row => row.trial === trial && armName(row) === engine);
      if (rows.length !== 1) { issues.push(`${label}: expected exactly one arm`); return [engine, null]; }
      const [row] = rows;
      if (row.failures.length) { issues.push(...row.failures.map(message => `${label}: ${message}`)); return [engine, null]; }
      if (row.delaySeconds !== 3) { issues.push(`${label}: expected the same 8s/11s target profile`); return [engine, null]; }
      const before = issues.length;
      const arm = readLivePlaybackArm(row, plan.observationMs, issues, label);
      if (!arm || issues.length !== before) return [engine, null];
      const policyEvidence = projection ? projectionEvidence(row, plan.coreBuilds?.[engine]?.sha256) : null;
      if (projection && !policyEvidence) {
        issues.push(`${label}: expected stock playback settings and verified WASM selection with projection diagnostics`);
        return [engine, null];
      }
      const peer = engine === "novage" ? novageWholePeerMedia(row, sizes) : null;
      if (engine === "novage" && (!peer || !(row.tracker?.forwardedAnswers > 0) || row.viewers.some(({ role, novage }) =>
        novage?.upload !== (role === "donor") || !count(novage?.downloadedBytes) || !count(novage?.queuedUploadBytes) ||
        (role === "audience" && novage.queuedUploadBytes !== 0) || !(novage.peerConnects > 0)))) {
        issues.push(`${label}: missing connected-peer or media-attribution evidence`);
        return [engine, null];
      }
      const egress = equalPeerEgress ? readPeerEgress(row) : null;
      if (equalPeerEgress && !egress) {
        issues.push(`${label}: incomplete calibrated peer egress or selected path evidence`);
        return [engine, null];
      }
      if (sustained && egress) chromeBuilds.add(egress.chrome);
      completeArms++;
      return [engine, { row, arm, peer, egress, policyEvidence }];
    }));
    const [control, candidate] = engines;
    const controls = Object.fromEntries(engines.slice(1)
      .map(engine => [engine, compareLivePair(arms[control], arms[engine], sizes, !projection, sustained ? media : null)]));
    for (const [engine, result] of Object.entries(controls)) {
      if (result && result.matchedOriginBodies.status !== "complete") issues.push(`${trial}/${engine}: incomplete matched media`);
    }
    const egress = equalPeerEgress ? Object.fromEntries(engines.map(engine => [engine, arms[engine]?.egress ?? null])) : null;
    if (egress) {
      const versions = Object.values(egress).map(result => result?.chrome);
      if (versions.every(Boolean) && new Set(versions).size !== 1) issues.push(`${trial}: the engines used different Chrome builds`);
    }
    const comparison = { trial, controls, ...(!sustained && { novageWholePeerMedia: arms.novage?.peer ?? null }),
      ...(sustained && { verifiedAudiencePeerBytes: arms[candidate]?.arm.viewers.audience.verifiedPeerBytes ?? null }),
      ...(projection && { projectionEvidence: Object.fromEntries(engines.map(name => [name, arms[name]?.policyEvidence ?? null])),
        legacyVerifiedAudiencePeerBytes: arms[control]?.arm.viewers.audience.verifiedPeerBytes ?? null }),
      ...(egress && { egress }) };
    if (sustained) {
      const pair = controls[candidate];
      const matched = pair?.matchedOriginBodies;
      if (projection) {
        comparison.projectionGates = matched?.status === "complete" ? {
          sizeScopedDecisionObserved: arms[candidate].policyEvidence.sizeScopedProjectionRelaxed > 0,
          audienceMatchedOriginReduced: matched.viewers.find(viewer => viewer.role === "audience").matchedDeltaBytes < 0,
          audienceVerifiedPeerBytesIncreased: comparison.verifiedAudiencePeerBytes > comparison.legacyVerifiedAudiencePeerBytes,
        } : null;
      }
      comparison.sustainedOutcome = matched?.status === "complete"
        ? sustainedOutcome(pair, comparison.verifiedAudiencePeerBytes) : "incomplete";
      if (comparison.sustainedOutcome === "pass" && projection && !Object.values(comparison.projectionGates).every(Boolean)) {
        comparison.sustainedOutcome = "fail";
      }
    }
    return comparison;
  });
  if (sustained && plan.repeats > 1 && chromeBuilds.size > 1) issues.push("The sustained pairs used different Chrome builds across repeats.");
  const ok = !issues.length && completeArms === expectedArms;
  const allPairsPassed = comparisons.every(pair => pair.sustainedOutcome === "pass");
  return { execution: { ok, expectedArms, completeArms, issues },
    lagToleranceMs: LAG_TOLERANCE_MS, uploadLimitsEquivalent: projection && ok,
    ...(equalPeerEgress && { peerNetworkCapVerified: ok }),
    ...(sustained && { sustainedOutcome: ok ? (allPairsPassed ? "pass" : "fail") : "incomplete" }), comparisons };
}

function sustainedOutcome(pair, verifiedAudiencePeerBytes) {
  return pair.comparablePublication && pair.comparableLag && pair.playbackQuality &&
    pair.roomOriginBodyDeltaBytes < 0 && pair.matchedOriginBodies.matchedDeltaBytes < 0 &&
    verifiedAudiencePeerBytes > 0 ? "pass" : "fail";
}
