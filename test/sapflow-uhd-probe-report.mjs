import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { loadCore } from '../src/browser/core-wasm.mjs';
import { replay, transfers } from '../scripts/trace-report.mjs';
import { compareMatchedMedia } from './playback-qualification-media.mjs';
import { catalogue, castRows } from './sapflow-audience-delay-report.mjs';

const order = [['sapflow', 'off'], ['sapflow', 'on'], ['ffmpeg', 'on'], ['ffmpeg', 'off']];
const roles = ['donor', 'audience'];
const sha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const same = values => values.length > 0 && values.every(value => JSON.stringify(value) === JSON.stringify(values[0]));
const finite = Number.isFinite;
const observationMs = 30_000;
const target = { donor: 8, audience: 11 };
const forward = { donor: [20, 30], audience: [6, 6] };
const pacing = { path: '/media/*.mp4', latencyMs: 10, downloadBytesPerSecond: 3_700_000 };
const startBoundaryComparison = process.argv[2] === '--start-boundary';

function inspectTrace(core, trace, acceptedLoads) {
  if (trace?.capacity !== 32768 || trace.dropped !== 0 || !Array.isArray(trace.rows) || trace.rows.length > trace.capacity)
    return { complete: false };
  const calls = transfers(trace.rows);
  const mismatches = calls.map(call => replay(core, call)).filter(Boolean);
  const exclusive = calls.map(([first]) => first).filter(start => start.exclusiveOrigin === true);
  const controlStarts = exclusive.filter(start => start.probePeers?.length === 1 && start.out?.c?.some(command =>
    command.t === 'request' && command.p[1] - command.p[0] === 1));
  const offered = exclusive.filter(start => Number.isSafeInteger(start.initialProbePieces) && start.initialProbePieces >= 2);
  const requests = trace.rows.filter(row => row.k === 'request');
  const delivered = new Set(trace.rows.filter(row => row.k === 'xferFinish' && row.delivered === true).map(row => row.load));
  const activated = offered.flatMap(start => {
    const initial = start.out?.c?.find(command => command.t === 'request');
    const holder = start.holders?.find(([id]) => id === initial?.peer)?.[1];
    if (!initial || holder === undefined || initial.p[1] - initial.p[0] !== start.initialProbePieces) return [];
    const reply = requests.find(row => row.load === start.load && row.holder === holder &&
      row.range?.[0] === initial.p[0] && row.range?.[1] === initial.p[1]);
    if (!reply) return [];
    const origin = trace.rows.find(row => row.k === 'mixedScope' && row.load === start.load && row.reason === 'origin-invoked');
    return [{ load: start.load, pieces: start.initialProbePieces, reply: reply.outcome, bytes: reply.receivedBytes,
      delivered: delivered.has(start.load), accepted: acceptedLoads.has(start.load), originSetupMs: origin?.ms ?? null }];
  });
  const successful = activated.filter(row => row.reply === 'payload' && row.delivered && row.accepted &&
    finite(row.originSetupMs) && row.originSetupMs >= 0 && row.originSetupMs <= 25);
  return { complete: mismatches.length === 0, mismatches, starts: calls.length, exclusive: exclusive.length,
    control: controlStarts.length, offered: offered.length, activated, successful: successful.length };
}

function inspectBoundaryStart(viewer, settings, accepted, media) {
  const { start, startTrusted, startSubmit, startPlay, startBoundaryWitness, firstOriginObject } = viewer;
  const expected = settings.startBoundary === 'on' && viewer.role === 'audience';
  const { urlOption, firstLoading, firstBuffered } = startBoundaryWitness ?? {};
  const trusted = startTrusted === true && startSubmit?.trusted === true && startPlay?.insideStartSubmit === true &&
    startPlay.activated === true && finite(start) && finite(startSubmit.atEpochMs) && finite(startPlay.atEpochMs) &&
    start <= startSubmit.atEpochMs && startSubmit.atEpochMs <= startPlay.atEpochMs;
  const observed = urlOption === (expected ? '1' : null) && firstLoading?.active === expected && firstBuffered?.active === false &&
    typeof accepted?.path === 'string' && [firstLoading, firstBuffered].every(row => finite(row.atEpochMs) &&
      row.level === accepted.level && row.sequence === accepted.sequence && row.cc === accepted.discontinuity && row.path === accepted.path) &&
    startPlay?.atEpochMs <= firstLoading.atEpochMs && firstLoading.atEpochMs <= firstBuffered.atEpochMs &&
    firstBuffered.atEpochMs <= settings.cutoffEpochMs;
  const { objectId, path, bodyBytes, startedEpochMs, completeMs } = firstOriginObject ?? {};
  const object = Number.isSafeInteger(objectId) && objectId >= 0 ? media?.objects?.[objectId] : undefined;
  const http = viewer.matchedMedia?.http;
  const rows = Array.isArray(http) ? http.filter(row => Array.isArray(row) && row[0] === objectId) : [];
  const exactBody = Boolean(object && accepted?.sha256 === object[3] && accepted?.path === object[4] && path === object[4] &&
    accepted?.level === object[0] && accepted?.sequence === object[1] && accepted?.discontinuity === object[5] &&
    bodyBytes === object[2] && bodyBytes === accepted?.bytes && rows.length === 1 && rows[0][1] === bodyBytes && rows[0][2] === 1 &&
    finite(startedEpochMs) && startedEpochMs >= start && finite(completeMs) && completeMs > 0 &&
    startedEpochMs + completeMs <= settings.cutoffEpochMs);
  return { trusted, observed, firstOriginObjectMs: exactBody ? completeMs : null };
}

function inspectViewer(core, viewer, settings, media) {
  const { role, firstAcceptedFragment: accepted, firstRenderedFragment: rendered, liveLagSamples: samples,
    measuredProbe, originBodyBytes, droppedVideoFrames, stallEvents, fatalErrors } = viewer;
  const options = measuredProbe?.configuration;
  const [maxBufferLength, maxMaxBufferLength] = forward[role] ?? [];
  const configuration = options?.enabled === (settings.setting === 'on') && options.liveSyncDuration === target[role] &&
    options.maxBufferLength === maxBufferLength && options.maxMaxBufferLength === maxMaxBufferLength &&
    options.warmAhead === false && options.steadyPeerWindow === false && options.bufferedMixedRanges === true && options.coreState === 'ready' &&
    (!startBoundaryComparison || options.startOnSegmentBoundary === false);
  const packet = rendered?.sourcePacket;
  const firstMedia = sha256(accepted?.sha256) && accepted.sha256 === rendered?.sha256 &&
    sha256(packet?.sha256) && rendered.firstVideoPacketSha256 === packet.sha256 &&
    accepted.firstVideoPacketSha256 === packet.sha256 && Number.isSafeInteger(packet.index) && finite(packet.dtsSeconds) &&
    accepted.sequence === rendered.sequence && accepted.discontinuity === rendered.cc &&
    finite(rendered.bufferedAtEpochMs) && rendered.bufferedAtEpochMs <= rendered.atEpochMs && rendered.mediaTime === viewer.firstMediaTime;
  const lag = Array.isArray(samples) && samples.length >= 24 && samples.every((row, index) => {
    if (!Array.isArray(row) || row.length !== 3) return false;
    const [at, lag, sync] = row;
    const expectedSync = target[role] + (startBoundaryComparison && settings.startBoundary === 'off' && role === 'audience' ? stallEvents : 0);
    return finite(at) && at >= viewer.start + 5000 && at <= settings.cutoffEpochMs && (!index || at > samples[index - 1][0]) &&
      finite(lag) && lag > 0 && sync === expectedSync;
  }) ? samples.map(([, lag]) => lag).sort((a, b) => a - b) : [];
  const visible = viewer.visible === true && viewer.hiddenDuringObservation === false &&
    [viewer.firstFrameVisibility, viewer.terminalVisibility].every(sample => sample?.state === 'visible' && sample.intersection > 0);
  const qualityOffset = viewer.qualitySampleEpochMs - settings.cutoffEpochMs;
  const strictPlayback = visible && same([viewer.resolutions, ['3840x2160']]) && viewer.isLive === true && viewer.paused === false &&
    viewer.decodedAudioBytes > 0 && viewer.presented >= 500 && viewer.lastMediaTime - viewer.firstMediaTime >= 26 &&
    finite(viewer.firstFrameMs) && viewer.firstFrameMs >= 0 && viewer.firstFrameMs < 3000 &&
    finite(viewer.lastFrameAgeMs) && viewer.lastFrameAgeMs < 1000 && viewer.nativeError === null &&
    qualityOffset >= 0 && qualityOffset <= 1000 &&
    droppedVideoFrames === 0 && stallEvents === 0 && viewer.stallMs === 0 && fatalErrors === 0;
  const topology = viewer.mode === 'peer-first' && viewer.effectiveMode === 'peer-first' &&
    (role === 'donor' ? viewer.serving === true && viewer.uploadLimit === 1_250_000 && (startBoundaryComparison || viewer.uploadedBytes > 0) :
      role === 'audience' && viewer.serving === false && viewer.uploadedBytes === 0 && (startBoundaryComparison || viewer.peerBytes > 0)) &&
    (!startBoundaryComparison || viewer.peers === 1 && options?.wasmLinks > 0 && options.workerEnabled === true &&
      viewer.transmuxWorkers?.length > 0 && options.levels === 1 && options.autoLevel === true);
  const http = viewer.originUnlocatedBodyBytes === 0 && viewer.originOverlappingBodyBytes === 0 &&
    viewer.originFailedRequests === 0 && Number.isSafeInteger(originBodyBytes);
  const observedPacing = viewer.originMediaPacing;
  const paced = role === 'donor' ? observedPacing === undefined : Boolean(observedPacing?.witness &&
    observedPacing.pacedBodyRequests > 0 && observedPacing.missingRuleRequests === 0 && observedPacing.otherRuleRequests === 0);
  const acceptedIds = new Set(viewer.matchedMedia?.accepted?.map(([id]) => id));
  const acceptedLoads = new Set(measuredProbe?.activation?.starts?.filter(row => row.acceptedByCutoff &&
    acceptedIds.has(row.objectId)).map(row => row.load));
  const startup = startBoundaryComparison ? {
    firstFrameMs: viewer.firstFrameMs,
    firstFrameBufferAheadSeconds: viewer.firstFrameBufferAheadSeconds,
    firstObject: accepted?.sha256,
    maxFrameGapMs: viewer.maxFrameGapMs,
    stallMs: viewer.stallMs,
    openingStall: stallEvents === 1 && viewer.irregularFrames?.some(frame =>
      frame.atEpochMs - viewer.start <= 5000 && frame.atEpochMs >= viewer.start && frame.wallGapMs >= 500 &&
      frame.mediaGapMs >= 0 && frame.mediaGapMs <= 150 &&
      frame.mediaTime - frame.mediaGapMs / 1000 <= rendered?.end + 1 / 30 && frame.mediaTime >= rendered?.end - 1 / 30),
    ...inspectBoundaryStart(viewer, settings, accepted, media),
  } : null;
  return { role, configuration, firstMedia, packet, firstPosition: rendered ? rendered.mediaTime - rendered.start : null,
    strictPlayback, topology, http, paced, start: viewer.start, lagSamples: lag.length, medianLag: lag[Math.ceil(lag.length / 2) - 1] ?? null,
    originBodyBytes, peerBytes: viewer.peerBytes, droppedVideoFrames, stallEvents, fatalErrors, ...(startup && { startup }),
    trace: inspectTrace(core, measuredProbe?.trace, acceptedLoads) };
}

function inspectArm(core, receipt, wasmDigest, [packager, setting]) {
  const settings = receipt.uhdMeasuredProbe ?? {};
  const { relaySwarm, fixtureSha256, platform, chrome, binaries, packetProbeSha256 } = receipt;
  const pins = packager === 'sapflow' ? [binaries?.sapflowSha256, binaries?.rtmpPublisherSha256] : [binaries?.ffmpegSha256];
  const shared = { source: relaySwarm?.gitCommit, fixtureSha256, wasmDigest, packetProbeSha256, chrome, platform };
  const kind = packager === 'sapflow' ? 'relayswarm-sapflow-playback' : 'relayswarm-ffmpeg-reference-playback';
  const identity = receipt.version === 2 && receipt.kind === kind && receipt.network === 'loopback' &&
    receipt.scenario === (startBoundaryComparison ? 'uhd-start-boundary' : 'uhd-measured-probe') &&
    receipt.observationMs === observationMs && relaySwarm?.dirty === false &&
    /^[0-9a-f]{40}$/u.test(shared.source) && [fixtureSha256, packetProbeSha256, ...pins].every(sha256) &&
    settings.wasmSha256 === wasmDigest && settings.packager === packager &&
    (startBoundaryComparison ? settings.startBoundary === setting && settings.setting === 'off' : settings.setting === setting) &&
    Boolean(chrome && platform?.os && platform?.arch && platform?.node);
  const room = receipt.rooms?.length === 1 && receipt.rooms[0].mode === 'peer-first' ? receipt.rooms[0] : null;
  const viewers = room?.viewers.map(viewer => inspectViewer(core, viewer, settings, receipt.media)) ?? [];
  const exposure = viewers.length === 2 && roles.every(role => viewers.some(viewer => viewer.role === role)) &&
    same([settings.targetSeconds, target]) && same([settings.forwardBufferSeconds, forward]) && same([settings.audienceOriginPacing, pacing]) &&
    finite(settings.startEpochMs) && settings.cutoffEpochMs - settings.startEpochMs === observationMs &&
    (!startBoundaryComparison || (!receipt.cleanupErrors?.length && Math.abs(viewers[0].start - viewers[1].start) <= 250)) &&
    receipt.liveSequenceEnd - receipt.liveSequenceStart >= 13 && viewers.every(viewer => viewer.configuration && viewer.topology &&
      viewer.paced && viewer.lagSamples >= 24 && Math.abs(viewer.start - settings.startEpochMs) <= 250 &&
      (!startBoundaryComparison || (viewer.startup.trusted && viewer.startup.observed &&
        (viewer.role === 'donor' || finite(viewer.startup.firstOriginObjectMs)))));
  const strictPlayback = receipt.ok === true && !receipt.cleanupErrors?.length && viewers.length === 2 &&
    viewers.every(viewer => viewer.strictPlayback);
  return { packager, setting, identity, shared, pins, exposure, strictPlayback, settings, viewers, failure: receipt.failure };
}

function remapRoom(room, ids) {
  return { viewers: room.viewers.map(viewer => ({ ...viewer, matchedMedia: { ...viewer.matchedMedia,
    http: castRows(viewer.matchedMedia?.http, ids, 3), accepted: castRows(viewer.matchedMedia?.accepted, ids, 2) } })) };
}

function comparePair(off, on, control, candidate) {
  const sharedCatalogue = new Map();
  const controlIds = catalogue(control.media, sharedCatalogue), candidateIds = catalogue(candidate.media, sharedCatalogue);
  const view = (arm, role) => arm.viewers.find(viewer => viewer.role === role);
  const playbackComparable = off.exposure && on.exposure && roles.every(role => {
    const first = view(off, role), second = view(on, role);
    return first.firstMedia && second.firstMedia && first.packet.index === second.packet.index && first.packet.sha256 === second.packet.sha256 &&
      Math.abs(first.firstPosition - second.firstPosition) <= 1 / 30 && Math.abs(first.medianLag - second.medianLag) <= 0.5;
  });
  const originAttributable = controlIds && candidateIds && off.viewers.length === 2 && on.viewers.length === 2 &&
    [...off.viewers, ...on.viewers].every(viewer => viewer.http);
  const matched = originAttributable ? compareMatchedMedia(remapRoom(control.rooms[0], controlIds), remapRoom(candidate.rooms[0], candidateIds),
    roles, [...sharedCatalogue.values()].map(entry => entry.bytes), { referenceOriginOnly: false }) : { status: 'incomplete' };
  const totalReduction = matched.status === 'complete' ? -(matched.matchedDeltaBytes + matched.residualDeltaBytes) : null;
  const audienceReduction = matched.status === 'complete' ? -matched.viewers.find(viewer => viewer.role === 'audience').matchedDeltaBytes : null;
  const controlAudience = view(off, 'audience'), candidateAudience = view(on, 'audience');
  const activated = controlAudience?.trace.complete === true && candidateAudience?.trace.complete === true &&
    controlAudience.trace.control > 0 && controlAudience.trace.offered === 0 && candidateAudience.trace.successful > 0;
  const exactAcceptedSet = matched.status === 'complete' && matched.viewers.every(({ role, commonObjects }) =>
    [control, candidate].every(arm => arm.rooms[0].viewers.find(viewer => viewer.role === role).matchedMedia.accepted.length === commonObjects));
  return { packager: off.packager, playbackComparable, exactAcceptedSet, activated, matched, audienceReduction, totalReduction,
    passes: playbackComparable && exactAcceptedSet && activated && totalReduction > 0 && audienceReduction > 0 &&
      candidateAudience.peerBytes > controlAudience.peerBytes };
}

function compareStartupBoundary(off, on) {
  const matchedStart = off.exposure && on.exposure && roles.every(role => {
    const control = off.viewers.find(viewer => viewer.role === role);
    const candidate = on.viewers.find(viewer => viewer.role === role);
    return control.firstMedia && candidate.firstMedia && control.startup.firstObject === candidate.startup.firstObject &&
      same([control.packet, candidate.packet]) && (role === 'audience' ||
        Math.abs(control.firstPosition - candidate.firstPosition) <= 1 / 30 && Math.abs(control.medianLag - candidate.medianLag) <= 0.5);
  });
  const control = off.viewers.find(viewer => viewer.role === 'audience');
  const candidate = on.viewers.find(viewer => viewer.role === 'audience');
  const before = control?.startup, after = candidate?.startup;
  const bufferGain = finite(before?.firstFrameBufferAheadSeconds) && finite(after?.firstFrameBufferAheadSeconds)
    ? after.firstFrameBufferAheadSeconds - before.firstFrameBufferAheadSeconds : null;
  const firstFrameDeltaMs = finite(before?.firstFrameMs) && finite(after?.firstFrameMs) ? after.firstFrameMs - before.firstFrameMs : null;
  const medianLagDeltaSeconds = finite(control?.medianLag) && finite(candidate?.medianLag) ? candidate.medianLag - control.medianLag : null;
  const samePacing = finite(before?.firstOriginObjectMs) && finite(after?.firstOriginObjectMs) &&
    Math.abs(before.firstOriginObjectMs - after.firstOriginObjectMs) <= 150;
  const resolvedOpeningStall = matchedStart && samePacing && before?.openingStall === true && candidate.stallEvents === 0 &&
    after.stallMs === 0 && finite(after.maxFrameGapMs) && after.maxFrameGapMs < 500 &&
    candidate.firstPosition >= 0 && candidate.firstPosition <= 0.1 && control.firstPosition - candidate.firstPosition >= 0.7 &&
    bufferGain >= 0.7 && finite(firstFrameDeltaMs) && firstFrameDeltaMs <= 100;
  return { packager: off.packager, matchedStart, samePacing, bufferGain, firstFrameDeltaMs, medianLagDeltaSeconds,
    resolvedOpeningStall, candidateStrictPlayback: on.strictPlayback,
    passes: resolvedOpeningStall && on.strictPlayback && finite(medianLagDeltaSeconds) && medianLagDeltaSeconds <= 0.5 };
}

const wasmBytes = await readFile(new URL('../src/browser/relayswarm-core.wasm', import.meta.url));
const wasmDigest = createHash('sha256').update(wasmBytes).digest('hex');
const core = await loadCore(wasmBytes);
const files = process.argv.slice(startBoundaryComparison ? 3 : 2);
const receipts = await Promise.all(order.map(async (_, index) => {
  try { return JSON.parse(await readFile(files[index], 'utf8')); }
  catch (error) { return { failure: error.message }; }
}));
const arms = receipts.map((receipt, index) => inspectArm(core, receipt, wasmDigest, order[index]));
const identity = files.length === order.length && arms.every(arm => arm.identity) && same(arms.map(arm => arm.shared)) &&
  same(arms.slice(0, 2).map(arm => arm.pins)) && same(arms.slice(2).map(arm => arm.pins)) &&
  arms.every((arm, index) => !index || arm.settings.startEpochMs >= arms[index - 1].settings.cutoffEpochMs);
const strictPlayback = arms.every(arm => startBoundaryComparison && arm.setting === 'off' || arm.strictPlayback);
const sameSource = roles.every(role => arms.every(arm => arm.viewers.find(viewer => viewer.role === role)?.firstMedia) &&
  same(arms.map(arm => arm.viewers.find(viewer => viewer.role === role).packet)));
const comparedPairs = startBoundaryComparison ? [compareStartupBoundary(arms[0], arms[1]), compareStartupBoundary(arms[3], arms[2])] :
  [comparePair(arms[0], arms[1], receipts[0], receipts[1]), comparePair(arms[3], arms[2], receipts[3], receipts[2])];
console.log(JSON.stringify({ identity, strictPlayback, sameSource, comparedPairs, arms }, null, 2));
if (!(identity && strictPlayback && sameSource && comparedPairs.every(pair => pair.passes))) process.exitCode = 1;
