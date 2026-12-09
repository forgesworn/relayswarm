import { readFile } from 'node:fs/promises';
import { playbackNativeTraceMarker } from './support/playback-native-media-trace.mjs';

const cases = [['sapflow', 'idle'], ['sapflow', 'fetch'], ['ffmpeg', 'fetch'], ['ffmpeg', 'idle']];
const order = [...cases, ...cases.toReversed()];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const bodyDigests = {
  sapflow: '188e992a45e54cc085b28b391014d2af9467dcd8e24ace02a1db1d0e0ff5903d',
  ffmpeg: 'cdf34b77a452ba3acfc0a3ab7a30dcdedebf78466b194d908ed26cbb1383c97c',
};

function tracePlayback(traces, donor, standby, cutoff) {
  const [trace] = traces ?? [];
  if (traces?.length !== 1 || trace.dataLossOccurred !== false || trace.omittedEvents !== 0 ||
      trace.browserPid !== donor.browserPid || trace.browserPid !== standby.browserPid) return null;
  const events = trace.events;
  const marker = role => events.filter(([name]) => name === playbackNativeTraceMarker(role));
  const donorMarks = marker('donor'), standbyMarks = marker('standby');
  const [donorMark] = donorMarks, [standbyMark] = standbyMarks;
  if (donorMarks.length !== 1 || standbyMarks.length !== 1 || marker('audience').length !== 0 ||
      donorMark[1] === standbyMark[1] || !inRange((standbyMark[3] - donorMark[3]) / 1000 - (standby.tick - donor.start), -5, 5)) return null;
  const within = (time, start) => inRange((time - start) / 1000, 0, cutoff - donor.start);
  const mediaEvent = name => ['VideoRendererImpl::Render', 'VideoFrameCompositor::SetCurrentFrame', 'VideoFramesDropped'].includes(name);
  const active = events.filter(([name, pid, , time]) => pid === donorMark[1] && within(time, donorMark[3]) && mediaEvent(name));
  const standbyMedia = events.some(([name, pid]) => pid === standbyMark[1] && mediaEvent(name));
  const renderCalls = active.filter(([name]) => name === 'VideoRendererImpl::Render').length;
  const firstCompositor = active.find(([name]) => name === 'VideoFrameCompositor::SetCurrentFrame');
  const drops = active.filter(([name]) => name === 'VideoFramesDropped').map(([, , , time, data]) =>
    ({ ms: (time - donorMark[3]) / 1000, count: data?.count }));
  if (standbyMedia || renderCalls < 500 || !firstCompositor ||
      !drops.every(({ count }) => Number.isSafeInteger(count) && count > 0)) return null;
  return { renderCalls, firstCompositorMs: (firstCompositor[3] - donorMark[3]) / 1000,
    total: drops.reduce((sum, row) => sum + row.count, 0), drops };
}

function inspect(receipt, [packager, setting]) {
  const { rooms, standby = {}, uhdMeasuredProbe: profile = {}, binaries, relaySwarm, fixtureSha256, chromeSha256, packetProbeSha256 } = receipt;
  const donor = rooms?.[0]?.viewers?.[0] ?? {};
  const first = donor.firstRenderedFragment, position = first?.mediaTime - first?.start;
  const sourcePacket = first?.sourcePacket;
  const source = { revision: relaySwarm?.gitCommit, fixtureSha256, chrome: receipt.chrome, chromeSha256,
    packetProbeSha256, platform: receipt.platform, wasmSha256: profile.wasmSha256, sourcePacket };
  const pins = packager === 'sapflow' ? [binaries?.sapflowSha256, binaries?.rtmpPublisherSha256] : [binaries?.ffmpegSha256];
  const identity = receipt.version === 2 && receipt.network === 'loopback' && receipt.scenario === 'uhd-start-boundary' &&
    relaySwarm?.dirty === false && /^[a-f0-9]{40}$/u.test(source.revision) &&
    [fixtureSha256, chromeSha256, packetProbeSha256, profile.wasmSha256, sourcePacket?.sha256, ...pins].every(digest) &&
    profile.packager === packager && profile.audienceStandby === setting && profile.browserProcesses === 'shared' &&
    profile.startBoundary === 'on' && profile.setting === 'off';
  const object = standby.expectedObject ?? [];
  const id = receipt.media?.objects?.findIndex(row => same(row, object));
  const opening = id >= 0 && object[1] === 9 && object[3] === bodyDigests[packager] && object[5] === 0;
  const network = standby.originMediaPacing;
  const body = network?.largestCompleted;
  const networkComplete = standby.originIncompleteRequests === 0 && standby.originFailedRequests === 0 &&
    standby.originUnlocatedBodyBytes === 0 && standby.originOverlappingBodyBytes === 0 &&
    network?.missingRuleRequests === 0 && network.otherRuleRequests === 0;
  const fetch = setting === 'fetch';
  const requestMs = standby.firstOriginRequestMs;
  const networkExposure = networkComplete && (fetch ? standby.fullGet === true && standby.status === 200 && standby.path === object[4] &&
    standby.bytes === object[2] && standby.sha256 === object[3] && standby.originRequests === 1 &&
    standby.originBodyBytes === object[2] && same(standby.matchedMedia?.http, [[id, object[2], 1]]) &&
    network.pacedBodyRequests === 1 && Boolean(network.witness) && body?.bodyBytes === object[2] &&
    inRange(requestMs, 100, 240) && inRange(body.firstDataMs, 0, 300) && inRange(body.completeMs, 1500, 2300) :
    standby.originRequests === 0 && standby.originBodyBytes === 0 && standby.bytes === 0 && standby.sha256 === null &&
    same(standby.matchedMedia?.http, []) && network.pacedBodyRequests === 0);
  const visible = donor.viewportObserved === true && donor.leftViewport === false && donor.hiddenDuringObservation === false && donor.visible === true;
  const configuration = donor.measuredProbe?.configuration;
  const native = tracePlayback(receipt.nativeBrowserTraces, donor, standby, profile.cutoffEpochMs);
  const exposure = rooms?.length === 1 && rooms[0]?.viewers?.length === 1 && donor.role === 'donor' && opening && networkExposure &&
    standby.hidden === false && standby.untouched === true && standby.mediaPlayers === 0 && !standby.failed &&
    same(standby.transmuxWorkers, []) && same(standby.errors, []) && inRange(standby.tick - donor.start, 100, 240) &&
    profile.armedSequence === 14 && receipt.liveSequenceStart === 14 && receipt.liveSequenceEnd - receipt.liveSequenceStart >= 14 &&
    profile.cutoffEpochMs - profile.startEpochMs === 30_000 && inRange(donor.start - profile.startEpochMs, 0, 250) &&
    donor.startTrusted === true && donor.startPlay?.insideStartSubmit === true && donor.startPlay?.activated === true &&
    first?.sequence === 11 && sourcePacket?.index === 240 && digest(first?.sha256) &&
    first.sha256 === donor.firstAcceptedFragment?.sha256 && first.firstVideoPacketSha256 === sourcePacket.sha256 &&
    inRange(position, 0, 1 / 30) && visible && donor.effectiveMode === 'peer-first' && donor.peers === 0 &&
    donor.serving === true && donor.uploadedBytes === 0 && donor.peerBytes === 0 && configuration?.wasmLinks === 0 &&
    configuration.liveSyncDuration === 8 && configuration.maxBufferLength === 20 && configuration.maxMaxBufferLength === 30 &&
    configuration.workerEnabled === true && donor.transmuxWorkers?.length > 0 &&
    inRange(donor.qualitySampleEpochMs - profile.cutoffEpochMs, 0, 1000) && !!native && !receipt.cleanupErrors?.length;
  const strictPlayback = receipt.ok === true && visible && native?.total === 0 && donor.droppedVideoFrames === 0 &&
    donor.stallEvents === 0 && donor.fatalErrors === 0 && donor.nativeError === null;
  return { packager, setting, identity, exposure, strictPlayback, source, pins, openingSha256: first?.sha256, position,
    bodySha256: object[3], bodyBytes: object[2], ...(fetch && { requestMs, dataMs: requestMs + body?.firstDataMs,
      completeMs: requestMs + body?.completeMs }), native, domDrops: donor.droppedVideoFrames, stalls: donor.stallEvents,
    startupMs: donor.firstFrameMs, startEpochMs: profile.startEpochMs, cutoffEpochMs: profile.cutoffEpochMs, failure: receipt.failure,
    checks: { opening, networkExposure, visible, noSecondPlayer: standby.untouched === true && standby.mediaPlayers === 0 } };
}

const files = process.argv.slice(2);
if (files.length !== order.length) throw new Error('Expected eight idle and fetch-only receipts in workflow order');
const arms = await Promise.all(files.map(async (file, index) => inspect(JSON.parse(await readFile(file, 'utf8')), order[index])));
const pairs = [arms.slice(0, 2), arms.slice(2, 4), arms.slice(4, 6), arms.slice(6, 8)].map(pair => {
  const idle = pair.find(row => row.setting === 'idle'), fetch = pair.find(row => row.setting === 'fetch');
  const comparable = pair.every(row => row.identity && row.exposure) && same(idle.pins, fetch.pins) &&
    same(idle.source, fetch.source) && idle.openingSha256 === fetch.openingSha256 && Math.abs(idle.position - fetch.position) <= 1 / 30;
  const timedDrops = comparable && pair.every(arm => arm.native.total === arm.domDrops &&
    arm.native.firstCompositorMs < fetch.completeMs);
  const counts = arm => timedDrops ? arm.native.drops.reduce((result, { ms, count }) => {
    result[ms < fetch.dataMs ? 'before' : ms <= fetch.completeMs ? 'during' : 'after'] += count;
    return result;
  }, { before: 0, during: 0, after: 0 }) : null;
  return { packager: idle.packager, order: pair.map(arm => arm.setting), comparable, timedDrops, idle: counts(idle), fetch: counts(fetch) };
});
const sameSource = arms.every(arm => same(arm.source, arms[0].source));
const stablePackagers = Object.keys(bodyDigests).every(packager => {
  const runs = arms.filter(arm => arm.packager === packager);
  return runs.every(arm => same(arm.pins, runs[0].pins) && arm.openingSha256 === runs[0].openingSha256);
});
const sequenced = arms.every((arm, index) => index === 0 || arm.startEpochMs >= arms[index - 1].cutoffEpochMs);
const comparable = sameSource && stablePackagers && sequenced && pairs.every(pair => pair.comparable);
const strictPlayback = arms.every(arm => arm.strictPlayback);
console.log(JSON.stringify({ comparable, strictPlayback, pairs, arms }, null, 2));
if (!comparable || !strictPlayback) process.exitCode = 1;
