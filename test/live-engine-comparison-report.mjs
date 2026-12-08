import { readLivePlaybackArm, sameLivePublication } from "./live-audience-delay-report.mjs";
import { compareMatchedMedia, matchedMediaCatalogue } from "./playback-qualification-media.mjs";

export const LIVE_ENGINES = ["origin", "relayswarm", "novage"];
const ROLES = ["donor", "audience"];
const LAG_TOLERANCE_MS = 1000;
const count = value => Number.isSafeInteger(value) && value >= 0;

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

function compareAgainstOrigin(control, candidate, sizes) {
  if (!control || !candidate) return null;
  const matched = compareMatchedMedia(control.row.roomHttp, candidate.row.roomHttp, ROLES, sizes);
  const lag = Object.fromEntries(ROLES.map(role => {
    const origin = control.arm.viewers[role].lag, peer = candidate.arm.viewers[role].lag;
    return [role, origin && peer ? { p50DifferenceMs: peer.p50Ms - origin.p50Ms, p95DifferenceMs: peer.p95Ms - origin.p95Ms } : null];
  }));
  const viewers = [...Object.values(control.arm.viewers), ...Object.values(candidate.arm.viewers)];
  return {
    comparablePublication: sameLivePublication(control.arm.publication, candidate.arm.publication),
    comparableLag: Object.values(lag).every(sample => sample && Object.values(sample).every(value => Math.abs(value) <= LAG_TOLERANCE_MS)),
    lag, playbackQuality: viewers.every(viewer => viewer.quality === "pass" && viewer.targetStatus === "pass" && viewer.visibleThroughout),
    roomOriginBodyDeltaBytes: candidate.arm.roomHttp.originBodyBytes - control.arm.roomHttp.originBodyBytes,
    matchedOriginBodies: matched,
  };
}

export function summarizeLiveEngineComparison({ media, plan, trials, failures }) {
  const issues = [...failures];
  const sizes = matchedMediaCatalogue(media);
  const expectedArms = plan.repeats * LIVE_ENGINES.length;
  let completeArms = 0;
  for (const row of trials) {
    if (!LIVE_ENGINES.includes(row.engine) || !Number.isSafeInteger(row.trial) || row.trial < 1 || row.trial > plan.repeats) {
      issues.push(`Unexpected arm ${row.trial}/${row.engine}`);
    }
  }
  const comparisons = Array.from({ length: plan.repeats }, (_, index) => {
    const trial = index + 1;
    const arms = Object.fromEntries(LIVE_ENGINES.map(engine => {
      const label = `${trial}/${engine}`;
      const rows = trials.filter(row => row.trial === trial && row.engine === engine);
      if (rows.length !== 1) { issues.push(`${label}: expected exactly one arm`); return [engine, null]; }
      const [row] = rows;
      if (row.failures.length) { issues.push(...row.failures.map(message => `${label}: ${message}`)); return [engine, null]; }
      if (row.delaySeconds !== 3) { issues.push(`${label}: expected the same 8s/11s target profile`); return [engine, null]; }
      const before = issues.length;
      const arm = readLivePlaybackArm(row, plan.observationMs, issues, label);
      if (!arm || issues.length !== before) return [engine, null];
      const peer = engine === "novage" ? novageWholePeerMedia(row, sizes) : null;
      if (engine === "novage" && (!peer || !(row.tracker?.forwardedAnswers > 0) || row.viewers.some(({ role, novage }) =>
        novage?.upload !== (role === "donor") || !count(novage?.downloadedBytes) || !count(novage?.queuedUploadBytes) ||
        (role === "audience" && novage.queuedUploadBytes !== 0) || !(novage.peerConnects > 0)))) {
        issues.push(`${label}: missing connected-peer or media-attribution evidence`);
        return [engine, null];
      }
      completeArms++;
      return [engine, { row, arm, peer }];
    }));
    const { origin, relayswarm, novage } = arms;
    const controls = {
      relayswarm: compareAgainstOrigin(origin, relayswarm, sizes),
      novage: compareAgainstOrigin(origin, novage, sizes),
    };
    for (const [engine, result] of Object.entries(controls)) {
      if (result && result.matchedOriginBodies.status !== "complete") issues.push(`${trial}/${engine}: incomplete matched media`);
    }
    return { trial, controls, novageWholePeerMedia: novage?.peer ?? null };
  });
  return { execution: { ok: !issues.length && completeArms === expectedArms, expectedArms, completeArms, issues },
    lagToleranceMs: LAG_TOLERANCE_MS, uploadLimitsEquivalent: false, comparisons };
}
