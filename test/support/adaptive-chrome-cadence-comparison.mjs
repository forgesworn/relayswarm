import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readLivePlaybackArm, sameLivePublication } from "../live-audience-delay-report.mjs";
import { LAG_TOLERANCE_MS, readPeerEgress, SUSTAINED_LIVE_WINDOW_MS } from "../live-engine-comparison-report.mjs";
import { compareMatchedMedia } from "../playback-qualification-media.mjs";
import { cadenceFeature, liveDisabledFeatures, playwrightDisabledFeatures } from "./chrome-video-cadence.mjs";
import { fixtureCatalogue, readAppendedMedia } from "./software-decoder-thread-comparison.mjs";

const PACKAGERS = ["sapflow", "ffmpeg"], SETTINGS = ["stock", "unthrottled"], ROLES = ["donor", "audience"];
const SCHEDULE = ["sapflow-stock-1", "sapflow-unthrottled-1", "ffmpeg-unthrottled-1", "ffmpeg-stock-1",
  "ffmpeg-stock-2", "ffmpeg-unthrottled-2", "sapflow-unthrottled-2", "sapflow-stock-2"];
const LADDER = [["hd", 1280, 720], ["uhd", 3840, 2160]];
const WINDOW_MS = SUSTAINED_LIVE_WINDOW_MS, TAIL_MS = 15_000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const between = (value, minimum, maximum) => Number.isFinite(value) && value >= minimum && value <= maximum;
const sha256 = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const empty = rows => Array.isArray(rows) && rows.length === 0;
const sum = numbers => numbers.reduce((total, number) => total + number, 0);

function validFixture(fixture) {
  return fixture?.version === 1 && fixture.profile === "adaptive-audience" && fixture.sourceSeconds === 320 &&
    fixture.snapshotSegments === 159 && fixture.firstSequence === 7 && fixture.segmentSeconds === 2 && fixture.frameRate === 30 &&
    [...PACKAGERS, "rtmp-publish", "ffprobe"].every(tool => sha256(fixture.tools?.[tool]?.sha256)) &&
    Array.isArray(fixture.inputs) && fixture.inputs.length === LADDER.length && LADDER.every(([name, width, height], index) => {
      const input = fixture.inputs[index];
      return input?.name === name && input.width === width && input.height === height && sha256(input.sha256) && sha256(input.audioSha256);
    }) && fixture.inputs[0].audioSha256 === fixture.inputs[1].audioSha256;
}

function launchWitness(egress, role, setting, identity) {
  const witness = egress?.adaptiveChromeCadence?.[role];
  const expected = setting === "stock" ? liveDisabledFeatures : [...liveDisabledFeatures, cadenceFeature];
  return witness?.status === "verified" && witness.cadence === setting && witness.automationEnabled === true &&
    witness.disableFeatureSwitchCount === 2 && witness.temporaryProfileArgs === 1 && sha256(witness.otherArgsSha256) &&
    same(witness.disabledFeatures, expected) && same(witness.shadowedDisabledFeatures, playwrightDisabledFeatures) &&
    egress.browserSha256?.[role] === identity.chromeSha256 && egress.browserVersions?.[role] === identity.browserVersion
    ? witness.otherArgsSha256 : null;
}

function nativeTail(viewer, cutoff) {
  const { role, complete, dataLossOccurred, omittedEvents, invalidDeadlineEvents, invalidIntervals, window, cadence, reasons } =
    viewer.chromeCadence ?? {};
  const { pulls, pullSpanMs, pullRateHz, pullsBySecond, pullIntervals, deadlineWidths, rendererSelections, uniqueSelectedFrames,
    compositorFrames } = cadence ?? {};
  const percentiles = (shape, samples) => shape?.samples === samples && between(shape.p05Ms, Number.MIN_VALUE, shape.p50Ms) &&
    between(shape.p50Ms, shape.p05Ms, shape.p95Ms) && shape.p95Ms <= TAIL_MS;
  const valid = role === viewer.role && complete === true && dataLossOccurred === false && omittedEvents === 0 &&
    invalidDeadlineEvents === 0 && invalidIntervals === 0 && empty(reasons) &&
    window?.startEpochMs === cutoff - TAIL_MS && window.cutoffEpochMs === cutoff && window.durationMs === TAIL_MS &&
    between(window.clockDeltaMs, -5, 5) && between(window.coverageBeforeMs, 0, 25_000) &&
    between(window.coverageAfterMs, 0, 25_000) && count(pulls) && pulls >= 2 &&
    between(pullSpanMs, Number.MIN_VALUE, TAIL_MS) && pullRateHz === pulls * 1000 / TAIL_MS &&
    Array.isArray(pullsBySecond) && pullsBySecond.length === TAIL_MS / 1000 && pullsBySecond.every(count) &&
    sum(pullsBySecond) === pulls && percentiles(pullIntervals, pulls - 1) && percentiles(deadlineWidths, pulls) &&
    count(rendererSelections) && count(uniqueSelectedFrames) && uniqueSelectedFrames > 0 &&
    uniqueSelectedFrames <= rendererSelections && count(compositorFrames);
  return { valid, window: window ?? null, cadence: cadence ?? null, reasons: reasons ?? null };
}

function readFrameCounts(viewer, start, cutoff) {
  const q = viewer.observationQuality, diagnostics = viewer.frameDropDiagnostics, timing = diagnostics?.windowTiming;
  const { samples, finalSample: last } = viewer.frameCadence ?? {};
  const counts = ["nativeDecodedFrames", "droppedFrames", "presentedFrames"];
  const lastFrame = q?.lastFrameEpochMs;
  const cutoffUncertain = q?.cutoffUncertainDrops;
  const inWindow = count(viewer.droppedFrames) && count(diagnostics?.baselineDrops) && viewer.droppedFrames >= diagnostics.baselineDrops
    ? viewer.droppedFrames - diagnostics.baselineDrops : null;
  const { buckets } = timing ?? {};
  const bucketEvidence = timing?.bucketMs === 1000 && timing.bucketCapacity === WINDOW_MS / 1000 && Array.isArray(buckets) &&
    buckets.length <= timing.bucketCapacity && buckets.every((bucket, index) => count(bucket?.index) && bucket.index < timing.bucketCapacity &&
      (!index || bucket.index > buckets[index - 1].index) && count(bucket.drops) && bucket.drops > 0 &&
      count(bucket.increases) && bucket.increases > 0 && bucket.increases <= bucket.drops &&
      count(bucket.boundarySpanningDrops) && bucket.boundarySpanningDrops <= bucket.drops) &&
    sum(buckets.map(bucket => bucket.drops)) === inWindow && sum(buckets.map(bucket => bucket.increases)) === timing.increases;
  const windowCounts = inWindow !== null && q?.lastDroppedFrames === viewer.droppedFrames && count(q.terminalDroppedFrames) &&
    count(cutoffUncertain) && q.terminalDroppedFrames - q.lastDroppedFrames === cutoffUncertain &&
    between(viewer.startEpochMs, start, cutoff) && between(lastFrame, viewer.startEpochMs, cutoff) &&
    diagnostics.counterResets === 0 && count(diagnostics.samples) && diagnostics.samples > 0 &&
    diagnostics.lastSampleEpochMs === lastFrame && diagnostics.unbracketedTerminalDelta === cutoffUncertain &&
    timing?.startEpochMs === viewer.startEpochMs && timing.cutoffEpochMs === cutoff && timing.overflowDrops === 0 &&
    timing.unlocatedDrops === 0 && timing.observedDrops === inWindow && bucketEvidence;
  const pageCadence = Array.isArray(samples) && samples.length >= 2 && samples.length <= WINDOW_MS / 1000 && last &&
    [...samples, last].every((sample, index) => {
      const prior = samples[index - 1];
      return between(sample?.atEpochMs, viewer.startEpochMs, cutoff) && Number.isFinite(sample.mediaTime) && sample.mediaTime >= 0 &&
        count(sample.width) && sample.width > 0 && count(sample.height) && sample.height > 0 &&
        counts.every(key => count(sample[key]) && (!prior || sample[key] >= prior[key])) &&
        (!prior || sample.atEpochMs > prior.atEpochMs || sample === last && same(sample, prior));
    }) && last.nativeDecodedFrames <= viewer.totalVideoFrames && last.droppedFrames <= viewer.droppedFrames &&
    last.presentedFrames <= viewer.presentedFrames;
  const tailStart = cutoff - TAIL_MS;
  const before = pageCadence && samples.findLast(sample => sample.atEpochMs <= tailStart);
  const after = pageCadence && samples.find(sample => sample.atEpochMs >= tailStart);
  const boundedTail = windowCounts && before && after && last.atEpochMs > after.atEpochMs;
  const tail = boundedTail ? {
    dropsAtLeast: viewer.droppedFrames - after.droppedFrames,
    dropsAtMost: viewer.droppedFrames - before.droppedFrames,
    startBracketMs: [before.atEpochMs - tailStart, after.atEpochMs - tailStart],
    finalSampleBeforeCutoffMs: cutoff - last.atEpochMs,
    nativeDecodedFramesPerSecond: (last.nativeDecodedFrames - after.nativeDecodedFrames) * 1000 / (last.atEpochMs - after.atEpochMs),
    presentedFramesPerSecond: (last.presentedFrames - after.presentedFrames) * 1000 / (last.atEpochMs - after.atEpochMs),
  } : null;
  return { valid: Boolean(windowCounts && tail), inWindow, terminal: q?.terminalDroppedFrames ?? null,
    cutoffUncertain: cutoffUncertain ?? null, secondsWithDrops: bucketEvidence ? buckets : null, tail };
}

function inspectViewer(viewer, http, arm, objects, issues) {
  const { role } = viewer, view = arm.viewers[role];
  const start = arm.publication.publicationEpochMs, cutoff = arm.cutoffEpochMs;
  const { initial, terminal, ladder } = viewer.acquisitionHorizon ?? {};
  const [buffer, maximum] = role === "audience" ? [6, 6] : [20, 30];
  if (!/^hls\.js \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(viewer.engine) || viewer.mode !== "off" || viewer.core !== "off" ||
      viewer.serving !== false || viewer.connected !== 0 || viewer.warmAheadEnabled !== false || viewer.steadyPeerWindow !== false ||
      viewer.verifiedPeerBytes !== 0 || viewer.uploadedBytes !== 0 || !empty(viewer.pageErrors) ||
      !same(ladder, LADDER.map(([, width, height]) => [width, height])) || ![initial, terminal].every(config =>
        config?.maxBufferLength === buffer && config.maxMaxBufferLength === maximum && config.liveSyncDuration === 8 &&
        config.autoLevelEnabled === true && config.enableWorker === true)) issues.push(`${role}: origin-only playback or ladder intent differs`);
  const media = viewer.chromeMediaDiagnostics, player = media?.players?.[0], current = player?.current;
  const pipeline = ["videoDecoder", "platformVideoDecoder", "renderer"].map(key => [key, current?.[key]]);
  const properties = Array.isArray(player?.events) ? player.events.filter(event => event?.kind === "properties").map(event => event.changes ?? {}) : [];
  const decoder = media?.status === "observed" && media.omittedPlayerNotifications === 0 && media.players?.length === 1 &&
    player.omittedEvents === 0 && current?.videoDecoder && typeof current.platformVideoDecoder === "boolean" && current.renderer &&
    pipeline.every(([key, value]) => properties.some(property => property[key] === value) && properties.every(property =>
      !Object.hasOwn(property, key) || property[key] === value)) ? Object.fromEntries(pipeline) : null;
  const exposure = readAppendedMedia(viewer, http, objects, start, cutoff);
  const native = nativeTail(viewer, cutoff), frames = readFrameCounts(viewer, start, cutoff);
  const q = viewer.observationQuality;
  const quality = view.quality !== "incomplete" && view.targetStatus !== "incomplete" && view.visibleThroughout !== null &&
    count(q?.nativeErrors) && typeof q.positiveAudio === "boolean" && typeof q.inViewportThroughout === "boolean" &&
    count(q.terminalDroppedFrames) && between(view.captureAfterCutoffMs, -10, 500);
  if (!native.valid || !frames.valid || !quality || !decoder || !exposure) issues.push(`${role}: incomplete decoder, frames, cutoff or appended-media evidence`);
  const strict = quality ? view.quality === "pass" && view.targetStatus === "pass" && view.visibleThroughout === true &&
    q.nativeErrors === 0 && q.positiveAudio && q.inViewportThroughout && q.terminalDroppedFrames === 0 : null;
  return { role, engine: viewer.engine, strict, decoder, native, frames, exposure, firstFrameMs: view.firstFrameMs,
    firstUhdMs: viewer.timeTo4kMs ?? null, sustainedUhdMs: viewer.timeToSustained4kMs ?? null, fourKShare: view.fourKShare,
    stalls: view.stalls, stalledMs: view.stalledMs, fatalErrors: view.fatalErrors, lag: view.lag };
}

function inspectRun(id, receipt, fixture, objects) {
  const [packager, setting] = id.split("-");
  const { source, environment, media, playbackPackager, plan, trials, summary } = receipt ?? {};
  const row = trials?.[0], issues = [];
  const identity = { commit: source?.commit, chromeSha256: environment?.chromeSha256, browserVersion: environment?.browserVersion,
    platform: environment?.platform, kernel: environment?.kernel, arch: environment?.arch, viewport: environment?.viewport };
  const started = Date.parse(receipt?.startedAt), finished = Date.parse(receipt?.finishedAt);
  if (receipt?.v !== 1 || receipt.kind !== "relayswarm-adaptive-chrome-cadence-trial" || !Number.isFinite(started) ||
      !Number.isFinite(finished) || started >= finished || source?.dirty !== false || !/^[a-f0-9]{40}$/u.test(identity.commit) ||
      !sha256(identity.chromeSha256) || environment?.browser !== "headless Chromium" || environment.platform !== "linux" ||
      ![identity.viewport?.width, identity.viewport?.height].every(value => count(value) && value > 0) ||
      ![identity.browserVersion, identity.kernel, identity.arch].every(value => typeof value === "string" && value.length > 0)) {
    issues.push("Missing exact clean runner, Linux host profile or Chrome provenance");
  }
  const fixtureSha256 = fixture?.fixtureSha256ByPackager?.[packager];
  if (!objects || playbackPackager?.name !== packager || playbackPackager.fixtureSha256 !== fixtureSha256 || media?.sha256 !== fixtureSha256 ||
      media.kind !== "live" || media.container !== "fmp4" || media.durationSeconds !== 318 || media.segmentSeconds !== 2 ||
      media.frameRate !== 30 || media.packager !== packager || media.packagerBinarySha256 !== fixture.tools?.[packager]?.sha256 ||
      media.encoderBinarySha256 !== fixture.tools?.ffmpeg?.sha256 || !same(media.objects, objects)) {
    issues.push("Fixture identity differs from shared preparation");
  }
  if (plan?.chromeCadence !== setting || environment?.adaptiveChromeCadence !== setting || plan.chromeCadenceTailMs !== TAIL_MS ||
      plan.repeats !== 1 || plan.sustained !== true || plan.adaptiveDelivery !== true || plan.observationMs !== WINDOW_MS ||
      plan.profile !== "equal-peer-egress" || !same(plan.engines, ["origin"]) || plan.packagerOrigin !== packager ||
      plan.warmAhead !== false || plan.originMedia !== "unpaced" || !ROLES.every(role => plan.targetLatencySeconds?.[role] === 8) ||
      !same(plan.audienceForwardBufferSeconds, [6, 6]) || !Array.isArray(trials) || trials.length !== 1 ||
      row?.trial !== 1 || row.engine !== "origin" || row.delaySeconds !== 0 || !empty(receipt.failures) || !empty(row.failures) ||
      summary?.execution?.ok !== true) issues.push("The fixed 300-second adaptive origin-only experiment was not completed");
  const argsByRole = Object.fromEntries(ROLES.map(role => [role, launchWitness(row?.egress, role, setting, identity)]));
  if (Object.values(argsByRole).some(args => args === null)) issues.push("Chrome launch switch or per-seat browser identity differs");
  const arm = row ? readLivePlaybackArm(row, WINDOW_MS, issues, "room") : null;
  const start = arm?.publication.publicationEpochMs, cutoff = arm?.cutoffEpochMs;
  const publication = row?.publication, primed = publication?.timeline?.[0];
  if (!arm?.publication.keptPace || !(started <= start && cutoff <= finished) || !readPeerEgress(row) ||
      row.egress.before.qdisc.qdiscReadFinishedEpochMs > start || publication.segmentMs !== 2000 || publication.totalSegments !== 159 ||
      primed.publishedSegments !== 8 || primed.firstSequence !== 7 || primed.lastSequence !== 14 || publication.publishedSegments >= 159) {
    issues.push("Missing serial advancing fixture or isolated origin-room evidence");
  }
  if (arm && (!between(row.startSpreadMs, 0, 250) || row.startSpreadMs !== Math.abs(row.viewers[0].startEpochMs - row.viewers[1].startEpochMs))) {
    issues.push("The two Start gestures are missing or farther than 250 ms apart");
  }
  const viewers = arm ? ROLES.map(role => inspectViewer(row.viewers.find(viewer => viewer.role === role),
    row.roomHttp.viewers.find(viewer => viewer.role === role), arm, objects, issues)) : [];
  return { id, packager, setting, fixtureSha256, started, finished, identity, argsByRole, arm, row, viewers, issues };
}

function expectedCadence(control, treatment) {
  if (!control?.valid || !treatment?.valid) return null;
  const rhythm = (cadence, rateRange, periodRange) => between(cadence.pullRateHz, ...rateRange) &&
    between(cadence.pullIntervals.p50Ms, ...periodRange) && between(cadence.deadlineWidths.p50Ms, ...periodRange);
  return rhythm(control.cadence, [27, 33], [31, 36]) && rhythm(treatment.cadence, [54, 66], [15, 19]);
}

function comparePair(stock, unthrottled, objects) {
  const comparablePublication = Boolean(stock.arm && unthrottled.arm && sameLivePublication(stock.arm.publication, unthrottled.arm.publication));
  const sizes = objects?.map(object => object[2]);
  const matched = stock.arm && unthrottled.arm && sizes ? compareMatchedMedia(stock.row.roomHttp, unthrottled.row.roomHttp, ROLES, sizes) : null;
  const measuredOrigin = matched?.status === "complete" &&
    compareMatchedMedia(unthrottled.row.roomHttp, stock.row.roomHttp, ROLES, sizes).status === "complete";
  const viewers = ROLES.map(role => {
    const a = stock.viewers.find(viewer => viewer.role === role), b = unthrottled.viewers.find(viewer => viewer.role === role);
    const commonUhd = a?.exposure?.appended.filter(([id, ranges]) => objects[id][0] === 1 &&
      b?.exposure?.appended.some(([other, intervals]) => id === other && same(ranges, intervals))).length ?? 0;
    const lag = a?.lag && b?.lag ? { p50DifferenceMs: b.lag.p50Ms - a.lag.p50Ms, p95DifferenceMs: b.lag.p95Ms - a.lag.p95Ms } : null;
    return { role, commonUhd, sameMedia: commonUhd > 0 && same(a.exposure, b.exposure),
      sameDecoder: Boolean(a?.decoder && same(a.decoder, b?.decoder)), lag, cadenceContrast: expectedCadence(a?.native, b?.native),
      stockDrops: a?.frames.inWindow ?? null, unthrottledDrops: b?.frames.inWindow ?? null,
      stockCutoffUncertainDrops: a?.frames.cutoffUncertain ?? null, unthrottledCutoffUncertainDrops: b?.frames.cutoffUncertain ?? null,
      stockTail: a?.frames.tail ?? null, unthrottledTail: b?.frames.tail ?? null };
  });
  const comparableLag = viewers.every(({ lag }) => lag && Object.values(lag).every(delta => Math.abs(delta) <= LAG_TOLERANCE_MS));
  const comparable = !stock.issues.length && !unthrottled.issues.length && comparablePublication && comparableLag && measuredOrigin === true &&
    viewers.every(viewer => viewer.sameMedia && viewer.sameDecoder);
  return { stock: stock.id, unthrottled: unthrottled.id, comparable, comparablePublication, comparableLag, measuredOrigin: measuredOrigin === true,
    roomOriginBodyDeltaBytes: stock.arm && unthrottled.arm ? unthrottled.arm.roomHttp.originBodyBytes - stock.arm.roomHttp.originBodyBytes : null,
    matchedOriginBodyDeltaBytes: matched?.matchedDeltaBytes ?? null, viewers };
}

function addDropDeltas(viewer, comparable) {
  const { stockDrops, unthrottledDrops, stockCutoffUncertainDrops, unthrottledCutoffUncertainDrops, stockTail, unthrottledTail } = viewer;
  const exact = comparable && stockCutoffUncertainDrops === 0 && unthrottledCutoffUncertainDrops === 0;
  return { ...viewer, unthrottledMinusStockDrops: exact ? unthrottledDrops - stockDrops : null,
    unthrottledMinusStockTailDropBounds: exact ? [unthrottledTail.dropsAtLeast - stockTail.dropsAtMost,
      unthrottledTail.dropsAtMost - stockTail.dropsAtLeast] : null };
}

function dropSummary(runs, setting) {
  const viewers = runs.filter(run => run.setting === setting).flatMap(run => run.viewers);
  const totals = field => viewers.length === 8 && viewers.every(viewer => count(viewer.frames[field]))
    ? sum(viewers.map(viewer => viewer.frames[field])) : null;
  const tail = viewers.length === 8 && viewers.every(viewer => viewer.frames.tail) ? {
    dropsAtLeast: sum(viewers.map(viewer => viewer.frames.tail.dropsAtLeast)),
    dropsAtMost: sum(viewers.map(viewer => viewer.frames.tail.dropsAtMost)),
  } : null;
  return { inWindow: totals("inWindow"), terminal: totals("terminal"), cutoffUncertain: totals("cutoffUncertain"), tail };
}

export function summarizeAdaptiveChromeCadence({ fixture, order, receipts = {} }) {
  const issues = [];
  if (!same(order, SCHEDULE)) issues.push("The declared counterbalanced execution order differs");
  const sharedFixture = validFixture(fixture);
  const catalogues = Object.fromEntries(PACKAGERS.map(packager => [packager, sharedFixture ? fixtureCatalogue(fixture, packager) : null]));
  if (Object.values(catalogues).some(catalogue => !catalogue)) issues.push("Invalid verified 320-second shared source preparation manifest");
  const runs = SCHEDULE.map(id => inspectRun(id, receipts?.[id], fixture, catalogues[id.split("-")[0]]));
  if (!runs.every((run, index) => !index || runs[index - 1].finished <= run.started)) issues.push("The arms were not captured in serial counterbalanced order");
  if (!runs.every(run => same(run.identity, runs[0].identity)) || new Set(runs.flatMap(run => run.viewers.map(viewer => viewer.engine))).size !== 1) {
    issues.push("Source, browser, Linux host profile or hls.js differs across runs");
  }
  const args = new Set(runs.flatMap(run => Object.values(run.argsByRole)));
  if (args.size !== 1 || args.has(null)) issues.push("Chrome command lines differ beyond the scoped feature change and temporary profile");
  const byId = new Map(runs.map(run => [run.id, run]));
  const pairs = PACKAGERS.flatMap(packager => [1, 2].map(repeat => ({ packager, repeat,
    ...comparePair(byId.get(`${packager}-stock-${repeat}`), byId.get(`${packager}-unthrottled-${repeat}`), catalogues[packager]) })));
  const comparable = !issues.length && pairs.every(pair => pair.comparable);
  const strictPlaybackBySetting = Object.fromEntries(SETTINGS.map(setting => {
    const viewers = runs.filter(run => run.setting === setting).flatMap(run => run.viewers);
    return [setting, viewers.some(viewer => viewer.strict === false) ? false :
      viewers.length === 8 && viewers.every(viewer => viewer.strict === true) ? true : null];
  }));
  const qualities = Object.values(strictPlaybackBySetting);
  const outputPairs = pairs.map(pair => ({ ...pair, viewers: pair.viewers.map(viewer => addDropDeltas(viewer, comparable)) }));
  const cadenceContrast = comparable ? outputPairs.every(pair => pair.viewers.every(viewer => viewer.cadenceContrast === true)) : null;
  const dropsBySetting = Object.fromEntries(SETTINGS.map(setting => [setting, dropSummary(runs, setting)]));
  const deltas = outputPairs.flatMap(pair => pair.viewers.map(viewer => viewer.unthrottledMinusStockDrops));
  const dropOutcome = deltas.includes(null) ? "unassessed" : dropsBySetting.stock.inWindow === 0 ? "no-stock-drops" :
    deltas.every(delta => delta === 0) ? "equal" : deltas.every(delta => delta <= 0) ? "reduced" :
    deltas.every(delta => delta >= 0) ? "increased" : "mixed";
  return { v: 1, kind: "relayswarm-adaptive-chrome-cadence-comparison", comparable, issues, cadenceContrast, dropOutcome,
    verifiedDropReduction: cadenceContrast === true && dropOutcome === "reduced",
    strictPlayback: qualities.includes(false) ? false : qualities.includes(null) ? null : true, strictPlaybackBySetting, dropsBySetting,
    comparison: { unthrottledMinusStockDrops: deltas.includes(null) ? null : sum(deltas) },
    scope: "Two seats, Linux headless Chrome, origin-only adaptive 300-second windows. Native compositor cadence is measured in the final 15 seconds. Full-window drop counts do not locate the cause of earlier drops.",
    runs: runs.map(({ arm, row, viewers, ...run }) => ({ ...run, roomOriginBodyBytes: arm?.roomHttp.originBodyBytes ?? null,
      viewers: viewers.map(({ exposure, ...viewer }) => ({ ...viewer, acceptedObjects: exposure?.acceptedIds.length ?? null,
        appendedObjects: exposure?.appended.length ?? null })) })), pairs: outputPairs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { "artifact-dir": { type: "string" } } });
  const directory = values["artifact-dir"];
  if (!directory) throw new Error("Expected --artifact-dir DIR");
  const readIssues = [], digests = {};
  async function read(name) {
    const file = `chrome-cadence-${name}.json`;
    try {
      const bytes = await readFile(join(directory, file));
      digests[file] = createHash("sha256").update(bytes).digest("hex");
      return JSON.parse(bytes);
    } catch {
      readIssues.push(`Could not read ${file}`);
      return undefined;
    }
  }
  const [fixture, order, ...arms] = await Promise.all(["fixture", "order", ...SCHEDULE].map(read));
  const receipts = Object.fromEntries(SCHEDULE.map((id, index) => [id, arms[index]]));
  const report = summarizeAdaptiveChromeCadence({ fixture, order, receipts });
  console.log(JSON.stringify({ ...report, issues: [...readIssues.sort(), ...report.issues],
    sha256: Object.fromEntries(Object.entries(digests).sort()) }, null, 2));
  process.exitCode = report.comparable && !readIssues.length ? 0 : 1;
}
