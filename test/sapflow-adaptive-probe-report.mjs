import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { readLivePlaybackArm, sameLivePublication } from "./live-audience-delay-report.mjs";
import { compareMatchedMedia, matchedMediaCatalogue } from "./playback-qualification-media.mjs";
import { summarizeSapflowAdaptiveDelivery } from "./sapflow-adaptive-delay-report.mjs";

const PACKAGERS = ["sapflow", "ffmpeg"];
const TREATMENTS = ["off", "on"];
const ROLES = ["donor", "audience"];
const ENGINES = ["origin", "relayswarm"];
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const count = value => Number.isSafeInteger(value) && value >= 0;
const delta = (off, on) => Number.isFinite(off) && Number.isFinite(on) ? { off, on, delta: on - off } : null;

function inspectTrace(viewer, configured, peerRoom, start, cutoff) {
  const trace = viewer?.swarmTrace;
  const validConfig = viewer?.adaptiveProbeConfigured === configured;
  if (!peerRoom) return { valid: validConfig && trace == null, proposals: 0, allocations: [] };
  const valid = validConfig && trace?.v === 1 && Number.isFinite(trace.epochAtBaseMs) && Number.isSafeInteger(trace.capacity) && trace.capacity > 0 &&
    trace.capacity <= 32_768 && trace.dropped === 0 && Array.isArray(trace.rows) && trace.rows.length <= trace.capacity;
  if (!valid) return { valid: false, proposals: null, allocations: [] };
  const marked = trace.rows.filter(row => row?.qualificationAdaptiveProbe === true);
  const proposals = marked.filter(row => row.k === "xfer" && row.op === "start" &&
    count(row.at) && count(row.load) && row.load > 0 &&
    Number.isSafeInteger(row.initialProbePieces) && row.initialProbePieces >= 2 && row.initialProbePieces <= 4);
  const inWindow = row => count(row?.at) && trace.epochAtBaseMs + row.at >= start && trace.epochAtBaseMs + row.at <= cutoff;
  const inWindowProposals = proposals.filter(inWindow);
  const allocations = inWindowProposals.flatMap(row => {
    const commands = row.out?.c;
    if (row.exclusiveOrigin !== true || typeof row.out?.late !== "boolean" || row.out?.finished !== false || !count(row.pieces) ||
        !Number.isFinite(row.deadline) || row.at >= row.deadline ||
        !Array.isArray(commands) || commands.length !== 2 || commands.some(command => !Array.isArray(command?.p) ||
          command.p.length !== 2 || !command.p.every(count) || command.p[0] >= command.p[1] || command.p[1] > row.pieces)) return [];
    const want = commands.find(command => command.t === "request")?.p;
    const origin = commands.find(command => command.t === "origin")?.p;
    // The ordinary scheduler can retain the unissued tail for a later refill.
    if (!want || !origin || want[0] !== 0 || want[1] !== row.initialProbePieces || origin[0] !== want[1]) return [];
    const outcome = trace.rows.find(event => event?.k === "request" && event.load === row.load && event.at >= row.at &&
      inWindow(event) && same(event.range, want))?.outcome;
    return [{ load: row.load, atEpochMs: trace.epochAtBaseMs + row.at, plannerLate: row.out.late,
      pieces: row.initialProbePieces, peerRange: want, originRange: origin, requestOutcome: outcome ?? null }];
  });
  const distinct = new Set(proposals.map(row => row.load)).size === proposals.length;
  return { valid: proposals.length === marked.length && distinct && (configured || marked.length === 0), proposals: inWindowProposals.length,
    proposalsOutsideWindow: proposals.length - inWindowProposals.length, allocations };
}

function inspectArm(receipt, trial, engine, treatment) {
  const rows = Array.isArray(receipt?.trials) ? receipt.trials.filter(row => row?.trial === trial && row.engine === engine) : [];
  if (rows.length !== 1) return null;
  const [row] = rows;
  const issues = [];
  const arm = readLivePlaybackArm(row, receipt.plan?.observationMs, issues, `${trial}/${engine}`);
  if (!arm || issues.length > 0) return null;
  const evidence = Object.fromEntries(ROLES.map(role => {
    const viewer = row.viewers.find(viewer => viewer.role === role);
    const first = viewer.acquisitionHorizon?.loads?.[0];
    return [role, { firstDemand: first ? [first.level, first.sequence, first.discontinuity] : null,
      trace: inspectTrace(viewer, engine === "relayswarm" && treatment === "on" && role === "audience", engine === "relayswarm",
        arm.publication.publicationEpochMs, row.cutoffEpochMs),
      accepted: row.roomHttp.viewers.find(viewer => viewer.role === role).matchedMedia?.accepted }];
  }));
  return { ...arm, evidence, rawHttp: row.roomHttp };
}

function compareCohorts(arms, sizes) {
  const [offPlain, offPeer, onPlain, onPeer] = arms;
  const matched = {
    off: compareMatchedMedia(offPlain.rawHttp, offPeer.rawHttp, ROLES, sizes),
    on: compareMatchedMedia(onPlain.rawHttp, onPeer.rawHttp, ROLES, sizes),
    peer: compareMatchedMedia(offPeer.rawHttp, onPeer.rawHttp, ROLES, sizes, { referenceOriginOnly: false }),
  };
  if (Object.values(matched).some(result => result.status !== "complete")) return { valid: false, matched };
  const roles = Object.fromEntries(ROLES.map(role => {
    const ids = arms.map(arm => new Set(arm.evidence[role].accepted.map(([id]) => id)));
    const common = (left, right) => [...ids[left]].filter(id => ids[right].has(id)).sort((a, b) => a - b);
    const [off, on, peer] = [common(0, 1), common(2, 3), common(1, 3)];
    return [role, { off, on, peer, same: same(off, on) && same(off, peer) }];
  }));
  return { valid: Object.values(roles).every(role => role.same), roles, matched };
}

function comparePair(receipts, delivery, packager, trial) {
  const arms = TREATMENTS.flatMap(treatment => ENGINES.map(engine => inspectArm(receipts[treatment]?.[packager], trial, engine, treatment)));
  const execution = TREATMENTS.map(treatment => delivery[treatment]?.packagers?.[packager]?.scored?.execution.ok === true);
  if (arms.some(arm => arm === null)) return { trial, execution, comparable: false, reason: "Missing or invalid room" };
  const [offPlain, offPeer, onPlain, onPeer] = arms;
  const publicationsMatch = arms.every(arm => sameLivePublication(offPlain.publication, arm.publication));
  const viewers = Object.fromEntries(ROLES.map(role => {
    const firstDemands = arms.map(arm => arm.evidence[role].firstDemand);
    const off = offPeer.viewers[role], on = onPeer.viewers[role];
    const playbackDelta = Object.fromEntries(["firstFrameMs", "fourKShare", "stalls", "stalledMs", "droppedFrames", "fatalErrors"]
      .map(field => [field, delta(off[field], on[field])]));
    return [role, { firstDemands, sameFirstDemand: firstDemands[0] !== null && firstDemands.every(first => same(first, firstDemands[0])),
      lag: { p50Ms: delta(off.lag?.p50Ms, on.lag?.p50Ms), p95Ms: delta(off.lag?.p95Ms, on.lag?.p95Ms) },
      playbackDelta, playback: { off, on, offPlain: offPlain.viewers[role], onPlain: onPlain.viewers[role] } }];
  }));
  const lagToleranceMs = delivery.off?.packagers?.[packager]?.scored?.lagToleranceMs;
  const comparableLag = Number.isFinite(lagToleranceMs) && Object.values(viewers).every(viewer =>
    Object.values(viewer.lag).every(quantile => quantile && Math.abs(quantile.delta) <= lagToleranceMs));
  const cohorts = compareCohorts(arms, matchedMediaCatalogue(receipts.off[packager].media));
  const trace = { off: Object.fromEntries(ROLES.map(role => [role, offPeer.evidence[role].trace])),
    on: Object.fromEntries(ROLES.map(role => [role, onPeer.evidence[role].trace])) };
  const validTrace = arms.every(arm => ROLES.every(role => arm.evidence[role].trace.valid));
  const candidateExposed = trace.on.audience.allocations.length > 0;
  const completedProbe = trace.on.audience.allocations.some(allocation => allocation.requestOutcome === "payload");
  const verifiedAudiencePeerBytes = delta(offPeer.viewers.audience.verifiedPeerBytes, onPeer.viewers.audience.verifiedPeerBytes);
  const wholeBytes = delta(offPeer.roomHttp.originBodyBytes, onPeer.roomHttp.originBodyBytes);
  const wholeSavings = delta(offPlain.roomHttp.originBodyBytes - offPeer.roomHttp.originBodyBytes,
    onPlain.roomHttp.originBodyBytes - onPeer.roomHttp.originBodyBytes);
  const matchedBytes = delta(cohorts.matched.peer.originOnlyMatchedBytes, cohorts.matched.peer.candidateMatchedBytes);
  const matchedSavings = delta(-cohorts.matched.off.matchedDeltaBytes, -cohorts.matched.on.matchedDeltaBytes);
  const comparable = execution.every(Boolean) && publicationsMatch && Object.values(viewers).every(viewer => viewer.sameFirstDemand) &&
    comparableLag && cohorts.valid && validTrace;
  const verifiedOriginImprovement = comparable && completedProbe && wholeBytes?.delta < 0 && matchedBytes?.delta < 0 &&
    wholeSavings?.delta > 0 && matchedSavings?.delta > 0 && wholeSavings.on > 0 && matchedSavings.on > 0 &&
    verifiedAudiencePeerBytes?.delta > 0 &&
    cohorts.matched.peer.viewers.some(viewer => viewer.role === "audience" && viewer.matchedDeltaBytes < 0);
  return { trial, execution, comparable, verifiedOriginImprovement, publicationsMatch, comparableLag, cohorts, validTrace, candidateExposed,
    completedProbe, viewers, trace, originHttp: { wholeBytes, matchedBytes, wholeSavings, matchedSavings }, verifiedAudiencePeerBytes };
}

export function summarizeSapflowAdaptiveProbe(fixture, receipts) {
  const delivery = Object.fromEntries(TREATMENTS.map(treatment => [treatment,
    summarizeSapflowAdaptiveDelivery(fixture, receipts?.[treatment])]));
  const labels = TREATMENTS.every(treatment => PACKAGERS.every(packager =>
    receipts?.[treatment]?.[packager]?.plan?.measuredAdaptiveProbe === treatment));
  const sameRunner = PACKAGERS.every(packager => {
    const { off, on } = delivery;
    const { plan: offPlan, environment: offEnvironment } = receipts?.off?.[packager] ?? {};
    const { plan: onPlan, environment: onEnvironment } = receipts?.on?.[packager] ?? {};
    const { measuredAdaptiveProbe: offProbe, ...offProfile } = offPlan ?? {};
    const { measuredAdaptiveProbe: onProbe, ...onProfile } = onPlan ?? {};
    return off.sameRunner && on.sameRunner && same(off.packagers[packager].identity, on.packagers[packager].identity) &&
      off.packagers[packager].playerEngine === on.packagers[packager].playerEngine && same(offEnvironment, onEnvironment) && same(offProfile, onProfile);
  });
  const windows = TREATMENTS.flatMap(treatment => PACKAGERS.flatMap(packager => delivery[treatment].packagers[packager].arms))
    .sort((a, b) => a.publicationEpochMs - b.publicationEpochMs);
  const separateWindows = windows.length === 16 && windows.every((window, index) =>
    Number.isFinite(window.publicationEpochMs) && Number.isFinite(window.cutoffEpochMs) &&
    (index === 0 || windows[index - 1].cutoffEpochMs <= window.publicationEpochMs));
  const packagers = Object.fromEntries(PACKAGERS.map(packager => [packager,
    [1, 2].map(trial => comparePair(receipts ?? {}, delivery, packager, trial))]));
  const pairs = Object.values(packagers).flat();
  const execution = { ok: labels && sameRunner && separateWindows && Object.values(delivery).every(treatment =>
    PACKAGERS.every(packager => treatment.packagers[packager].scored?.execution.ok === true)), labels, sameRunner, separateWindows };
  const comparable = execution.ok && Object.values(delivery).every(treatment => treatment.comparable) && pairs.every(pair => pair.comparable);
  const strictPlayback = Object.values(delivery).every(treatment => treatment.strictPlayback);
  const verifiedOriginImprovement = comparable && pairs.every(pair => pair.verifiedOriginImprovement);
  return { v: 1, kind: "relayswarm-sapflow-adaptive-probe", ok: comparable && strictPlayback && verifiedOriginImprovement,
    execution, comparable, strictPlayback, verifiedOriginImprovement, packagers, delivery,
    scope: "Synthetic adaptive playback with a 10 Mbit/s donor peer-link cap. HTTP counts response bodies; peer payload is reported separately. Wire and provider cost are unassessed." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  const names = ["fixture", "sapflow-off", "sapflow-on", "ffmpeg-off", "ffmpeg-on"];
  if (files.length !== names.length) throw new Error(`Expected ${names.join(", ")}`);
  const reads = await Promise.allSettled(files.map(async path => JSON.parse(await readFile(path, "utf8"))));
  const [fixture, sapflowOff, sapflowOn, ffmpegOff, ffmpegOn] = reads.map(read => read.value);
  const report = summarizeSapflowAdaptiveProbe(fixture, { off: { sapflow: sapflowOff, ffmpeg: ffmpegOff }, on: { sapflow: sapflowOn, ffmpeg: ffmpegOn } });
  const readFailures = reads.flatMap((read, index) => read.status === "rejected" ?
    [{ input: names[index], reason: read.reason.code ?? read.reason.name }] : []);
  console.log(JSON.stringify({ ...report, readFailures }, null, 2));
  if (!report.ok) process.exitCode = 1;
}
