import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { summarizeLiveAudienceDelay } from "./live-audience-delay-report.mjs";
import { fixtureDigest } from "./support/prepare-live-boundary-packagers.mjs";

const PACKAGERS = ["sapflow", "ffmpeg"];
const LADDER = [["hd", 1280, 720], ["uhd", 3840, 2160]];
const RESOLUTIONS = LADDER.map(([, width, height]) => [width, height]);
const TOOLS = ["sapflow", "rtmp-publish", "ffmpeg", "ffprobe"];
const OBSERVATION_MS = 30_000;
const sha256 = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const positiveInteger = value => count(value) && value > 0;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function fixtureCatalogue(fixture, packager) {
  const renditions = fixture.publications?.[packager];
  if (!Array.isArray(renditions) || renditions.length !== LADDER.length) return null;
  const objects = [];
  for (const [level, [name]] of LADDER.entries()) {
    const { segments, initFile, initBytes, initSha256, playlistSha256 } = renditions[level] ?? {};
    const source = fixture.inputs?.[level]?.keyframes;
    if (renditions[level]?.name !== name || typeof initFile !== "string" || !initFile.length ||
        !positiveInteger(initBytes) || !sha256(initSha256) || !sha256(playlistSha256) ||
        !Array.isArray(segments) || segments.length !== fixture.snapshotSegments || !segments.every((segment, index) =>
          segment?.sequence === fixture.firstSequence + index && positiveInteger(segment.bytes) &&
          typeof segment.name === "string" && segment.name.length > 0 && sha256(segment.sha256) &&
          sha256(segment.keyframeSha256) && segment.keyframeSha256 === source?.[index]?.sha256)) return null;
    objects.push([level, null, initBytes], ...segments.map(segment => [level, segment.sequence, segment.bytes]));
  }
  return sha256(fixture.masterSha256) && fixtureDigest(fixture.masterSha256, renditions) === fixture.fixtureSha256ByPackager?.[packager]
    ? objects : null;
}

function playbackWitness(viewer, row) {
  const { initial, terminal, mounts, dropped, loads, ladder } = viewer.acquisitionHorizon ?? {};
  const audience = viewer.role === "audience";
  const target = audience ? 8 + row.delaySeconds : 8;
  const [buffer, maxBuffer] = audience ? [6, 6] : [20, 30];
  const configuration = [initial, terminal].every(config => config?.maxBufferLength === buffer &&
    config.maxMaxBufferLength === maxBuffer && config.liveSyncDuration === target &&
    config.autoLevelEnabled === true && config.enableWorker === true);
  const validLoads = Array.isArray(loads) && loads.length > 0 && loads.length <= 96 && loads.every((load, index) =>
    Number.isFinite(load?.atEpochMs) && load.atEpochMs >= (index ? loads[index - 1].atEpochMs : row.publication?.publicationEpochMs) &&
    load.atEpochMs <= row.cutoffEpochMs && count(load.sequence) && [0, 1].includes(load.level) && load.discontinuity === 0 &&
    load.autoLevelEnabled === true);
  const valid = configuration && same(ladder, RESOLUTIONS) &&
    mounts === 1 && dropped === 0 && validLoads;
  return { role: viewer.role, target, valid,
    loadsByRendition: validLoads ? LADDER.map(([name], level) => ({ name, requests: loads.filter(load => load.level === level).length })) : null };
}

function observationStatus(viewer, start, cutoff) {
  const { lastFrameEpochMs, lastDroppedFrames, terminalDroppedFrames, cutoffUncertainDrops,
    positiveAudio, inViewportThroughout, nativeErrors } = viewer.observationQuality ?? {};
  if (viewer.droppedFrames > 0 || viewer.stalls > 0 || viewer.fatalErrors > 0 || viewer.stalledMs > 0 || nativeErrors > 0 ||
      positiveAudio === false || inViewportThroughout === false || viewer.visibleThroughout === false) return "fail";
  const witnessed = Number.isFinite(lastFrameEpochMs) && Number.isFinite(start) && lastFrameEpochMs >= start && lastFrameEpochMs <= cutoff &&
    lastDroppedFrames === 0 && viewer.droppedFrames === 0 && terminalDroppedFrames === 0 && cutoffUncertainDrops === 0 &&
    nativeErrors === 0 && viewer.fatalErrors === 0 && positiveAudio === true && inViewportThroughout === true && viewer.visibleThroughout === true;
  return witnessed ? "pass" : "incomplete";
}

function inspectPackager(packager, receipt, fixture) {
  const { plan, media, playbackPackager, environment, source, trials } = receipt ?? {};
  const issues = [];
  const identity = { commit: source?.commit, browserVersion: environment?.browserVersion, chromeSha256: environment?.chromeSha256,
    platform: environment?.platform, kernel: environment?.kernel, arch: environment?.arch };
  if (receipt?.kind !== "relayswarm-live-audience-delay" || receipt.v !== 2 || !Number.isFinite(Date.parse(receipt.finishedAt)) ||
      source?.dirty !== false || !/^[a-f0-9]{40}$/u.test(source.commit) || environment?.browser !== "headless Chromium" ||
      typeof identity.browserVersion !== "string" || !identity.browserVersion || !sha256(identity.chromeSha256) ||
      ![identity.platform, identity.kernel, identity.arch].every(value => typeof value === "string" && value.length > 0)) {
    issues.push("Missing exact clean runner and Chrome provenance");
  }
  const fixtureSha256 = fixture.fixtureSha256ByPackager?.[packager];
  const catalogue = fixtureCatalogue(fixture, packager);
  if (!sha256(fixtureSha256) || playbackPackager?.name !== packager || playbackPackager.fixtureSha256 !== fixtureSha256 ||
      media?.sha256 !== fixtureSha256 || media.kind !== "live" || media.container !== "fmp4" || media.segmentSeconds !== 2 ||
      media.packager !== packager || media.packagerBinarySha256 !== fixture.tools?.[packager]?.sha256 ||
      media.encoderBinarySha256 !== fixture.tools?.ffmpeg?.sha256 ||
      !catalogue || !same(media.objects, catalogue)) issues.push("Packager fixture or ordered media catalogue does not match preparation");

  const fixedPlan = plan?.profile === "loopback" && Number.isSafeInteger(plan.repeats) && plan.repeats >= 2 &&
    plan.observationMs === OBSERVATION_MS && plan.warmAhead === false && plan.originMedia === "unpaced" &&
    plan.targetLatencySeconds?.donor === 8 && same(plan.targetLatencySeconds?.audience, [8, 11]) &&
    same(plan.audienceForwardBufferSeconds, [6, 6]) && plan.donorUploadBytesPerSecond === 1_250_000 && plan.packagerOrigin === packager;
  if (!fixedPlan) issues.push("The fixed 8s/11s paired plan is missing or differs");
  const arms = (Array.isArray(trials) ? trials : []).map((row, index) => {
    const viewers = (Array.isArray(row?.viewers) ? row.viewers : []).filter(Boolean);
    const adaptive = viewers.map(viewer => playbackWitness(viewer, row));
    const trial = Math.floor(index / 2) + 1;
    const delaySeconds = (index % 2 === (trial % 2 ? 0 : 1)) ? 0 : 3;
    const start = row?.publication?.publicationEpochMs;
    if (row?.trial !== trial || row.delaySeconds !== delaySeconds || !Number.isFinite(start) ||
        row.cutoffEpochMs - start !== OBSERVATION_MS || (index > 0 && !(start >= trials[index - 1]?.cutoffEpochMs))) {
      issues.push(`Arm ${index + 1} is missing or out of serial reversed order`);
    }
    if (adaptive.length !== 2 || !["donor", "audience"].every(role => adaptive.some(witness => witness.role === role && witness.valid))) {
      issues.push(`Arm ${index + 1} lacks stock adaptive playback and buffer geometry evidence`);
    }
    const httpViewers = row?.roomHttp?.viewers;
    if (Array.isArray(httpViewers) && httpViewers.some(viewer => {
      const accepted = viewer?.matchedMedia?.accepted;
      return Array.isArray(accepted) && accepted.some(entry => catalogue?.[entry?.[0]]?.[1] === null);
    })) {
      issues.push(`Arm ${index + 1} credits a media initialization object as accepted playback`);
    }
    return { trial: row?.trial, delaySeconds: row?.delaySeconds, publicationEpochMs: start, cutoffEpochMs: row?.cutoffEpochMs,
      failures: row?.failures ?? null, adaptive, viewers: viewers.map(viewer => {
        const { role, fourKWindow, stalls, stalledMs, droppedFrames, fatalErrors, observationQuality } = viewer;
        return { role, fourKWindow, stalls, stalledMs, droppedFrames, fatalErrors, observationQuality,
          observationStatus: observationStatus(viewer, start, row.cutoffEpochMs) };
      }) };
  });

  let scored = null;
  try {
    if (fixedPlan) scored = summarizeLiveAudienceDelay(receipt);
  } catch {
    issues.push("The raw receipt could not be scored");
  }
  const comparison = scored?.comparison;
  const comparable = issues.length === 0 && scored?.execution.ok === true && comparison.exposure.status === "pass" &&
    comparison.lag.status === "pass" && ["pass", "fail"].includes(comparison.matchedMedia.status);
  const strictPlayback = scored?.execution.ok === true && comparison.quality.status === "pass" &&
    arms.every(arm => arm.viewers.every(viewer => viewer.observationStatus === "pass"));
  const verifiedOriginReduction = comparable && ["sharing", "originHttp", "matchedMedia"].every(gate => comparison[gate].status === "pass");
  return { fixtureSha256, identity, repeats: plan?.repeats, issues, comparable, strictPlayback, verifiedOriginReduction, arms, scored };
}

export function summarizeSapflowAdaptiveDelay(fixture, receipts) {
  fixture ??= {};
  const inputs = fixture.inputs;
  const sharedFixture = fixture.version === 1 && fixture.profile === "adaptive-audience" && fixture.segmentSeconds === 2 &&
    count(fixture.firstSequence) &&
    positiveInteger(fixture.snapshotSegments) && fixture.snapshotSegments > 8 + OBSERVATION_MS / 2000 &&
    sha256(fixture.masterSha256) && TOOLS.every(tool => sha256(fixture.tools?.[tool]?.sha256)) &&
    Array.isArray(inputs) && inputs.length === LADDER.length && LADDER.every(([name, width, height], index) =>
      inputs[index]?.name === name && inputs[index].width === width && inputs[index].height === height && sha256(inputs[index].sha256) &&
      sha256(inputs[index].audioSha256)) && inputs[0].audioSha256 === inputs[1].audioSha256;
  const packagers = Object.fromEntries(PACKAGERS.map(name => [name, inspectPackager(name, receipts?.[name], fixture)]));
  const { sapflow, ffmpeg } = packagers;
  const sameRunner = same(sapflow.identity, ffmpeg.identity) && sapflow.repeats === ffmpeg.repeats;
  const separateWindows = sapflow.arms.at(-1)?.cutoffEpochMs <= ffmpeg.arms[0]?.publicationEpochMs ||
    ffmpeg.arms.at(-1)?.cutoffEpochMs <= sapflow.arms[0]?.publicationEpochMs;
  const comparable = sharedFixture && sameRunner && separateWindows && sapflow.comparable && ffmpeg.comparable;
  const strictPlayback = sapflow.strictPlayback && ffmpeg.strictPlayback;
  const verifiedOriginReduction = comparable && sapflow.verifiedOriginReduction && ffmpeg.verifiedOriginReduction;
  return { version: 1, kind: "relayswarm-sapflow-adaptive-delay", comparable, strictPlayback, verifiedOriginReduction,
    ok: comparable && strictPlayback && verifiedOriginReduction, sharedFixture, sameRunner, separateWindows, packagers,
    scope: "Loopback adaptive playback with matched +3s audience targets within each packager. Whole-room origin HTTP response bodies, matched accepted media bodies and verified peer bytes are separate. Wire totals and provider cost are unassessed." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (files.length !== 3) throw new Error("Expected the preparation manifest, Sapflow delay receipt and FFmpeg delay receipt");
  const names = ["fixture", ...PACKAGERS];
  const reads = await Promise.allSettled(files.map(async path => JSON.parse(await readFile(path, "utf8"))));
  const inputs = Object.fromEntries(reads.map((read, index) => [names[index], read.value]));
  const report = summarizeSapflowAdaptiveDelay(inputs.fixture, inputs);
  const readFailures = reads.flatMap((read, index) => read.status === "rejected" ?
    [{ input: names[index], reason: read.reason.code ?? read.reason.name }] : []);
  console.log(JSON.stringify({ ...report, readFailures }, null, 2));
  if (!report.ok) process.exitCode = 1;
}
