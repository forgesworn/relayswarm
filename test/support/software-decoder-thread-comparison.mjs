import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readLivePlaybackArm, sameLivePublication } from "../live-audience-delay-report.mjs";
import { readPeerEgress } from "../live-engine-comparison-report.mjs";
import { compareMatchedMedia } from "../playback-qualification-media.mjs";
import { fixtureDigest } from "./prepare-live-boundary-packagers.mjs";

const SCHEDULE = ["sapflow-auto-1", "sapflow-forced-1", "ffmpeg-forced-1", "ffmpeg-auto-1",
  "ffmpeg-auto-2", "ffmpeg-forced-2", "sapflow-forced-2", "sapflow-auto-2"];
const PACKAGERS = ["sapflow", "ffmpeg"], ROLES = ["donor", "audience"], SETTINGS = ["auto", "forced"];
const LADDER = [["hd", 1280, 720], ["uhd", 3840, 2160]];
const WINDOW_MS = 30_000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const sha256 = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const noFailures = rows => Array.isArray(rows) && rows.length === 0;

export function fixtureCatalogue(fixture, packager) {
  const renditions = fixture.publications?.[packager];
  if (!Array.isArray(renditions) || renditions.length !== LADDER.length) return null;
  const objects = [];
  for (const [level, [name]] of LADDER.entries()) {
    const { segments, initBytes, initFile, initSha256, playlistSha256 } = renditions[level] ?? {};
    if (renditions[level]?.name !== name || !count(initBytes) || initBytes === 0 || typeof initFile !== "string" || !initFile ||
        !sha256(initSha256) || !sha256(playlistSha256) || !Array.isArray(segments) || segments.length !== fixture.snapshotSegments ||
        !segments.every((segment, index) => segment?.sequence === fixture.firstSequence + index &&
          typeof segment.name === "string" && segment.name.length > 0 && count(segment.bytes) && segment.bytes > 0 &&
          sha256(segment.sha256) && sha256(segment.keyframeSha256) &&
          segment.keyframeSha256 === fixture.inputs?.[level]?.keyframes?.[index]?.sha256)) return null;
    objects.push([level, null, initBytes], ...segments.map(({ sequence, bytes }) => [level, sequence, bytes]));
  }
  return sha256(fixture.masterSha256) && fixtureDigest(fixture.masterSha256, renditions) === fixture.fixtureSha256ByPackager?.[packager]
    ? objects : null;
}

function inspectCadence(viewer, cutoff) {
  const { samples, finalSample: last } = viewer.frameCadence ?? {};
  const counters = ["nativeDecodedFrames", "droppedFrames", "presentedFrames"];
  if (!Array.isArray(samples) || samples.length < 2 || samples.length > 32 || !last || ![...samples, last].every((sample, index) => {
    const prior = samples[index - 1];
    return Number.isFinite(sample?.atEpochMs) && sample.atEpochMs >= viewer.startEpochMs && sample.atEpochMs <= cutoff &&
      Number.isFinite(sample.mediaTime) && sample.mediaTime >= 0 && count(sample.width) && count(sample.height) &&
      sample.width > 0 && sample.height > 0 && counters.every(key => count(sample[key]) && (!prior || sample[key] >= prior[key])) &&
      (!prior || sample.atEpochMs > prior.atEpochMs || sample === last && same(sample, prior));
  }) || last.droppedFrames > viewer.droppedFrames || last.presentedFrames > viewer.presentedFrames ||
      last.nativeDecodedFrames > viewer.totalVideoFrames) return null;
  const late = samples.find(sample => sample.atEpochMs >= cutoff - 10_000 && sample.atEpochMs < last.atEpochMs);
  const elapsed = late && (last.atEpochMs - late.atEpochMs) / 1000;
  return { samples: samples.length, final: last, late: elapsed > 0 ? { elapsedSeconds: elapsed,
    presentedPerSecond: (last.presentedFrames - late.presentedFrames) / elapsed,
    nativeDecodedPerSecond: (last.nativeDecodedFrames - late.nativeDecodedFrames) / elapsed,
    droppedFrames: last.droppedFrames - late.droppedFrames } : null };
}

export function readAppendedMedia(viewer, http, objects, start, cutoff) {
  const { mounts, dropped, dropSegments } = viewer.acquisitionHorizon ?? {};
  const { accepted, acceptedBefore, acceptedAfter } = http.matchedMedia ?? {};
  if (!objects || mounts !== 1 || dropped !== 0 || dropSegments?.omitted !== 0 || dropSegments.detached !== false ||
      dropSegments.publicationEpochMs !== start || dropSegments.cutoffEpochMs !== cutoff || !Array.isArray(dropSegments.rows) ||
      !Array.isArray(accepted) || !accepted.length || acceptedBefore !== accepted.length || acceptedAfter !== acceptedBefore) return null;
  const ids = new Map(objects.map(([level, seq], id) => [`${level}:${seq}`, id]));
  const acceptedIds = new Set();
  for (const entry of accepted) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [id, size] = entry;
    const object = objects[id];
    if (!count(id) || !object || object[1] === null || object[2] !== size || acceptedIds.has(id)) return null;
    acceptedIds.add(id);
  }
  const appended = new Map();
  for (const row of dropSegments.rows) {
    const { atEpochMs, level, sequence, cc, ranges } = row ?? {};
    const id = ids.get(`${level}:${sequence}`);
    if (cc !== 0 || !count(sequence) || !count(level) || !acceptedIds.has(id) || !Number.isFinite(atEpochMs) ||
        atEpochMs < start || atEpochMs > cutoff || !Array.isArray(ranges) || !ranges.length || !ranges.every(range =>
          Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] >= 0 && range[0] < range[1])) return null;
    const pieces = appended.get(id) ?? [];
    pieces.push(...ranges);
    appended.set(id, pieces);
  }
  const sortedIds = ids => [...ids].sort((a, b) => a - b);
  return { acceptedIds: sortedIds(acceptedIds), appended: sortedIds(appended.keys()).map(id => {
    const union = [];
    for (const [from, to] of appended.get(id).toSorted((left, right) => left[0] - right[0])) {
      if (union.length && from <= union.at(-1)[1]) union.at(-1)[1] = Math.max(to, union.at(-1)[1]);
      else union.push([from, to]);
    }
    return [id, union];
  }) };
}

function inspectViewer(viewer, http, arm, objects, cutoff, issues) {
  const { role, chromeMediaDiagnostics: media, observationQuality: q, frameDropDiagnostics: diagnostics } = viewer;
  const start = arm.publication.publicationEpochMs, view = arm.viewers[role];
  const { current, events, omittedEvents } = media?.players?.[0] ?? {};
  const properties = Array.isArray(events) ? events.filter(event => event?.kind === "properties").map(event => event.changes ?? {}) : [];
  if (media?.status !== "observed" || media.omittedPlayerNotifications !== 0 || media.players?.length !== 1 ||
      omittedEvents !== 0 || current?.videoDecoder !== "FFmpegVideoDecoder" ||
      current.platformVideoDecoder !== false || !properties.some(property => property.videoDecoder === current.videoDecoder) ||
      !properties.some(property => property.platformVideoDecoder === false) || properties.some(property =>
        (Object.hasOwn(property, "videoDecoder") && property.videoDecoder !== current.videoDecoder) ||
        (Object.hasOwn(property, "platformVideoDecoder") && property.platformVideoDecoder !== false))) {
    issues.push(`${role}: software video decoder was not continuously observed`);
  }
  const [buffer, maximum] = role === "audience" ? [6, 6] : [20, 30];
  const { initial, terminal, ladder } = viewer.acquisitionHorizon ?? {};
  if (!/^hls\.js \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(viewer.engine) || viewer.mode !== "off" || viewer.core !== "off" ||
      viewer.serving !== false || viewer.connected !== 0 || viewer.warmAheadEnabled !== false || viewer.steadyPeerWindow !== false ||
      viewer.verifiedPeerBytes !== 0 || viewer.uploadedBytes !== 0 || !noFailures(viewer.pageErrors) ||
      !same(ladder, LADDER.map(([, width, height]) => [width, height])) || ![initial, terminal].every(config =>
        config?.maxBufferLength === buffer && config.maxMaxBufferLength === maximum && config.liveSyncDuration === 8 &&
        config.autoLevelEnabled === true && config.enableWorker === true)) issues.push(`${role}: origin-only playback or ladder intent differs`);
  const cutoffUncertain = q?.terminalDroppedFrames - q?.lastDroppedFrames;
  const timing = diagnostics?.windowTiming;
  const dropsComplete = count(viewer.droppedFrames) && count(q?.terminalDroppedFrames) && q.lastDroppedFrames === viewer.droppedFrames &&
    count(cutoffUncertain) && cutoffUncertain === q.cutoffUncertainDrops &&
    count(diagnostics?.baselineDrops) && diagnostics.counterResets === 0 && diagnostics.samples > 0 &&
    timing?.startEpochMs === viewer.startEpochMs && timing.cutoffEpochMs === cutoff && timing.overflowDrops === 0 &&
    timing.unlocatedDrops === 0 && timing.observedDrops === viewer.droppedFrames - diagnostics.baselineDrops &&
    diagnostics.unbracketedTerminalDelta === cutoffUncertain;
  const cadence = inspectCadence(viewer, cutoff);
  const mediaExposure = readAppendedMedia(viewer, http, objects, start, cutoff);
  const qualityComplete = view.quality !== "incomplete" && view.targetStatus !== "incomplete" && view.visibleThroughout !== null &&
    count(q?.nativeErrors) && typeof q.positiveAudio === "boolean" && typeof q.inViewportThroughout === "boolean" &&
    Number.isFinite(view.captureAfterCutoffMs) && view.captureAfterCutoffMs >= -10 && view.captureAfterCutoffMs <= 500 && dropsComplete;
  if (!qualityComplete || !cadence || !mediaExposure) issues.push(`${role}: incomplete frame, cutoff or appended media evidence`);
  const strict = qualityComplete ? view.quality === "pass" && view.targetStatus === "pass" && view.visibleThroughout === true &&
    q.nativeErrors === 0 && q.positiveAudio === true && q.inViewportThroughout === true && q.terminalDroppedFrames === 0 : null;
  return { role, engine: viewer.engine, strict, firstFrameMs: view.firstFrameMs, firstUhdMs: viewer.timeTo4kMs ?? null,
    sustainedUhdMs: viewer.timeToSustained4kMs ?? null, fourKShare: view.fourKShare, stalls: view.stalls, fatalErrors: view.fatalErrors,
    droppedFrames: viewer.droppedFrames, terminalDroppedFrames: q?.terminalDroppedFrames ?? null, cutoffUncertainDrops: q?.cutoffUncertainDrops ?? null,
    videoDecoder: current?.videoDecoder ?? null, renderer: current?.renderer ?? null, cadence, mediaExposure };
}

function inspectRun(id, receipt, fixture, objects, forcedThreads) {
  const [packager, setting] = id.split("-");
  const expected = setting === "auto" ? setting : forcedThreads;
  const { source, environment, media, playbackPackager, plan, trials, summary } = receipt ?? {};
  const row = trials?.[0];
  const issues = [];
  const identity = { commit: source?.commit, chromeSha256: environment?.chromeSha256, browserVersion: environment?.browserVersion,
    platform: environment?.platform, kernel: environment?.kernel, arch: environment?.arch, viewport: environment?.viewport };
  const started = Date.parse(receipt?.startedAt), finished = Date.parse(receipt?.finishedAt);
  if (receipt?.v !== 1 || receipt.kind !== "relayswarm-software-decoder-thread-trial" || !Number.isFinite(started) || !Number.isFinite(finished) ||
      source?.dirty !== false || !/^[a-f0-9]{40}$/u.test(identity.commit) || !sha256(identity.chromeSha256) ||
      environment?.browser !== "headless Chromium" || environment.platform !== "linux" || !environment.viewport ||
      ![identity.browserVersion, identity.kernel, identity.arch].every(value => typeof value === "string" && value.length > 0)) {
    issues.push("Missing exact clean runner or Chrome provenance");
  }
  const fixtureSha256 = fixture.fixtureSha256ByPackager?.[packager];
  if (!objects || playbackPackager?.name !== packager || playbackPackager.fixtureSha256 !== fixtureSha256 ||
      media?.sha256 !== fixtureSha256 || media.kind !== "live" || media.container !== "fmp4" || media.segmentSeconds !== 2 || media.frameRate !== 30 ||
      media.packager !== packager || media.packagerBinarySha256 !== fixture.tools?.[packager]?.sha256 ||
      media.encoderBinarySha256 !== fixture.tools?.ffmpeg?.sha256 || !same(media.objects, objects)) issues.push("Fixture identity differs from verified preparation");
  if (plan?.repeats !== 1 || plan.adaptiveDelivery !== true || plan.observationMs !== WINDOW_MS || plan.profile !== "equal-peer-egress" || !same(plan.engines, ["origin"]) ||
      plan.packagerOrigin !== packager || plan.warmAhead !== false || plan.originMedia !== "unpaced" ||
      !ROLES.every(role => plan.targetLatencySeconds?.[role] === 8) || !same(plan.audienceForwardBufferSeconds, [6, 6]) ||
      !Array.isArray(trials) || trials.length !== 1 || row?.trial !== 1 || row.engine !== "origin" || row.delaySeconds !== 0 ||
      !noFailures(receipt?.failures) || !noFailures(row.failures) || summary?.execution?.ok !== true) {
    issues.push("The fixed 30-second origin-only experiment was not completed");
  }
  const egress = row?.egress;
  const witnessedSetting = environment?.softwareDecoderThreads === expected && ROLES.every(role => {
    const witness = egress?.softwareDecoderThreads?.[role];
    return witness?.status === "verified" && witness.automationEnabled === true && witness.value === expected &&
      egress.browserSha256?.[role] === identity.chromeSha256 && egress.browserVersions?.[role] === identity.browserVersion;
  });
  if (!witnessedSetting) issues.push("Chrome launch switch or per-seat binary differs");
  const arm = row ? readLivePlaybackArm(row, WINDOW_MS, issues, "room") : null;
  const start = arm?.publication.publicationEpochMs, cutoff = arm?.cutoffEpochMs;
  if (!arm?.publication.keptPace || !(started <= start && cutoff <= finished) || !readPeerEgress(row)) issues.push("Missing serial live publication or isolated origin-room evidence");
  const viewers = arm ? row.viewers.map(viewer => inspectViewer(viewer, row.roomHttp.viewers.find(http => http.role === viewer.role),
    arm, objects, cutoff, issues)) : [];
  return { id, packager, setting, expected, witnessedSetting, fixtureSha256, started, finished, identity, arm, row, viewers, issues };
}

function comparePair(auto, forced, objects) {
  const comparablePublication = Boolean(auto.arm && forced.arm && sameLivePublication(auto.arm.publication, forced.arm.publication));
  const sizes = objects?.map(object => object[2]);
  const matched = auto.arm && forced.arm && sizes ? compareMatchedMedia(auto.row.roomHttp, forced.row.roomHttp, ROLES, sizes) : null;
  const measuredOriginBoth = matched?.status === "complete" &&
    compareMatchedMedia(forced.row.roomHttp, auto.row.roomHttp, ROLES, sizes).status === "complete";
  const viewers = ROLES.map(role => {
    const a = auto.viewers.find(viewer => viewer.role === role), b = forced.viewers.find(viewer => viewer.role === role);
    const aExposure = a?.mediaExposure, bExposure = b?.mediaExposure;
    const commonUhdObjects = aExposure?.appended.filter(([id, ranges]) => objects[id][0] === 1 &&
      bExposure?.appended.some(([other, intervals]) => id === other && same(ranges, intervals))).length ?? 0;
    const sameMedia = commonUhdObjects > 0 && same(aExposure.acceptedIds, bExposure.acceptedIds) && same(aExposure.appended, bExposure.appended);
    return { role, commonUhdObjects, sameMedia, autoDrops: a?.droppedFrames ?? null, forcedDrops: b?.droppedFrames ?? null,
      terminalUncertain: (a?.cutoffUncertainDrops ?? null) !== 0 || (b?.cutoffUncertainDrops ?? null) !== 0 };
  });
  const comparable = !auto.issues.length && !forced.issues.length && comparablePublication && measuredOriginBoth &&
    viewers.every(viewer => viewer.sameMedia);
  return { auto: auto.id, forced: forced.id, comparable, comparablePublication, measuredOriginBoth,
    roomOriginBodyDeltaBytes: auto.arm && forced.arm ? forced.arm.roomHttp.originBodyBytes - auto.arm.roomHttp.originBodyBytes : null,
    matchedOriginBodyDeltaBytes: matched?.matchedDeltaBytes ?? null,
    viewers: viewers.map(viewer => ({ ...viewer,
      forcedMinusAutoDrops: comparable && !viewer.terminalUncertain ? viewer.forcedDrops - viewer.autoDrops : null })) };
}

export function summarizeSoftwareDecoderThreads({ fixture = {}, order, receipts = {}, forcedThreads }) {
  fixture ??= {};
  receipts ??= {};
  const issues = [];
  if (!same(order, SCHEDULE)) issues.push("The declared counterbalanced execution order differs");
  if (!Number.isSafeInteger(forcedThreads) || forcedThreads < 1 || forcedThreads > 16) issues.push("Invalid forced decoder switch value");
  if (fixture.version !== 1 || fixture.profile !== "adaptive-audience" || fixture.segmentSeconds !== 2 || fixture.frameRate !== 30 ||
      !count(fixture.firstSequence) || !count(fixture.snapshotSegments) || fixture.snapshotSegments <= 23 ||
      ![...PACKAGERS, "ffprobe", "rtmp-publish"].every(tool => sha256(fixture.tools?.[tool]?.sha256)) ||
      !Array.isArray(fixture.inputs) || fixture.inputs.length !== 2 || !LADDER.every(([name, width, height], index) => {
        const input = fixture.inputs[index];
        return input?.name === name && input.width === width && input.height === height && sha256(input.sha256) && sha256(input.audioSha256);
      }) || fixture.inputs[0].audioSha256 !== fixture.inputs[1].audioSha256) issues.push("Invalid shared source preparation manifest");
  const catalogues = Object.fromEntries(PACKAGERS.map(packager => [packager, fixtureCatalogue(fixture, packager)]));
  const runs = SCHEDULE.map(id => inspectRun(id, receipts[id], fixture, catalogues[id.split("-")[0]], forcedThreads));
  if (!runs.every((run, index) => !index || runs[index - 1].finished <= run.started)) issues.push("The actual runs do not follow the serial counterbalanced order");
  if (!runs.every(run => same(run.identity, runs[0].identity)) || new Set(runs.flatMap(run => run.viewers.map(viewer => viewer.engine))).size !== 1) {
    issues.push("Source, browser, host profile or hls.js differs across runs");
  }
  const byId = new Map(runs.map(run => [run.id, run]));
  const pairs = PACKAGERS.flatMap(packager => [1, 2].map(repeat => ({ packager, repeat,
    ...comparePair(byId.get(`${packager}-auto-${repeat}`), byId.get(`${packager}-forced-${repeat}`), catalogues[packager]) })));
  const comparable = !issues.length && pairs.every(pair => pair.comparable);
  const strictPlaybackBySetting = Object.fromEntries(SETTINGS.map(setting => {
    const settingRuns = runs.filter(run => run.setting === setting);
    const complete = settingRuns.every(run => run.witnessedSetting && run.viewers.length === ROLES.length &&
      run.viewers.every(viewer => viewer.strict !== null));
    return [setting, complete ? settingRuns.every(run => run.viewers.every(viewer => viewer.strict)) : null];
  }));
  const quality = Object.values(strictPlaybackBySetting);
  return { v: 1, kind: "relayswarm-software-decoder-thread-comparison", comparable,
    strictPlayback: quality.includes(null) ? null : quality.every(Boolean), strictPlaybackBySetting, forcedThreads, issues,
    scope: "Clean Linux headless Chrome, origin-only adaptive playback with Sapflow and stock FFmpeg. The verified switch and reported software path do not measure the active decoder thread count.",
    runs: runs.map(({ arm, row, viewers, ...run }) => ({ ...run, roomOriginBodyBytes: arm?.roomHttp.originBodyBytes ?? null,
      viewers: viewers.map(({ mediaExposure, ...viewer }) => ({ ...viewer,
      acceptedObjects: mediaExposure?.acceptedIds.length ?? null, appendedObjects: mediaExposure?.appended.length ?? null })) })),
    pairs: comparable ? pairs : pairs.map(pair => ({ ...pair, viewers: pair.viewers.map(viewer => ({ ...viewer, forcedMinusAutoDrops: null })) })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { "artifact-dir": { type: "string" }, "forced-threads": { type: "string" } } });
  const directory = values["artifact-dir"], forcedThreads = Number(values["forced-threads"]);
  if (!directory || !Number.isSafeInteger(forcedThreads) || forcedThreads < 1 || forcedThreads > 16) {
    throw new Error("Expected --artifact-dir DIR --forced-threads 1..16");
  }
  const readIssues = [], digests = {};
  async function read(name) {
    const file = `decoder-threads-${name}.json`;
    try {
      const bytes = await readFile(join(directory, file));
      digests[file] = createHash("sha256").update(bytes).digest("hex");
      return JSON.parse(bytes);
    } catch { readIssues.push(`Could not read ${file}`); return undefined; }
  }
  const [fixture, order, ...rows] = await Promise.all(["fixture", "order", ...SCHEDULE].map(read));
  const receipts = Object.fromEntries(SCHEDULE.map((id, index) => [id, rows[index]]));
  const report = summarizeSoftwareDecoderThreads({ fixture, order, receipts, forcedThreads });
  console.log(JSON.stringify({ ...report, issues: [...readIssues, ...report.issues], sha256: Object.fromEntries(Object.entries(digests).sort()) }, null, 2));
  process.exitCode = report.comparable && !readIssues.length ? 0 : 1;
}
