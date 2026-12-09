import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readLivePlaybackArm, sameLivePublication } from "../live-audience-delay-report.mjs";
import { readPeerEgress } from "../live-engine-comparison-report.mjs";
import { compareMatchedMedia } from "../playback-qualification-media.mjs";
import { fixtureDigest } from "./prepare-live-boundary-packagers.mjs";

const ORDER = ["sapflow-stock-1", "sapflow-measured-1", "ffmpeg-measured-1", "ffmpeg-stock-1",
  "ffmpeg-stock-2", "ffmpeg-measured-2", "sapflow-measured-2", "sapflow-stock-2"];
const ROLES = ["donor", "audience"];
const PACKAGERS = ["sapflow", "ffmpeg"];
const SETTINGS = ["stock", "measured"];
const LADDER = [["hd", 1280, 720], ["uhd", 3840, 2160]];
const WINDOW_MS = 30_000;
const PTS_TOLERANCE_SECONDS = 0.001;
const count = value => Number.isSafeInteger(value) && value >= 0;
const finite = Number.isFinite;
const sha256 = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const empty = rows => Array.isArray(rows) && rows.length === 0;
const delta = (a, b) => finite(a) && finite(b) ? b - a : null;

function catalogue(fixture, packager) {
  const renditions = fixture.publications?.[packager], inputs = fixture.inputs;
  if (fixture.version !== 1 || fixture.profile !== "adaptive-audience" || fixture.segmentSeconds !== 2 || fixture.frameRate !== 30 ||
      !count(fixture.firstSequence) || !count(fixture.snapshotSegments) || fixture.snapshotSegments <= 23 ||
      !sha256(fixture.masterSha256) || ![...PACKAGERS, "ffprobe", "rtmp-publish"].every(tool => sha256(fixture.tools?.[tool]?.sha256)) ||
      !Array.isArray(inputs) || inputs.length !== LADDER.length || !Array.isArray(renditions) || renditions.length !== LADDER.length) return null;
  const objects = [];
  for (const [level, [name, width, height]] of LADDER.entries()) {
    const input = inputs[level], rendition = renditions[level];
    if (input?.name !== name || input.width !== width || input.height !== height || !sha256(input.sha256) ||
        !sha256(input.audioSha256) || input.audioSha256 !== inputs[0].audioSha256 ||
        !Array.isArray(input.keyframes) || rendition?.name !== name || !count(rendition.initBytes) || !rendition.initBytes ||
        !rendition.initFile || !sha256(rendition.initSha256) || !sha256(rendition.playlistSha256) ||
        !Array.isArray(rendition.segments) || rendition.segments.length !== fixture.snapshotSegments) return null;
    objects.push({ level, sequence: null, bytes: rendition.initBytes, sha256: rendition.initSha256 });
    for (const [index, segment] of rendition.segments.entries()) {
      const frame = input.keyframes[index];
      if (segment?.sequence !== fixture.firstSequence + index || !count(segment.bytes) || !segment.bytes ||
          !segment.name || !sha256(segment.sha256) || !sha256(frame?.sha256) || segment.keyframeSha256 !== frame.sha256 ||
          !finite(frame.dtsSeconds) || Math.abs(frame.dtsSeconds - inputs[0].keyframes[index].dtsSeconds) > PTS_TOLERANCE_SECONDS) return null;
      objects.push({ level, sequence: segment.sequence, bytes: segment.bytes, sha256: segment.sha256, sourceKeyframeDts: frame.dtsSeconds });
    }
  }
  return fixtureDigest(fixture.masterSha256, renditions) === fixture.fixtureSha256ByPackager?.[packager] ? objects : null;
}

function strictQuality(viewer, score, cut) {
  const quality = viewer.observationQuality;
  if (!quality || score.quality === "incomplete" || score.targetStatus === "incomplete" || score.visibleThroughout === null ||
      ![quality.lastDroppedFrames, quality.terminalDroppedFrames, quality.cutoffUncertainDrops, quality.nativeErrors].every(count) ||
      quality.lastDroppedFrames !== viewer.droppedFrames ||
      quality.terminalDroppedFrames - quality.lastDroppedFrames !== quality.cutoffUncertainDrops ||
      typeof quality.positiveAudio !== "boolean" || typeof quality.inViewportThroughout !== "boolean" ||
      !finite(quality.lastFrameEpochMs) || quality.lastFrameEpochMs < viewer.startEpochMs || quality.lastFrameEpochMs > cut ||
      !finite(score.captureAfterCutoffMs) || score.captureAfterCutoffMs < -10 || score.captureAfterCutoffMs > 500) return null;
  return score.quality === "pass" && score.targetStatus === "pass" && score.visibleThroughout && quality.inViewportThroughout &&
    quality.positiveAudio && quality.nativeErrors === 0 && quality.terminalDroppedFrames === 0;
}

function inspectViewer(viewer, arm, http, objects, setting, issues) {
  const { role, firstFrame, startEpochMs, acquisitionHorizon } = viewer;
  const score = arm.viewers[role], cutoff = arm.cutoffEpochMs, publication = arm.publication.publicationEpochMs;
  const { initial, terminal, ladder, mounts, dropped, loads, dropSegments, startupProbe } = acquisitionHorizon ?? {};
  const strict = strictQuality(viewer, score, cutoff);
  const buffer = role === "audience" ? [6, 6] : [20, 30];
  const config = [initial, terminal].every(value => value?.maxBufferLength === buffer[0] && value.maxMaxBufferLength === buffer[1] &&
    value.liveSyncDuration === 8 && value.autoLevelEnabled === true && value.enableWorker === true);
  if (!config || mounts !== 1 || dropped !== 0 || !same(ladder, LADDER.map(([, w, h]) => [w, h])) ||
      startupProbe?.requested !== setting || startupProbe.config?.configStartLevel !== (setting === "stock" ? null : -1) ||
      startupProbe.config.testBandwidth !== true ||
      typeof viewer.engine !== "string" || !/^hls\.js /u.test(viewer.engine) || viewer.mode !== "off" || viewer.core !== "off" ||
      viewer.serving !== false || viewer.connected !== 0 || viewer.verifiedPeerBytes !== 0 || viewer.uploadedBytes !== 0 ||
      viewer.warmAheadEnabled !== false || viewer.steadyPeerWindow !== false || !empty(viewer.pageErrors)) {
    issues.push(`${role}: Missing startup assignment, fixed player configuration or origin-only witness`);
  }
  const inWindow = at => finite(at) && at >= publication && at <= cutoff;
  const ids = new Map(objects?.map((object, id) => [`${object.level}:${object.sequence}`, id]));
  const objectId = ({ level, sequence } = {}) => count(sequence) ? ids.get(`${level}:${sequence}`) : undefined;
  const { accepted, http: bodyRows } = http.matchedMedia ?? {};
  const acceptedIds = new Set(Array.isArray(accepted) ? accepted.map(entry => entry?.[0]) : []);
  const atLoad = load => load?.atEpochMs;
  const validLoads = Array.isArray(loads) && loads.length > 0 && loads.length <= 96 && loads.every((load, index) =>
    inWindow(atLoad(load)) && (!index || atLoad(load) >= atLoad(loads[index - 1])) &&
    finite(objectId(load)) && load.discontinuity === 0 && load.autoLevelEnabled === true && typeof load.bitrateTest === "boolean");
  const validAppends = dropSegments?.omitted === 0 && dropSegments.detached === false && dropSegments.publicationEpochMs === publication &&
    dropSegments.cutoffEpochMs === cutoff && Array.isArray(dropSegments.rows) && dropSegments.rows.length <= 384 &&
    dropSegments.rows.every((row, index) => inWindow(row?.atEpochMs) && (!index || row.atEpochMs >= dropSegments.rows[index - 1].atEpochMs) &&
      acceptedIds.has(objectId(row)) && row.cc === 0 && Array.isArray(row.ranges) && row.ranges.length > 0 &&
      row.ranges.every(range => Array.isArray(range) && range.length === 2 && range.every(finite) && range[0] < range[1]));
  const body = new Map(Array.isArray(bodyRows) ? bodyRows.filter(Array.isArray).map(([id, bytes, requests]) => [id, { bytes, requests }]) : []);
  const rendered = firstFrame && inWindow(viewer.firstFrameEpochMs) && finite(startEpochMs) &&
    Math.abs(viewer.firstFrameEpochMs - startEpochMs - firstFrame.atMs) <= 0.001 && score.firstFrameMs === firstFrame.atMs &&
    count(firstFrame.width) && firstFrame.width > 0 && count(firstFrame.height) && firstFrame.height > 0 && finite(firstFrame.mediaTime);
  if (!validAppends || !validLoads || strict === null || !rendered || viewer.supportsFrameCallback !== true || !finite(startEpochMs) ||
      !inWindow(startEpochMs) || !(viewer.timeTo4kMs === null || finite(viewer.timeTo4kMs) &&
        viewer.timeTo4kMs >= firstFrame.atMs && startEpochMs + viewer.timeTo4kMs <= cutoff)) {
    issues.push(`${role}: Missing complete load, append, native frame or cutoff evidence`);
  }
  const appends = validAppends ? dropSegments.rows : [];
  const appendIds = new Set(appends.map(objectId));
  const level = rendered ? LADDER.findIndex(([, width, height]) => firstFrame.width === width && firstFrame.height === height) : -1;
  const openingIds = new Set(appends.filter(row => row.level === level && row.atEpochMs <= viewer.firstFrameEpochMs &&
    row.ranges.some(([from, to]) => from <= firstFrame.mediaTime && firstFrame.mediaTime < to)).map(objectId));
  const opening = openingIds.size === 1 ? objects[openingIds.values().next().value] : null;
  const append = appends[0];
  const firstAppend = append ? { ...objects[objectId(append)], cc: append.cc, mediaRanges: append.ranges,
    afterStartMs: append.atEpochMs - startEpochMs } : null;
  const firstLoad = validLoads ? loads[0] : null;
  const testLoads = validLoads ? loads.filter(load => load.bitrateTest).map(load => {
    const id = objectId(load);
    return { ...objects[id], afterStartMs: load.atEpochMs - startEpochMs, bodyThroughCutoff: body.get(id) ?? null,
      alsoAccepted: acceptedIds.has(id), alsoAppendedAsVideo: appendIds.has(id) };
  }) : null;
  const firstVisibleUhd = level === 1 && viewer.timeTo4kMs === firstFrame.atMs && score.visible === true &&
    score.visibleThroughout === true && viewer.observationQuality?.inViewportThroughout === true;
  return { role, engine: viewer.engine, strict, startupProbe: startupProbe ?? null,
    firstLoad: firstLoad && { ...objects[objectId(firstLoad)], bitrateTest: firstLoad.bitrateTest, afterStartMs: firstLoad.atEpochMs - startEpochMs },
    testLoads, firstAppend, firstFrame: rendered ? { ...firstFrame, source: opening, firstVisibleUhd } : null,
    firstUhdMs: viewer.timeTo4kMs ?? null, sustainedUhdMs: viewer.timeToSustained4kMs ?? null,
    fourKShare: score.fourKShare, lag: score.lag, stalls: score.stalls, stalledMs: score.stalledMs, droppedFrames: viewer.droppedFrames,
    terminalDroppedFrames: viewer.observationQuality?.terminalDroppedFrames ?? null, fatalErrors: score.fatalErrors,
    originBodyBytes: http.originBodyBytes, originIncompleteBytes: http.originIncompleteBytes, appends };
}

function inspectArm(id, receipt, fixture, objects) {
  const [packager, setting] = id.split("-");
  const { plan, source, media, playbackPackager, environment, trials, summary } = receipt ?? {};
  const row = trials?.[0], issues = [];
  const identity = { commit: source?.commit, chrome: environment?.browserVersion, chromeSha256: environment?.chromeSha256,
    platform: environment?.platform, kernel: environment?.kernel, arch: environment?.arch, viewport: environment?.viewport };
  const started = Date.parse(receipt?.startedAt), finished = Date.parse(receipt?.finishedAt);
  if (receipt?.v !== 1 || receipt.kind !== "relayswarm-adaptive-startup-probe-trial" || !finite(started) || !finite(finished) ||
      source?.dirty !== false || !/^[a-f0-9]{40}$/u.test(identity.commit) || !sha256(identity.chromeSha256) ||
      environment?.browser !== "headless Chromium" || identity.platform !== "linux" || !identity.viewport ||
      ![identity.chrome, identity.kernel, identity.arch].every(value => typeof value === "string" && value.length > 0)) {
    issues.push("Missing clean runner and Chrome provenance");
  }
  const fixtureSha256 = fixture.fixtureSha256ByPackager?.[packager];
  if (!objects || playbackPackager?.name !== packager || playbackPackager.fixtureSha256 !== fixtureSha256 ||
      media?.sha256 !== fixtureSha256 || media.kind !== "live" || media.container !== "fmp4" || media.segmentSeconds !== 2 || media.frameRate !== 30 ||
      media.packager !== packager || media.packagerBinarySha256 !== fixture.tools[packager].sha256 ||
      media.encoderBinarySha256 !== fixture.tools.ffmpeg.sha256 ||
      !same(media.objects, objects.map(({ level, sequence, bytes }) => [level, sequence, bytes]))) issues.push("Fixture identity differs from preparation");
  if (plan?.startupProbe !== setting || plan.adaptiveDelivery !== true || plan.repeats !== 1 || plan.observationMs !== WINDOW_MS ||
      plan.profile !== "equal-peer-egress" || !same(plan.engines, ["origin"]) || plan.packagerOrigin !== packager ||
      plan.warmAhead !== false || plan.originMedia !== "unpaced" || !ROLES.every(role => plan.targetLatencySeconds?.[role] === 8) ||
      !same(plan.audienceForwardBufferSeconds, [6, 6]) || !Array.isArray(trials) || trials.length !== 1 ||
      row?.trial !== 1 || row.engine !== "origin" || row.delaySeconds !== 0 ||
      !empty(receipt?.failures) || !empty(row.failures) || summary?.execution?.ok !== true) issues.push("The fixed 30-second origin arm was not completed");
  const arm = row ? readLivePlaybackArm(row, WINDOW_MS, issues, "room") : null;
  if (!arm?.publication.keptPace || !(started <= arm.publication.publicationEpochMs && arm.cutoffEpochMs <= finished) ||
      !readPeerEgress(row) || !ROLES.every(role => row.egress.browserSha256?.[role] === identity.chromeSha256 &&
        row.egress.browserVersions?.[role] === identity.chrome)) issues.push("Missing paced publication, Chrome or isolated origin evidence");
  const sizes = objects?.map(object => object.bytes);
  if (arm && compareMatchedMedia(row.roomHttp, row.roomHttp, ROLES, sizes).status !== "complete") issues.push("Incomplete accepted-media or HTTP ledger");
  const viewers = arm ? row.viewers.map(viewer => inspectViewer(viewer, arm,
    row.roomHttp.viewers.find(sample => sample.role === viewer.role), objects, setting, issues)) : [];
  return { id, packager, setting, identity, started, finished, row, arm, viewers, issues };
}

function uhdAfterOpening(view, sequence) {
  const rows = [...new Set(view.appends.filter(row => row.level === 1 && row.sequence > sequence).map(row => row.sequence))].sort((a, b) => a - b);
  return rows.map(id => [id, view.appends.filter(row => row.level === 1 && row.sequence === id).flatMap(row => row.ranges)]);
}

function comparePair(stock, measured, objects) {
  const publicationMatched = Boolean(stock.arm && measured.arm && sameLivePublication(stock.arm.publication, measured.arm.publication));
  const measuredHttp = stock.arm && measured.arm ? compareMatchedMedia(stock.row.roomHttp, measured.row.roomHttp, ROLES,
    objects?.map(object => object.bytes)) : null;
  const viewers = ROLES.map(role => {
    const a = stock.viewers.find(viewer => viewer.role === role), b = measured.viewers.find(viewer => viewer.role === role);
    const openingA = a?.firstFrame?.source, openingB = b?.firstFrame?.source;
    const sourceOpeningMatched = !!openingA && !!openingB && openingA.sequence === openingB.sequence &&
      Math.abs(openingA.sourceKeyframeDts - openingB.sourceKeyframeDts) <= PTS_TOLERANCE_SECONDS &&
      Math.abs(a.firstFrame.mediaTime - b.firstFrame.mediaTime) <= PTS_TOLERANCE_SECONDS;
    const boundary = openingA && openingB ? Math.max(openingA.sequence, openingB.sequence) : null;
    const tailA = boundary !== null ? uhdAfterOpening(a, boundary) : [], tailB = boundary !== null ? uhdAfterOpening(b, boundary) : [];
    const matchingUhdAfterOpening = tailA.length > 0 && same(tailA, tailB);
    const firstUhdDeltaMs = delta(a?.firstUhdMs, b?.firstUhdMs);
    const differentialProbe = a?.firstLoad?.bitrateTest === false && b?.firstLoad?.bitrateTest === true &&
      a.firstLoad.level === 0 && b.firstLoad.level === 0 && a.firstLoad.sequence === openingA?.sequence &&
      b.firstLoad.sequence === openingB?.sequence &&
      b.testLoads.some(load => load.afterStartMs === b.firstLoad.afterStartMs && load.afterStartMs < b.firstFrame?.atMs &&
        load.bodyThroughCutoff?.requests === 1 && load.bodyThroughCutoff.bytes === load.bytes && !load.alsoAppendedAsVideo);
    const visibleUhdShareDelta = delta(a?.fourKShare, b?.fourKShare);
    const earlierFirstUhd = publicationMatched && sourceOpeningMatched && matchingUhdAfterOpening && differentialProbe &&
      a.strict === true && b.strict === true && b.firstFrame?.firstVisibleUhd === true && firstUhdDeltaMs !== null && firstUhdDeltaMs < 0 &&
      visibleUhdShareDelta !== null && visibleUhdShareDelta >= 0;
    return { role, sourceOpeningMatched, matchingUhdAfterOpening, commonUhdAfterOpening: tailA.filter(([id, ranges]) =>
      tailB.some(([other, intervals]) => id === other && same(ranges, intervals))).length,
    differentialProbe, earlierFirstUhd, firstFrameDeltaMs: delta(a?.firstFrame?.atMs, b?.firstFrame?.atMs), firstUhdDeltaMs,
    sustainedUhdDeltaMs: delta(a?.sustainedUhdMs, b?.sustainedUhdMs), visibleUhdShareDelta,
    lagP50DeltaMs: delta(a?.lag?.p50Ms, b?.lag?.p50Ms), lagP95DeltaMs: delta(a?.lag?.p95Ms, b?.lag?.p95Ms),
    originBodyDeltaBytes: delta(a?.originBodyBytes, b?.originBodyBytes), matchedHttp: measuredHttp?.viewers?.find(viewer => viewer.role === role) ?? null };
  });
  return { stock: stock.id, measured: measured.id, publicationMatched,
    roomOriginBodyDeltaBytes: delta(stock.arm?.roomHttp.originBodyBytes, measured.arm?.roomHttp.originBodyBytes),
    matchedHttp: measuredHttp, viewers };
}

export function summarizeAdaptiveStartupProbe({ fixture = {}, order, receipts = {} }) {
  fixture ??= {};
  receipts ??= {};
  const issues = [];
  if (!same(order, ORDER)) issues.push("The declared counterbalanced order differs");
  const catalogues = Object.fromEntries(PACKAGERS.map(packager => [packager, catalogue(fixture, packager)]));
  const runs = ORDER.map(id => inspectArm(id, receipts[id], fixture, catalogues[id.split("-")[0]]));
  if (!runs.every((run, index) => !index || runs[index - 1].finished <= run.started)) issues.push("The actual runs were not serial and counterbalanced");
  if (!runs.every(run => same(run.identity, runs[0].identity)) || new Set(runs.flatMap(run => run.viewers.map(viewer => viewer.engine))).size !== 1) {
    issues.push("Source, Chrome, host or hls.js identity differs across runs");
  }
  const lookup = new Map(runs.map(run => [run.id, run]));
  const pairs = PACKAGERS.flatMap(packager => [1, 2].map(repeat => ({ packager, repeat,
    ...comparePair(lookup.get(`${packager}-stock-${repeat}`), lookup.get(`${packager}-measured-${repeat}`), catalogues[packager]) })));
  const complete = !issues.length && runs.every(run => !run.issues.length) && pairs.every(pair => pair.publicationMatched);
  const strictPlaybackBySetting = Object.fromEntries(SETTINGS.map(setting => {
    const arms = runs.filter(run => run.setting === setting);
    const observed = arms.every(run => run.viewers.length === ROLES.length && run.viewers.every(viewer => viewer.strict !== null));
    return [setting, observed ? arms.every(run => run.viewers.every(viewer => viewer.strict)) : null];
  }));
  const health = Object.values(strictPlaybackBySetting);
  const strictPlayback = health.includes(null) ? null : health.every(Boolean);
  return { v: 1, kind: "relayswarm-adaptive-startup-probe-comparison", complete, strictPlayback, strictPlaybackBySetting,
    verifiedEarlierFirstUhd: complete && strictPlayback === true && pairs.every(pair => pair.viewers.every(viewer => viewer.earlierFirstUhd)),
    issues, pairs, runs: runs.map(({ row, arm, viewers, ...run }) => ({ ...run, roomOriginBodyBytes: arm?.roomHttp.originBodyBytes ?? null,
      viewers: viewers.map(({ appends, ...viewer }) => viewer) })),
    scope: "Fixed 30-second origin-only headless Chrome rooms. Bitrate-test requests and object HTTP bodies are load evidence. Native frame callbacks and timed video appends witness display." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { "artifact-dir": { type: "string" } } });
  if (!values["artifact-dir"]) throw new Error("Expected --artifact-dir DIR");
  const readIssues = [], sha256ByFile = {};
  async function read(id) {
    const file = `startup-probe-${id}.json`;
    try {
      const bytes = await readFile(join(values["artifact-dir"], file));
      sha256ByFile[file] = createHash("sha256").update(bytes).digest("hex");
      return JSON.parse(bytes);
    } catch { readIssues.push(`Could not read ${file}`); return undefined; }
  }
  const [fixture, order, ...trials] = await Promise.all(["fixture", "order", ...ORDER].map(read));
  const report = summarizeAdaptiveStartupProbe({ fixture, order, receipts: Object.fromEntries(ORDER.map((id, index) => [id, trials[index]])) });
  console.log(JSON.stringify({ ...report, issues: [...readIssues.sort(), ...report.issues],
    sha256: Object.fromEntries(Object.entries(sha256ByFile).sort()) }, null, 2));
  process.exitCode = report.complete && !readIssues.length ? 0 : 1;
}
