import { readFileSync } from "node:fs";
import { compareMatchedMedia } from "./playback-qualification-media.mjs";

const order = ["sapflow", "ffmpeg-reference", "ffmpeg-reference", "sapflow"];
const roles = ["donor", "receiver"];
const modes = ["peer-first", "off"];
const observationMs = 300_000;
const fixture = "fb1a427a95400ddb0ec0efa0d68de0325c4cec253fdcc368c72388da2f650842";
const firstPacket = "e5c0da9dfbcdd5f95d3107c65d8f7b41f49edf3434e1568f8391be4e07289899";
const sha256 = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const same = values => new Set(values.map(value => JSON.stringify(value))).size === 1;
const finite = Number.isFinite;

function inspectViewer(viewer, mode, window) {
  const { firstAcceptedFragment: accepted, firstRenderedFragment: rendered, liveLagSamples: samples } = viewer;
  const visible = viewer.visible === true && viewer.hiddenDuringObservation === false &&
    [viewer.firstFrameVisibility, viewer.terminalVisibility].every(sample => sample?.state === "visible" && sample.intersection > 0);
  const firstMedia = accepted?.sequence === 17 && rendered?.sequence === 17 && accepted.discontinuity === 0 && rendered.cc === 0 &&
    sha256(accepted.sha256) && accepted.sha256 === rendered.sha256 && rendered.firstVideoPacketSha256 === firstPacket &&
    finite(rendered.bufferedAtEpochMs) && finite(rendered.atEpochMs) && rendered.bufferedAtEpochMs <= rendered.atEpochMs &&
    rendered.mediaTime === viewer.firstMediaTime;
  const lag = Array.isArray(samples) && samples.length && samples.every((row, index) =>
    Array.isArray(row) && row.length === 3 && finite(row[0]) && finite(row[1]) && row[1] > 0 && row[2] === 8 &&
    row[0] >= viewer.start + 5000 && row[0] <= window?.cutoffEpochMs && (!index || row[0] > samples[index - 1][0]))
    ? samples.map(([, seconds]) => seconds).sort((first, second) => first - second) : [];
  const p50LagSeconds = lag.length ? lag[Math.ceil(lag.length / 2) - 1] : null;
  const topology = viewer.mode === mode && viewer.effectiveMode === mode &&
    (mode === "off" ? viewer.peers === 0 && viewer.peerBytes === 0 && viewer.uploadedBytes === 0 :
      viewer.role === "donor" ? viewer.serving === true && viewer.uploadedBytes > 0 : viewer.peerBytes > 0);
  return { role: viewer.role, mode, topology, visible, firstMedia, rendered, start: viewer.start, p50LagSeconds,
    lagSamples: lag.length, firstFrameMs: viewer.firstFrameMs, drops: viewer.droppedVideoFrames, stalls: viewer.stallEvents,
    fatalErrors: viewer.fatalErrors, originBodyBytes: viewer.originBodyBytes, peerBytes: viewer.peerBytes };
}

function inspectArm(file, expected) {
  const { version, kind, scenario, network, observationMs: measuredMs, sustained, liveSequenceStart, liveSequenceEnd,
    relaySwarm, fixtureSha256, platform, chrome, binaries, packetProbeSha256, rooms, media, failure, ok, cleanupErrors } =
    JSON.parse(readFileSync(file, "utf8"));
  const packager = kind?.replace(/^relayswarm-|-playback$/gu, "");
  const shared = { source: relaySwarm?.gitCommit, fixtureSha256, chrome, platform, packetProbeSha256 };
  const pins = packager === "sapflow" ? [binaries?.sapflowSha256, binaries?.rtmpPublisherSha256] : [binaries?.ffmpegSha256];
  const identity = version === 2 && packager === expected && network === "loopback" && scenario === "steady" &&
    relaySwarm?.dirty === false && /^[0-9a-f]{40}$/u.test(shared.source) && fixtureSha256 === fixture &&
    Boolean(chrome && platform?.os && platform?.arch && platform?.node) && sha256(packetProbeSha256) && pins.every(sha256);
  const viewers = (rooms ?? []).flatMap(room => room.viewers.map(viewer => inspectViewer(viewer, room.mode, sustained)));
  const layout = rooms?.length === 2 && modes.every(mode => rooms.some(room => room.mode === mode &&
    room.viewers.length === 2 && roles.every(role => room.viewers.some(viewer => viewer.role === role))));
  const starts = viewers.map(viewer => viewer.start);
  const exposure = layout && measuredMs === observationMs && sustained?.receiverTargetSeconds === 8 &&
    finite(sustained.startEpochMs) && sustained.cutoffEpochMs - sustained.startEpochMs === observationMs &&
    liveSequenceStart === 24 && liveSequenceEnd - liveSequenceStart >= 298 && starts.every(finite) &&
    starts.every(start => Math.abs(start - sustained.startEpochMs) <= 250) && Math.max(...starts) - Math.min(...starts) <= 250 &&
    viewers.every(viewer => viewer.visible && viewer.topology);
  const matched = compareMatchedMedia(rooms?.find(room => room.mode === "off"), rooms?.find(room => room.mode === "peer-first"),
    roles, media?.objects?.map(object => object[2]));
  const originSavings = matched.status === "complete" && {
    matchedBytes: -matched.matchedDeltaBytes,
    wholeWindowBytes: -(matched.matchedDeltaBytes + matched.residualDeltaBytes),
    matchedPercent: -matched.matchedDeltaBytes * 100 / matched.originOnlyMatchedBytes,
  };
  return { file, packager, shared, binaries, pins, identity, exposure, sustained, liveSequenceStart, liveSequenceEnd,
    strictPlayback: ok === true && !cleanupErrors?.length && viewers.length === 4 &&
      viewers.every(viewer => viewer.drops === 0 && viewer.stalls === 0 && viewer.fatalErrors === 0),
    failure, viewers, matched, originSavings };
}

const arms = process.argv.slice(2).map((file, index) => {
  try { return inspectArm(file, order[index]); }
  catch (error) { return { file, error: error.message, viewers: [] }; }
});
const identity = arms.length === order.length && arms.every(arm => arm.identity) && same(arms.map(arm => arm.shared)) &&
  [...new Set(order)].every(packager => same(arms.filter(arm => arm.packager === packager).map(arm => arm.pins)));
const ordered = arms.every((arm, index) => arm.exposure && (!index || arm.sustained.startEpochMs >= arms[index - 1].sustained.cutoffEpochMs));
const viewers = arms.flatMap(arm => arm.viewers);
const positions = viewers.map(({ rendered }) => rendered ? rendered.mediaTime - rendered.start : NaN);
const sameFirstMedia = viewers.length === 16 && viewers.every(viewer => viewer.firstMedia) && positions.every(finite) &&
  Math.max(...positions) - Math.min(...positions) <= 1 / 24;
const comparable = identity && ordered && sameFirstMedia;
const strictPlayback = arms.length === order.length && arms.every(arm => arm.strictPlayback);
const originAttribution = arms.length === order.length && arms.every(arm => arm.matched?.status === "complete");
const savingsInBothOrders = originAttribution && arms.every(({ originSavings }) =>
  originSavings.matchedBytes > 0 && originSavings.wholeWindowBytes > 0);
console.log(JSON.stringify({ comparable, identity, sameFirstMedia, strictPlayback, originAttribution, savingsInBothOrders, arms }, null, 2));
if (!(comparable && strictPlayback && savingsInBothOrders)) process.exitCode = 1;
