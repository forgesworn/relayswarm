import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ options: {
  "pages": { type: "string", default: "4" },
  "stock-first": { type: "boolean" }, "transmux-worker": { type: "string" }, "browser-process-comparison": { type: "boolean" },
}, allowPositionals: true });
if (!["1", "4"].includes(values.pages)) throw new Error("Expected --pages 1 or 4");
const pages = Number(values.pages);
const browserComparison = values["browser-process-comparison"] === true;
if (browserComparison && (values["stock-first"] || values["transmux-worker"] !== undefined)) {
  throw new Error("The browser process comparison fixes the trial order and keeps the worker enabled");
}
const nativeFirst = ["sapflow", "ffmpeg-reference", "ffmpeg-reference", "sapflow"];
const stockFirst = ["ffmpeg-reference", "sapflow", "sapflow", "ffmpeg-reference"];
const trials = browserComparison ? ["sapflow:shared", "ffmpeg-reference:separate", "sapflow:separate", "ffmpeg-reference:shared",
  "ffmpeg-reference:shared", "sapflow:separate", "ffmpeg-reference:separate", "sapflow:shared"].map(trial => trial.split(":")) :
  (values["stock-first"] ? stockFirst : nativeFirst).map(packager => [packager]);
const transmuxWorker = browserComparison ? "on" : values["transmux-worker"];
if (transmuxWorker !== undefined && !["on", "off"].includes(transmuxWorker)) throw new Error("Expected --transmux-worker on or off");
if (transmuxWorker !== undefined && pages !== 4) throw new Error("The worker and browser process comparisons require four viewers");
const sha256 = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const fixture = "016bc4e0e819cdb94a032f12c45485f56524189ffdd5855280fc4e5f34549a6b";
const firstPacket = "e5c0da9dfbcdd5f95d3107c65d8f7b41f49edf3434e1568f8391be4e07289899";
const priorSapflowObject = "63d4050f268dc86289cf143e018ee7a7f636406b8719618ab235afef28b35efd";
const same = values => new Set(values.map(value => JSON.stringify(value))).size === 1;

const arms = positionals.map((file, index) => {
  try {
    const { kind, startup, liveSequenceStart, liveSequenceEnd, fixtureSha256, chrome, relaySwarm, platform, binaries,
      packetProbeSha256, rooms, cleanupErrors, failure, ok } = JSON.parse(readFileSync(file, "utf8"));
    const [packager, browserMode] = trials[index] ?? [];
    const shared = { source: relaySwarm?.gitCommit, fixtureSha256, chrome, platform, packetProbeSha256 };
    const binaryPins = packager === "sapflow" ? [binaries?.sapflowSha256, binaries?.rtmpPublisherSha256] : [binaries?.ffmpegSha256];
    const identity = kind === `relayswarm-${packager}-playback` && relaySwarm?.dirty === false &&
      /^[0-9a-f]{40}$/u.test(shared.source) && shared.fixtureSha256 === fixture && typeof chrome === "string" &&
      chrome.length > 0 && Boolean(platform?.os && platform?.arch) && sha256(packetProbeSha256) && binaryPins.every(sha256);
    const viewers = (rooms?.[0]?.viewers ?? []).map(viewer => {
      const { firstAcceptedFragment: accepted, firstRenderedFragment: rendered } = viewer;
      const visible = viewer.visible && viewer.hiddenDuringObservation === false &&
        [viewer.firstFrameVisibility, viewer.terminalVisibility].every(sample => sample?.state === "visible" && sample.intersection > 0);
      const media = accepted?.sequence === 17 && rendered?.sequence === 17 && accepted.discontinuity === 0 && rendered.cc === 0 &&
        sha256(accepted.sha256) && rendered.sha256 === accepted.sha256 && rendered.firstVideoPacketSha256 === firstPacket &&
        Number.isFinite(rendered.bufferedAtEpochMs) && Number.isFinite(rendered.atEpochMs) &&
        rendered.bufferedAtEpochMs <= rendered.atEpochMs && rendered.mediaTime === viewer.firstMediaTime;
      return { role: viewer.role, visible, originOnly: viewer.effectiveMode === "off" && viewer.peers === 0 && viewer.peerBytes === 0,
        media, rendered, start: viewer.start, firstFrameMs: viewer.firstFrameMs, drops: viewer.droppedVideoFrames,
        stalls: viewer.stallEvents, fatalErrors: viewer.fatalErrors,
        transmuxWorkerEnabled: viewer.transmuxWorkerEnabled, transmuxWorkers: viewer.transmuxWorkers,
        ...(browserMode !== undefined && { browserPid: viewer.browserPid }) };
    });
    const workerModeMatches = startup?.transmuxWorker === transmuxWorker && (transmuxWorker === undefined || viewers.every(viewer =>
      viewer.transmuxWorkerEnabled === (transmuxWorker === "on") && Array.isArray(viewer.transmuxWorkers) &&
      (viewer.transmuxWorkers.length > 0) === (transmuxWorker === "on")));
    const viewerStarts = viewers.map(viewer => viewer.start);
    const startSpreadMs = viewerStarts.length && viewerStarts.every(Number.isFinite) ? Math.max(...viewerStarts) - Math.min(...viewerStarts) : null;
    const browserModeMatches = startup?.browserProcesses === browserMode && (browserMode === undefined ||
      viewers.every(({ browserPid }) => Number.isSafeInteger(browserPid) && browserPid > 0) &&
      new Set(viewers.map(({ browserPid }) => browserPid)).size === (browserMode === "shared" ? 1 : 4) &&
      new Set(viewers.map(({ role }) => role)).size === 4 && viewerStarts.every(start => Math.abs(start - startup.startEpochMs) <= 50));
    const exposure = startup?.concurrentPages === pages && startup.targetSeconds === 8 && Number.isFinite(startup.startEpochMs) &&
      startup.cutoffEpochMs - startup.startEpochMs === 30_000 && liveSequenceStart === 24 && liveSequenceEnd - liveSequenceStart >= 28 &&
      rooms?.length === 1 && rooms[0].mode === "off" && viewers.length === pages && workerModeMatches &&
      browserModeMatches && viewers.every(viewer => viewer.visible && viewer.originOnly) &&
      startSpreadMs !== null && startSpreadMs <= (browserMode === undefined ? 250 : 50);
    return { file, packager, startup, liveSequenceStart, liveSequenceEnd, shared, binaries, binaryPins,
      identity, exposure, viewers, strictPlayback: ok === true && !cleanupErrors?.length, failure,
      ...(browserMode !== undefined && { browserMode, startSpreadMs }) };
  } catch (error) {
    return { file, error: error.message, viewers: [] };
  }
});

const viewers = arms.flatMap(arm => arm.viewers);
const positions = viewers.map(({ rendered }) => rendered ? rendered.mediaTime - rendered.start : NaN);
const firstPositionSpreadSeconds = positions.length && positions.every(Number.isFinite) ? Math.max(...positions) - Math.min(...positions) : null;
const sorted = arms.every((arm, index) => arm.exposure && (!index || arm.startup.startEpochMs >= arms[index - 1].startup.cutoffEpochMs));
const packagers = [...new Set(nativeFirst)];
const identity = arms.length === trials.length && arms.every(arm => arm.identity) && same(arms.map(arm => arm.shared)) &&
  packagers.every(packager => same(arms.filter(arm => arm.packager === packager).map(arm => arm.binaryPins)));
const sameSapflowObjectAsPriorDrop = arms.filter(arm => arm.packager === "sapflow").flatMap(arm => arm.viewers)
  .filter(viewer => viewer.rendered?.sha256 === priorSapflowObject).length === pages * (browserComparison ? 4 : 2);
const sameFirstObjectPerPackager = packagers.every(packager => same(arms.filter(arm => arm.packager === packager)
  .flatMap(arm => arm.viewers.map(({ rendered }) => rendered?.sha256))));
const comparable = identity && sorted && viewers.length === pages * trials.length && viewers.every(viewer => viewer.media) &&
  firstPositionSpreadSeconds !== null && firstPositionSpreadSeconds <= 1 / 24 && (!browserComparison || sameFirstObjectPerPackager);
const strictPlayback = arms.length === trials.length && arms.every(arm => arm.strictPlayback);
console.log(JSON.stringify({ comparable, strictPlayback, identity, sameSapflowObjectAsPriorDrop, firstPositionSpreadSeconds, arms,
  ...(browserComparison && { sameFirstObjectPerPackager }) }, null, 2));
if (!(comparable && strictPlayback)) process.exitCode = 1;
