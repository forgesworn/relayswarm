#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, errors } from "playwright-core";
import { startDemoServer } from "../demo/server.mjs";
import { readLivePlaybackArm, summarizeLiveAudienceDelay } from "./live-audience-delay-report.mjs";
import { AUDIENCE_HORIZON_ARMS, summarizeLiveAudienceHorizon } from "./live-audience-horizon-report.mjs";
import {
  LIVE_ENGINES, SUSTAINED_LIVE_ENGINES, SUSTAINED_LIVE_MAX_REPEATS, SUSTAINED_LIVE_WINDOW_MS,
  readPeerEgress, summarizeLiveEngineComparison,
} from "./live-engine-comparison-report.mjs";
import { createPlaybackQualificationFixture, SUSTAINED_FIXTURE_SECONDS } from "./playback-qualification-fixture.mjs";
import { projectAcceptedMedia } from "./playback-qualification-media.mjs";
import {
  evaluatePairedPlaybackGates, hasUsableVideoVisibility, MIN_PAIRED_REPETITIONS, PLAYBACK_MODES as MODES, summarizePlaybackQualification,
} from "./playback-qualification-report.mjs";
import { liveDisableFeaturesSwitch, observeLiveCadenceLaunch } from "./support/chrome-video-cadence.mjs";
import { createPacedPlaybackFixture } from "./support/paced-playback-fixture.mjs";
import { inspectAdaptivePeerRepair } from "./sapflow-adaptive-repair-report.mjs";
import { attributeFrameDropSegments, installLiveAudienceHorizon } from "./support/live-audience-horizon-probe.mjs";
import { installPlaybackFrameDrops } from "./support/playback-frame-drops.mjs";
import { startPlaybackHostCpu } from "./support/playback-host-cpu.mjs";
import { isOriginMediaBody, measureHttp } from "./support/playback-http-body.mjs";
import { playbackBurstTraceMarker, startPlaybackNativeBurstTrace, startPlaybackNativeCadenceTrace }
  from "./support/playback-native-media-trace.mjs";
import { installPlaybackStartupTiming } from "./support/playback-startup-timing.mjs";
import { buildNovageControl, fenceComparisonNetwork } from "./support/novage/comparison.mjs";
import { startNovageTracker } from "./support/novage/tracker.mjs";

const REGIMES = [
  { id: "cold", roles: ["viewer"], healthyStart: true, sharingRoles: [] },
  { id: "delayed-first-read", roles: ["viewer"], healthyStart: false, sharingRoles: [] },
  { id: "simultaneous", roles: ["leader", "joiner"], healthyStart: true, sharingRoles: ["leader", "joiner"] },
  { id: "ahead-seeder", roles: ["leader", "joiner"], healthyStart: true, sharingRoles: ["leader", "joiner"] },
];
const SUSTAINED_4K_MS = 2000;
const SIMULTANEOUS_START_MS = 250;
const STARTUP_ADMISSION_HOLD_MS = 3500;
const UHD_FINAL_FRAME_GRACE_MS = 100;
const CHROME_CADENCE_TAIL_MS = 15_000;
const CHROME_CADENCE_TRACE_LEAD_MS = 3_000;
const stockLiveFeatureSwitch = liveDisableFeaturesSwitch("stock");
const VIEWPORT = { width: 1280, height: 1440 };
const ORIGIN_MEDIA_PACING = { path: "/media/:rendition/segment-*.ts", latencyMs: 60, downloadBytesPerSecond: 8_000_000 };
const browserArgs = [
  "--autoplay-policy=no-user-gesture-required", stockLiveFeatureSwitch,
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
];
const { values } = parseArgs({ options: {
  chrome: { type: "string", default: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  ffmpeg: { type: "string" },
  headed: { type: "boolean", default: false },
  repeats: { type: "string", default: "3" },
  "warm-ahead": { type: "string", default: "on" },
  "origin-media": { type: "string", default: "unpaced" },
  regime: { type: "string", multiple: true },
  "require-paired-gates": { type: "string" },
  "min-4k-share": { type: "string" },
  "observation-ms": { type: "string", default: "10000" },
  "live-audience-delay": { type: "boolean", default: false },
  "adaptive-packager-fixture": { type: "string" },
  "adaptive-packager": { type: "string" },
  "adaptive-measured-probe": { type: "string" },
  "adaptive-peer-repair": { type: "string" },
  "adaptive-startup-probe": { type: "string" },
  "adaptive-chrome-cadence": { type: "string" },
  "adaptive-chrome-display": { type: "string" },
  "adaptive-chrome-burst": { type: "string" },
  "live-audience-horizon": { type: "boolean", default: false },
  "live-engine-comparison": { type: "boolean", default: false },
  "sustained-live-comparison": { type: "boolean", default: false },
  "equal-peer-egress": { type: "boolean", default: false },
  "frame-drop-diagnostics": { type: "boolean", default: false },
  "software-decoder-threads": { type: "string" },
  "startup-diagnostics": { type: "boolean", default: false },
  "first-read-delay-ms": { type: "string", default: "6000" },
  "seeder-lead-ms": { type: "string", default: "3500" },
  "startup-timeout-ms": { type: "string", default: "25000" },
  resultsDir: { type: "string" },
} });
function integer(name, min, max) {
  const value = Number(values[name]);
  assert.ok(Number.isSafeInteger(value) && value >= min && value <= max, "Invalid --" + name);
  return value;
}

const repeats = integer("repeats", 1, 100);
const pairedCandidate = values["require-paired-gates"];
if (pairedCandidate !== undefined) {
  assert.ok(MODES.slice(1).includes(pairedCandidate), "--require-paired-gates expects peer-first-steady-off or peer-first-steady-on.");
  assert.ok(repeats >= MIN_PAIRED_REPETITIONS, `--require-paired-gates requires --repeats ${MIN_PAIRED_REPETITIONS} or more.`);
}
const min4kShare = values["min-4k-share"] === undefined ? undefined : Number(values["min-4k-share"]);
if (min4kShare !== undefined) {
  assert.ok(pairedCandidate !== undefined, "--min-4k-share requires --require-paired-gates.");
  assert.ok(Number.isFinite(min4kShare) && min4kShare > 0 && min4kShare <= 1, "--min-4k-share must be greater than 0 and at most 1.");
}
const sustained = values["sustained-live-comparison"];
const liveComparisonWindowMs = sustained ? SUSTAINED_LIVE_WINDOW_MS : 30_000;
const observationMs = integer("observation-ms", 4000, liveComparisonWindowMs);
const liveAudienceDelay = values["live-audience-delay"];
const liveAudienceHorizon = values["live-audience-horizon"];
const liveEngineComparison = values["live-engine-comparison"];
const adaptivePackager = values["adaptive-packager"];
const adaptiveFixture = values["adaptive-packager-fixture"];
const adaptiveDelivery = liveEngineComparison && adaptivePackager !== undefined;
const sustainedAdaptive = sustained && adaptiveDelivery;
const measuredAdaptiveProbe = values["adaptive-measured-probe"];
const equalPeerEgress = values["equal-peer-egress"];
const frameDropDiagnostics = values["frame-drop-diagnostics"];
const adaptiveFrameDiagnostics = adaptiveDelivery && frameDropDiagnostics;
const decoderThreadsArg = values["software-decoder-threads"];
const decoderThreadTrial = decoderThreadsArg !== undefined;
const startupProbe = values["adaptive-startup-probe"];
const startupProbeTrial = startupProbe !== undefined;
const chromeCadence = values["adaptive-chrome-cadence"];
const chromeCadenceTrial = chromeCadence !== undefined;
const chromeDisplayMode = values["adaptive-chrome-display"];
const chromeBurstRole = values["adaptive-chrome-burst"];
const chromeBurstTrial = chromeBurstRole !== undefined;
const chromeTimingTrial = chromeCadenceTrial || chromeBurstTrial;
const singleAdaptiveOriginTrial = decoderThreadTrial || startupProbeTrial || chromeTimingTrial;
const peerRepair = values["adaptive-peer-repair"];
const peerRepairTrial = peerRepair !== undefined;
const PEER_REPAIR_SEQUENCE = 15;
assert.ok(!decoderThreadTrial || /^(?:auto|[1-9]|1[0-6])$/u.test(decoderThreadsArg),
  "--software-decoder-threads expects auto or an integer from 1 to 16.");
assert.ok(!startupProbeTrial || ["stock", "measured"].includes(startupProbe),
  "--adaptive-startup-probe expects stock or measured.");
assert.ok([decoderThreadTrial, startupProbeTrial, chromeCadenceTrial, chromeBurstTrial, peerRepairTrial].filter(Boolean).length <= 1,
  "Choose one single-room adaptive trial.");
const softwareDecoderThreads = decoderThreadsArg === undefined || decoderThreadsArg === "auto" ? decoderThreadsArg : Number(decoderThreadsArg);
const startupDiagnostics = values["startup-diagnostics"];
assert.ok((adaptivePackager === undefined && adaptiveFixture === undefined) ||
  ((liveAudienceDelay || adaptiveDelivery) && Boolean(adaptiveFixture) && ["sapflow", "ffmpeg"].includes(adaptivePackager) &&
    values.ffmpeg === undefined && (!frameDropDiagnostics || adaptiveDelivery)),
  "Choose one adaptive packager and its fixture with a live delay or engine comparison.");
assert.ok(!decoderThreadTrial || (adaptiveFrameDiagnostics && equalPeerEgress && repeats === 1 && measuredAdaptiveProbe === undefined),
  "A software decoder thread trial requires one calibrated adaptive origin room with frame-drop diagnostics.");
assert.ok(!startupProbeTrial || (adaptiveFrameDiagnostics && equalPeerEgress && repeats === 1 && measuredAdaptiveProbe === undefined),
  "An adaptive startup probe trial requires one calibrated adaptive origin room with frame-drop diagnostics.");
assert.ok(!chromeCadenceTrial || ["stock", "unthrottled"].includes(chromeCadence), "--adaptive-chrome-cadence expects stock or unthrottled.");
assert.ok(chromeDisplayMode === undefined || (["headless", "headed"].includes(chromeDisplayMode) && chromeCadence === "stock"),
  "--adaptive-chrome-display expects headless or headed with --adaptive-chrome-cadence stock.");
assert.ok(!chromeBurstTrial || ["donor", "audience"].includes(chromeBurstRole), "--adaptive-chrome-burst expects donor or audience.");
assert.ok(!chromeTimingTrial || (sustained && adaptiveFrameDiagnostics && equalPeerEgress && repeats === 1 && measuredAdaptiveProbe === undefined),
  "Chrome frame timing requires one sustained calibrated adaptive origin room with frame-drop diagnostics.");
assert.ok(!peerRepairTrial || (["control", "refuse"].includes(peerRepair) && adaptiveDelivery && equalPeerEgress && repeats === 1 &&
  measuredAdaptiveProbe === "bounded" && !singleAdaptiveOriginTrial),
  "An adaptive peer repair trial requires one calibrated bounded RelaySwarm room and control or refuse.");
assert.ok(!adaptiveDelivery || (equalPeerEgress && (singleAdaptiveOriginTrial || peerRepairTrial || repeats === 2) && !startupDiagnostics),
  "Adaptive packager delivery requires two calibrated engine pairs outside single-room trials.");
assert.ok(!sustainedAdaptive || chromeTimingTrial || (repeats === 2 && frameDropDiagnostics && ["off", "bounded", "measured"].includes(measuredAdaptiveProbe)),
  "Sustained adaptive delivery requires two engine pairs with frame-drop diagnostics and the off, bounded or measured setting.");
assert.ok(measuredAdaptiveProbe === undefined || adaptiveDelivery && ["off", "on", "bounded", "measured"].includes(measuredAdaptiveProbe),
  "An adaptive measured probe setting requires off, on, bounded or measured in the calibrated adaptive delivery comparison.");
const liveBaselineSeconds = 8;
const engineDelaySeconds = adaptiveDelivery ? 0 : 3;
const comparisonEngines = singleAdaptiveOriginTrial ? ["origin"] : peerRepairTrial ? ["relayswarm"] :
  sustained || adaptiveDelivery ? SUSTAINED_LIVE_ENGINES : LIVE_ENGINES;
assert.ok([liveAudienceDelay, liveAudienceHorizon, liveEngineComparison].filter(Boolean).length <= 1, "Select one live measurement.");
assert.ok(!startupDiagnostics || liveEngineComparison, "Startup diagnostics requires the live engine comparison.");
assert.ok(!sustained || (liveEngineComparison && equalPeerEgress && repeats <= SUSTAINED_LIVE_MAX_REPEATS && !startupDiagnostics),
  "Sustained live comparison requires one or two calibrated live engine repetitions without startup diagnostics.");
assert.ok(!equalPeerEgress || ((liveEngineComparison || liveAudienceHorizon) && platform() === "linux"),
  "Equal peer egress requires a trusted Linux live engine or audience horizon comparison.");
if (liveAudienceHorizon) {
  assert.ok(equalPeerEgress && repeats >= 2 && !frameDropDiagnostics && observationMs === 30000 &&
    values["warm-ahead"] === "off" && values["origin-media"] === "unpaced" && !values.headed && !values.regime && pairedCandidate === undefined,
    "Live audience horizon requires calibrated peer egress, two or more repetitions, a 30-second window, stock headless playback and warm-ahead off.");
}
if (liveAudienceDelay) {
  assert.ok(repeats >= 2 && observationMs === 30000 && values["warm-ahead"] === "off" &&
    values["origin-media"] === "unpaced" && !values.headed && !values.regime && pairedCandidate === undefined,
    "Live audience delay requires two or more repetitions, a 30-second window, headless Chrome, warm-ahead off and unpaced origin.");
}
if (liveEngineComparison) {
  assert.ok(observationMs === liveComparisonWindowMs && values["warm-ahead"] === "off" &&
    values["origin-media"] === "unpaced" && !values.headed && !values.regime && pairedCandidate === undefined,
    `Live engine comparison requires a ${liveComparisonWindowMs / 1000}-second window, headless Chrome, warm-ahead off and unpaced origin.`);
}
const firstReadDelayMs = integer("first-read-delay-ms", 1, 9000);
const seederLeadMs = integer("seeder-lead-ms", 1000, observationMs - 500);
const startupTimeoutMs = integer("startup-timeout-ms", 5000, 90000);
assert.ok(["on", "off", "both"].includes(values["warm-ahead"]), "Invalid --warm-ahead (expected on, off or both).");
const warmAheadProfiles = values["warm-ahead"] === "both" ? [true, false] : [values["warm-ahead"] === "on"];
assert.ok(["unpaced", "paced", "both"].includes(values["origin-media"]), "Invalid --origin-media (expected unpaced, paced or both).");
const originMediaProfiles = values["origin-media"] === "both" ? ["unpaced", "paced"] : [values["origin-media"]];
assert.ok(startupTimeoutMs > firstReadDelayMs, "Startup timeout must exceed the injected delay.");
assert.ok(values.regime?.every(id => REGIMES.some(regime => regime.id === id)) ?? true, "Unknown playback regime.");
const requestedRegimes = values.regime ?? (values.headed ? ["cold"] : null);
const regimes = REGIMES.filter(regime => !requestedRegimes || requestedRegimes.includes(regime.id));
if (pairedCandidate !== undefined) {
  assert.ok(!values.headed && regimes.length === REGIMES.length, "--require-paired-gates requires the full set of playback regimes in headless Chrome.");
}
assert.ok(!values.headed || regimes.every(regime => regime.roles.length === 1), "Headed Chrome is a single-viewer control. Select cold or delayed-first-read.");
const plan = { profile: "loopback", repeats, regimes, observationMs, firstReadDelayMs, seederLeadMs, startupTimeoutMs,
  ...(min4kShare === undefined ? {} : { min4kShare }) };
const repo = fileURLToPath(new URL("../", import.meta.url));
const git = args => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const receiptBase = {
  v: 5,
  kind: "relayswarm-playback-qualification",
  startedAt: new Date().toISOString(),
  source: { commit: git(["rev-parse", "HEAD"]), dirty: Boolean(git(["status", "--porcelain"])) },
  environment: { platform: platform(), kernel: release(), arch: arch(),
    browser: `${values.headed || chromeDisplayMode === "headed" ? "headed" : "headless"} Chromium`, viewport: VIEWPORT,
    topology: "single host, loopback origin and Nostr relay, no configured TURN",
    isolation: "new demo server, browser context and media cache per mode; same fixture and browser across modes",
    accounting: "CDP media response bodies include bytes observed on unfinished requests. Room capture samples all roles before teardown, after the last observation. Excludes headers, signalling and TURN.",
    mediaTiming: "frame submission callback timestamps; 4K share uses the requested fixed media-time window from the first frame",
    videoVisibility: "Video viewport intersection and document visibility sampled at Start and capture; frame drops are Chromium pipeline counters.",
    ...(frameDropDiagnostics && { frameDropDiagnostics: "Bounded detailed brackets and, on fixed windows, one-second counts of all observed drop-counter increases. The terminal counter can include changes after the last in-window frame callback." }),
    ...(adaptiveFrameDiagnostics && {
      chromeMediaDiagnostics: "CDP Media properties and errors through viewer capture. Event times are receipt times in Node. Chromium's platform decoder flags identify the reported pipeline path.",
      hostCpuPressure: "System-wide Linux CPU pressure sampled during the room window. Cumulative microseconds report waiting for CPU time and do not identify a process.",
    }),
    ...(decoderThreadTrial && { softwareDecoderThreads }),
    ...((singleAdaptiveOriginTrial || sustainedAdaptive) && {
      frameCadence: "In-window frame callback samples of Chromium's native decoded and dropped counters, submitted frames and media time. These counters do not measure individual decoder deadlines." }),
    playback: "automatic rendition selection on an encoded synthetic VOD ladder" },
};

function installFrameProbe({ sustained4kMs, observationMs, live, diagnoseDrops, strictLiveWindow, recordFrameCadence }) {
  // Record when the real Start control becomes actionable, before the harness
  // sets playback options or asks Chromium to expose loopback ICE candidates.
  const readyObserver = new MutationObserver(() => {
    if (document.getElementById("start")?.disabled !== false || !window.relaySwarmDemo?.ready()) return;
    const navigationToReadyMs = performance.now();
    const client = performance.getEntriesByName(new URL("/client.js", location.href).href, "resource").at(-1);
    window.playbackQualificationNavigation = { navigationToReadyMs, clientResponseEndMs: client?.responseEnd ?? null,
      clientEncodedBodyBytes: client?.encodedBodySize ?? null, clientDecodedBodyBytes: client?.decodedBodySize ?? null };
    readyObserver.disconnect();
  });
  readyObserver.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });

  function viewportIntersection(rect, { width, height }) {
    const overlapWidth = Math.max(0, Math.min(width, rect.right) - Math.max(0, rect.left));
    const overlapHeight = Math.max(0, Math.min(height, rect.bottom) - Math.max(0, rect.top));
    return rect.width > 0 && rect.height > 0 ? overlapWidth * overlapHeight / (rect.width * rect.height) : 0;
  }
  function sampleVisibility(video, startControl) {
    const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
    const rect = video.getBoundingClientRect();
    return { documentState: document.visibilityState, documentHasFocus: document.hasFocus(), viewport, scrollY: window.scrollY,
      videoRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      videoCssVisible: getComputedStyle(video).visibility === "visible", videoIntersection: viewportIntersection(rect, viewport),
      ...(startControl ? { startIntersection: viewportIntersection(startControl.getBoundingClientRect(), viewport) } : {}) };
  }
  window.addEventListener("click", event => {
    const startControl = event.target.closest?.("#start");
    if (!startControl || window.playbackQualification) return;
    const video = document.querySelector("video");
    const start = performance.now();
    const startEpochMs = performance.timeOrigin + start;
    const visibilityAtClick = sampleVisibility(video, startControl);
    const bounds = live ? window.playbackQualificationBounds : null;
    const strict = strictLiveWindow && bounds;
    const cutoff = strict ? bounds.cutoffEpochMs - performance.timeOrigin : Infinity;
    const dropWitness = diagnoseDrops ? window.createPlaybackFrameDrops?.(video, startEpochMs, bounds?.cutoffEpochMs) : null;
    const cadenceSamples = strict && recordFrameCadence ? [] : null;
    let lastCadenceBucket = -1, lastCadenceMetadata = null;
    let lastCadenceEpochMs, lastNativeDecodedFrames, lastCadenceDroppedFrames;
    const cadenceSample = () => {
      const { mediaTime, width, height, presentedFrames } = lastCadenceMetadata;
      return { atEpochMs: lastCadenceEpochMs, mediaTime, width, height, presentedFrames,
        nativeDecodedFrames: lastNativeDecodedFrames, droppedFrames: lastCadenceDroppedFrames };
    };
    const liveLagSamples = [];
    let visibleThroughout = document.visibilityState === "visible";
    let inViewportThroughout = visibilityAtClick.videoIntersection >= 0.99;
    let lastFrameEpochMs = null, lastDroppedFrames = null, positiveAudio = false, dropCounterReset = false, nativeErrors = 0;
    if (strict) {
      const intersect = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.time <= cutoff && entry.intersectionRatio < 0.99)) inViewportThroughout = false;
      }, { threshold: [0.99] });
      intersect.observe(video);
      video.addEventListener("error", () => { if (performance.now() <= cutoff) nativeErrors++; });
    }
    let previousFrameEpochMs = null, liveFourKMs = 0, lastLagEpochMs = -Infinity, targetLatencyMs = null;
    if (bounds) document.addEventListener("visibilitychange", () => {
      if (performance.timeOrigin + performance.now() <= bounds.cutoffEpochMs && document.visibilityState !== "visible") {
        visibleThroughout = false;
      }
    });
    let firstFrame = null, firstFrameEpochMs = null, timeTo4kMs = null, timeToSustained4kMs = null;
    let previousMediaTime = null, previous4k = false, fourKRunMs = 0, fourKMediaMs = 0, elapsedMediaMs = 0;
    // Score in whole microseconds so the same media interval has the same weight in every arm.
    const observationUs = observationMs * 1000;
    let observedUs = 0, observed4kUs = 0;
    let waitingSince = null, stalledMs = 0, stalls = 0, presentedFrames = 0;
    video.addEventListener("waiting", () => {
      const now = performance.now();
      if (firstFrame && !video.seeking && !video.paused && waitingSince === null && now <= cutoff) {
        waitingSince = now;
        stalls++;
      }
    });
    window.playbackQualification = {
      snapshot() {
        const current = performance.now();
        const quality = video.getVideoPlaybackQuality();
        return { startEpochMs, firstFrame, firstFrameMs: firstFrame?.atMs ?? null, timeTo4kMs, timeToSustained4kMs,
          elapsedSinceFirstFrameMs: firstFrame ? current - start - firstFrame.atMs : null,
          stalledMs: stalledMs + (waitingSince === null ? 0 : Math.min(current, cutoff) - waitingSince),
          stalls, presentedFrames, droppedFrames: strict ? lastDroppedFrames : quality.droppedVideoFrames, totalVideoFrames: quality.totalVideoFrames,
          ...(strict && { observationQuality: { lastFrameEpochMs, lastDroppedFrames, terminalDroppedFrames: quality.droppedVideoFrames,
            cutoffUncertainDrops: lastDroppedFrames === null || dropCounterReset || quality.droppedVideoFrames < lastDroppedFrames
              ? null : quality.droppedVideoFrames - lastDroppedFrames, positiveAudio, inViewportThroughout, nativeErrors } }),
          ...(cadenceSamples && { frameCadence: { samples: cadenceSamples, finalSample: lastCadenceMetadata && cadenceSample() } }),
          currentTime: video.currentTime,
          fourKMediaMs, elapsedMediaMs, liveLatencyMs: null, supportsFrameCallback: typeof video.requestVideoFrameCallback === "function" };
      },
      visibility: () => ({ atClick: visibilityAtClick, atCapture: sampleVisibility(video) }),
      fourKWindow: () => bounds
        ? { horizonMs: observationMs, coveredMs: observationMs, fourKMs: liveFourKMs }
        : { horizonMs: observationMs, coveredMs: observedUs / 1000, fourKMs: observed4kUs / 1000 },
      liveReport: () => ({ firstFrameEpochMs,
        captureEpochMs: performance.timeOrigin + performance.now(), liveLagSamples, targetLatencyMs, visibleThroughout }),
      ...(dropWitness && { frameDrops: dropWitness.snapshot }),
    };
    const frame = (now, metadata) => {
      if (now > cutoff) return;
      if (!strict) dropWitness?.observe(now, metadata);
      const { width, height, mediaTime } = metadata;
      const atEpochMs = bounds ? performance.timeOrigin + now : null;
      if (!firstFrame) {
        firstFrame = { atMs: now - start, width, height, mediaTime };
        firstFrameEpochMs = atEpochMs;
      }
      if (waitingSince !== null) {
        stalledMs += Math.max(0, Math.min(now, cutoff) - waitingSince);
        waitingSince = null;
      }
      if (now <= cutoff) {
        presentedFrames = metadata.presentedFrames;
        if (strict) {
          const quality = video.getVideoPlaybackQuality();
          const { droppedVideoFrames } = quality;
          if (cadenceSamples) {
            const readEpochMs = performance.timeOrigin + performance.now();
            if (readEpochMs >= bounds.publicationEpochMs && readEpochMs <= bounds.cutoffEpochMs) {
              lastCadenceMetadata = metadata;
              lastCadenceEpochMs = readEpochMs;
              lastNativeDecodedFrames = quality.totalVideoFrames;
              lastCadenceDroppedFrames = droppedVideoFrames;
              const bucket = Math.ceil((readEpochMs - bounds.publicationEpochMs) / 1000) - 1;
              if (bucket > lastCadenceBucket) {
                cadenceSamples.push(cadenceSample());
                lastCadenceBucket = bucket;
              }
            }
          }
          dropWitness?.observe(now, metadata, droppedVideoFrames, atEpochMs, inViewportThroughout);
          dropCounterReset ||= lastDroppedFrames !== null && droppedVideoFrames < lastDroppedFrames;
          lastDroppedFrames = droppedVideoFrames;
          lastFrameEpochMs = atEpochMs;
          positiveAudio ||= video.webkitAudioDecodedByteCount > 0;
        }
      }
      const is4k = width >= 3840 && height >= 2160;
      if (bounds) {
        const visible = document.visibilityState === "visible";
        // Startup and visible frame gaps longer than 150 ms earn no UHD credit.
        if (visible && (!strict || inViewportThroughout) && previousFrameEpochMs !== null &&
            atEpochMs - previousFrameEpochMs <= 150 && is4k && previous4k) {
          liveFourKMs += Math.max(0, Math.min(atEpochMs, bounds.cutoffEpochMs) - Math.max(previousFrameEpochMs, bounds.publicationEpochMs));
        }
        previousFrameEpochMs = visible ? atEpochMs : null;
        if (visible && atEpochMs <= bounds.cutoffEpochMs && atEpochMs - lastLagEpochMs >= 950) {
          const timing = window.relaySwarmDemo.liveQualificationTiming();
          if (timing.isLive && !timing.paused && Number.isFinite(timing.latencySeconds) && timing.latencySeconds > 0) {
            liveLagSamples.push({ atEpochMs, latencyMs: timing.latencySeconds * 1000 });
            targetLatencyMs = timing.targetSeconds === null ? null : timing.targetSeconds * 1000;
            lastLagEpochMs = atEpochMs;
          }
        }
      }
      const intervalMs = previousMediaTime === null ? 0 : Math.max(0, (mediaTime - previousMediaTime) * 1000);
      if (previousMediaTime !== null && observedUs < observationUs) {
        const intervalUs = Math.max(0, Math.round(mediaTime * 1_000_000) - Math.round(previousMediaTime * 1_000_000));
        const scoredUs = Math.min(intervalUs, observationUs - observedUs);
        observedUs += scoredUs;
        if (previous4k && is4k) observed4kUs += scoredUs;
      }
      elapsedMediaMs += intervalMs;
      if (is4k) {
        timeTo4kMs ??= now - start;
        if (previous4k) {
          fourKMediaMs += intervalMs;
          fourKRunMs += intervalMs;
          if (fourKRunMs >= sustained4kMs) timeToSustained4kMs ??= now - start;
        }
      } else fourKRunMs = 0;
      previousMediaTime = mediaTime;
      previous4k = is4k;
      video.requestVideoFrameCallback(frame);
    };
    video.requestVideoFrameCallback?.(frame);
  }, { capture: true });
}

async function observeChromeMedia(context, page) {
  const players = new Map();
  const propertyNames = new Map([
    ["kVideoDecoderName", "videoDecoder"], ["kIsPlatformVideoDecoder", "platformVideoDecoder"],
    ["kAudioDecoderName", "audioDecoder"], ["kIsPlatformAudioDecoder", "platformAudioDecoder"],
    ["kRendererName", "renderer"], ["kResolution", "resolution"],
  ]);
  const clock = () => performance.timeOrigin + performance.now();
  const symbolicName = value => typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u.test(value) ? value : null;
  let session, failedAt = "attach", cancelled = false, omittedPlayerNotifications = 0;
  function findPlayer(id) {
    if (cancelled || typeof id !== "string") return;
    if (!players.has(id)) {
      if (players.size === 4) { omittedPlayerNotifications++; return; }
      players.set(id, { player: players.size + 1, current: {}, events: [], omittedEvents: 0 });
    }
    return players.get(id);
  }
  function record(player, event) {
    if (player.events.length === 32) {
      // Keep the initial pipeline selection and the most recent changes.
      player.events.splice(8, 1);
      player.omittedEvents++;
    }
    player.events.push({ atEpochMs: clock(), ...event });
  }
  const enable = async () => {
    session = await context.newCDPSession(page);
    if (cancelled) { void session.detach().catch(() => {}); return false; }
    failedAt = "enable";
    session.on("Media.playerCreated", ({ player }) => findPlayer(player?.playerId));
    session.on("Media.playersCreated", ({ players: ids }) => ids.forEach(findPlayer));
    session.on("Media.playerPropertiesChanged", ({ playerId, properties }) => {
      const player = findPlayer(playerId);
      if (!player) return;
      const changes = {};
      for (const { name, value } of properties) {
        const key = propertyNames.get(name);
        if (!key) continue;
        const projected = key.startsWith("platform") ? (value === "true" ? true : value === "false" ? false : null)
          : key === "resolution" ? (/^\d{1,5}x\d{1,5}$/u.test(value) ? value : null) : symbolicName(value);
        if (player.current[key] === projected) continue;
        changes[key] = player.current[key] = projected;
      }
      if (Object.keys(changes).length) record(player, { kind: "properties", changes });
    });
    session.on("Media.playerErrorsRaised", ({ playerId, errors }) => {
      const player = findPlayer(playerId);
      if (!player) return;
      for (const { errorType, code } of errors) {
        record(player, { kind: "pipeline-error", type: symbolicName(errorType), code: Number.isSafeInteger(code) ? code : null });
      }
    });
    session.on("Media.playerMessagesLogged", ({ playerId, messages }) => {
      const count = messages.reduce((total, { level }) => total + Number(level === "error"), 0);
      if (!count) return;
      const player = findPlayer(playerId);
      if (player) record(player, { kind: "error-logs", count });
    });
    await session.send("Media.enable");
    return true;
  };
  const deadline = new AbortController();
  let enabled = false;
  try {
    enabled = await Promise.race([enable(), delay(2000, false, { signal: deadline.signal, ref: false })]);
  } catch {
    // Optional CDP evidence must never determine playback validity.
  } finally { deadline.abort(); }
  if (!enabled) {
    cancelled = true;
    if (session) void session.detach().catch(() => {});
    return () => ({ status: "unavailable", failedAt });
  }
  return () => {
    const observed = [...players.values()].map(player => ({ ...player, current: { ...player.current }, events: [...player.events] }));
    const current = observed[0]?.current;
    const status = omittedPlayerNotifications || observed.length > 1 ? "ambiguous-player"
      : !current ? "no-player"
        : !current.videoDecoder || typeof current.platformVideoDecoder !== "boolean" || observed[0].omittedEvents ? "partial" : "observed";
    return { status, sampledAtEpochMs: clock(), omittedPlayerNotifications, players: observed };
  };
}

async function observeSoftwareDecoderThreads(browser, expected) {
  let session;
  try {
    session = await browser.newBrowserCDPSession();
    const { arguments: args } = await session.send("Browser.getBrowserCommandLine");
    if (!Array.isArray(args)) return { status: "unavailable" };
    const automationEnabled = args.includes("--enable-automation");
    const threadArgs = args.filter(arg => /^--video-threads(?:=|$)/u.test(arg));
    const matches = expected === "auto" ? !threadArgs.length
      : threadArgs.length === 1 && threadArgs[0] === `--video-threads=${expected}`;
    return matches && automationEnabled ? { status: "verified", value: expected, automationEnabled }
      : { status: "mismatch", automationEnabled };
  } catch {
    return { status: "unavailable" };
  } finally {
    await session?.detach().catch(() => {});
  }
}

async function armChromeCadenceTail(peerRoom, viewers, settle, cutoffEpochMs, signal) {
  const startEpochMs = cutoffEpochMs - CHROME_CADENCE_TAIL_MS - CHROME_CADENCE_TRACE_LEAD_MS;
  for (let remaining = startEpochMs - Date.now(); remaining > 0; remaining = startEpochMs - Date.now()) {
    await delay(remaining, undefined, { signal });
  }
  await settle(viewers.map(viewer => async () => {
    viewer.stopChromeCadence = await startPlaybackNativeCadenceTrace(peerRoom.browsers[viewer.role], viewer.page, { role: viewer.role });
  }), CHROME_CADENCE_TRACE_LEAD_MS);
}

async function captureChromeCadenceTail(viewers, settle, cutoffEpochMs, failures) {
  const outcomes = await settle(viewers.map(viewer => async () => {
    const stop = viewer.stopChromeCadence;
    if (!stop) return { role: viewer.role, complete: false, reasons: ["Native trace did not arm"] };
    viewer.stopChromeCadence = undefined;
    return stop({ windowStartEpochMs: cutoffEpochMs - CHROME_CADENCE_TAIL_MS, cutoffEpochMs });
  }), 15_000);
  for (const [index, outcome] of outcomes.entries()) {
    const viewer = viewers[index];
    viewer.chromeCadence = outcome.status === "fulfilled" ? outcome.value :
      { role: viewer.role, complete: false, reasons: ["Could not read native trace"] };
    if (viewer.chromeCadence?.complete !== true || viewer.chromeCadence.role !== viewer.role ||
        viewer.chromeCadence.window?.startEpochMs !== cutoffEpochMs - CHROME_CADENCE_TAIL_MS ||
        viewer.chromeCadence.window?.cutoffEpochMs !== cutoffEpochMs) {
      failures.push(`${viewer.role}: incomplete native video cadence tail.`);
    }
  }
}

function adaptiveProbeForViewer(role, mode) {
  return role === "audience" && mode !== "origin-only" ? measuredAdaptiveProbe : "off";
}

async function prepareViewer(browser, viewer, mode, base, injectDelay, signal, { warmAhead, originMediaPacing, comparison }, fixture) {
  const { role, live } = viewer;
  viewer.context = await browser.newContext({ viewport: VIEWPORT });
  if (comparison) await fenceComparisonNetwork(viewer.context, base, comparison.tracker, comparison.unexpected);
  viewer.page = await viewer.context.newPage();
  const { context, page } = viewer;
  if (comparison?.peerEgress) {
    const { installPeerPath, addresses } = comparison.peerEgress;
    const other = role === "donor" ? "audience" : "donor";
    await page.addInitScript(installPeerPath, { localAddress: addresses[role], remoteAddress: addresses[other], sustained });
  }
  if (comparison?.repairTarget && role === "donor") {
    await page.addInitScript(({ id, key, size, refuse }) => {
      let witness = null;
      globalThis.playbackQualificationRefusePeerRange = (objectKey, range, heldSize) => {
        if (witness || objectKey !== key || heldSize !== size || range?.start !== 0 || range.end !== 1) return false;
        witness = { id, range: [range.start, range.end], atEpochMs: performance.timeOrigin + performance.now(), refused: refuse };
        return refuse;
      };
      window.playbackQualificationRepairWitness = () => witness;
    }, comparison.repairTarget);
  }
  page.setDefaultTimeout(startupTimeoutMs);
  viewer.pageErrors = [];
  page.on("pageerror", error => {
    if (viewer.pageErrors.length < 8) viewer.pageErrors.push(error.message);
  });
  const origin = new URL(base).origin;
  if (comparison?.deferAdmission) {
    await page.route(origin + "/admission/challenge", async route => {
      const hold = viewer.admissionHold = { startedAtEpochMs: performance.timeOrigin + performance.now(), releasedAtEpochMs: null };
      const releaseAt = hold.startedAtEpochMs + STARTUP_ADMISSION_HOLD_MS;
      try {
        for (let remaining = releaseAt - (performance.timeOrigin + performance.now()); remaining > 0;
          remaining = releaseAt - (performance.timeOrigin + performance.now())) {
          await delay(Math.ceil(remaining), undefined, { signal });
        }
        hold.releasedAtEpochMs = performance.timeOrigin + performance.now();
        // This handler owns the exact same-origin URL already allowed by the
        // context fence. Resume it directly after the fixture delay.
        await route.continue();
      } catch (error) {
        hold.error = error.message;
      }
    }, { times: 1 });
  }
  let heldMediaPath = null;
  viewer.http = await measureHttp(context, page, origin, originMediaPacing, () => heldMediaPath, fixture.objectIdsByPath, live?.windowEnd);
  if (adaptiveFrameDiagnostics) viewer.chromeMediaDiagnostics = await observeChromeMedia(context, page);
  if (injectDelay) {
    viewer.injection = { requestedMs: firstReadDelayMs, appliedMs: null, forwarded: false };
    await page.route(url => isOriginMediaBody(url.href, origin), async route => {
      heldMediaPath = new URL(route.request().url()).pathname;
      const start = performance.now();
      const releaseAt = start + firstReadDelayMs;
      try {
        // A timer can return slightly early. Enforce the hold against the same
        // monotonic clock used to verify it in the receipt.
        for (let remaining = firstReadDelayMs; remaining > 0; remaining = releaseAt - performance.now()) {
          await delay(Math.ceil(remaining), undefined, { signal });
        }
        viewer.injection.appliedMs = performance.now() - start;
        await route.continue();
        viewer.injection.forwarded = true;
      } catch (error) {
        // A cancelled provisional origin request can disappear during the hold.
        viewer.injection.error = error.message;
      }
    }, { times: 1 });
  }
  if (comparison?.engine === "novage") {
    const { tracker, novage: { body, objects } } = comparison;
    await page.route(origin + "/client.js", route => route.fulfill({ contentType: "text/javascript", body }));
    await page.addInitScript(config => { window.playbackQualificationNovageConfig = config; }, { tracker, upload: live.upload, objects });
  }
  if (frameDropDiagnostics) await page.addInitScript(installPlaybackFrameDrops, {
    sustained: sustainedAdaptive, captureBurst: role === chromeBurstRole,
  });
  if (startupDiagnostics) await page.addInitScript(installPlaybackStartupTiming);
  if (comparison?.horizon || adaptivePackager) await page.addInitScript(installLiveAudienceHorizon, {
    capAudience: (comparison?.horizon === "audience-6s" || adaptivePackager !== undefined) && role === "audience",
    recordLadder: adaptivePackager !== undefined,
    recordDropSegments: frameDropDiagnostics && adaptivePackager !== undefined,
    sustained: sustainedAdaptive,
    ...(startupProbeTrial && { startupProbe }),
  });
  await page.addInitScript(installFrameProbe, { sustained4kMs: SUSTAINED_4K_MS, observationMs, live: Boolean(live),
    diagnoseDrops: frameDropDiagnostics, strictLiveWindow: adaptivePackager !== undefined,
    recordFrameCadence: singleAdaptiveOriginTrial || sustainedAdaptive });
  const url = new URL(base);
  url.searchParams.set("steadyPeerWindow", String(Number(mode === "peer-first-steady-on")));
  url.searchParams.set("qualificationWarmAhead", String(Number(warmAhead)));
  if (live) url.searchParams.set("qualificationLiveSync", String(live.targetSeconds));
  if (measuredAdaptiveProbe !== undefined) {
    url.searchParams.set("qualificationAdaptiveProbe", adaptiveProbeForViewer(role, mode));
    url.searchParams.set("trace", "8192");
  }
  await page.goto(url.href);
  const ready = await page.waitForFunction(() => window.playbackQualificationNavigation);
  await ready.dispose();
  // Expose loopback ICE candidates using fake Chromium media. The demo does not request a real microphone.
  await page.evaluate(async () => {
    const media = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of media.getTracks()) track.stop();
  });
  assert.equal(await page.locator("#upload").isChecked(), false, role + " began with upload consent");
  await page.locator("#mode").selectOption(mode === "origin-only" ? "off" : "peer-first");
  if (mode !== "origin-only" && (live?.upload ?? true)) {
    await page.locator("#allowance").selectOption("1000000000");
    await page.locator("#limit").selectOption("1250000");
    await page.locator("#upload").check();
  }
}

async function captureViewer(viewer) {
  const playback = await viewer.page.evaluate(({ live, strictLiveWindow, traceAdaptiveProbe }) => {
    const report = window.relaySwarmDemo?.report();
    if (!report) return null;
    const { player, current, totals } = report;
    const metrics = current?.metrics;
    // Accept only complete main-media callbacks led by hls.js. Beyond the retained
    // window we cannot supply a full denominator.
    const consumedMediaBytes = player.fragments.length === player.fragmentsLoaded
      ? player.fragments.filter(fragment => fragment.mediaType === "main").reduce((sum, fragment) => sum + fragment.size, 0)
      : null;
    const frames = window.playbackQualification?.snapshot() ?? {};
    const acquisitionHorizon = window.playbackQualificationAudienceHorizon?.();
    return {
      ...frames, visibility: window.playbackQualification?.visibility(),
      ...(window.playbackQualification?.frameDrops && {
        frameDropDiagnostics: window.playbackQualification.frameDrops(frames.observationQuality?.terminalDroppedFrames ?? frames.droppedFrames),
      }),
      navigation: window.playbackQualificationNavigation,
      fourKWindow: window.playbackQualification?.fourKWindow(),
      ...(live ? window.playbackQualification?.liveReport() : {}),
      ...(window.playbackQualificationStartupTiming && { startupTiming: window.playbackQualificationStartupTiming() }),
      ...(acquisitionHorizon && { acquisitionHorizon, uploadLimit: current?.uploadLimit ?? null }),
      engine: player.engine, fatalErrors: strictLiveWindow ? acquisitionHorizon?.fatalErrors ?? null : player.fatalErrors,
      errors: player.errorRecords.slice(-4), nativeErrors: player.nativeErrors.slice(-4),
      consumedMediaBytes, verifiedPeerBytes: totals.peerFirstBytes, uploadedBytes: totals.uploaded,
      mode: metrics?.mode ?? null, disabledReason: metrics?.disabledReason ?? null,
      serving: metrics?.serving ?? false, connected: metrics?.peers.connected ?? null,
      heldBytes: metrics?.bytes.held ?? null, steadyPeerWindow: current?.steadyPeerWindow === true,
      steadyCounters: metrics?.steadyPeerWindow ?? null, core: metrics?.core.state ?? null,
      eligibilityCounters: metrics?.peerEligibilityDiagnostics.counters ?? null,
      ...(traceAdaptiveProbe && { adaptiveProbeConfigured: metrics?.config?.qualificationAdaptiveProbe ?? null,
        adaptivePeerWindowConfigured: metrics?.config?.qualificationAdaptivePeerWindow ?? null,
        ...(metrics?.mode === "peer-first" && { swarmTrace: current?.trace ?? null }) }),
      ...(window.playbackQualificationRepairWitness && { peerRepairWitness: window.playbackQualificationRepairWitness() }),
      peerTimeline: metrics?.mode === "peer-first" ? {
        transport: metrics.transportDiagnostics,
        eligibility: metrics.peerEligibilityDiagnostics,
        requests: metrics.peerRequestDiagnostics,
      } : null,
      warmAheadEnabled: current?.warmAhead === true, warmAhead: metrics?.warmAhead ?? null,
      ...(window.playbackQualificationNovage && { novage: window.playbackQualificationNovage.snapshot() }),
    };
  }, { live: Boolean(viewer.live), strictLiveWindow: adaptivePackager !== undefined,
    traceAdaptiveProbe: measuredAdaptiveProbe !== undefined });
  if (adaptivePackager !== undefined && playback?.frameDropDiagnostics) {
    playback.frameDropDiagnostics = attributeFrameDropSegments(playback.frameDropDiagnostics, playback.acquisitionHorizon);
  }
  return { role: viewer.role, ...playback,
    ...(viewer.admissionHold && { admissionHold: viewer.admissionHold }),
    ...(frameDropDiagnostics && !playback?.frameDropDiagnostics && { frameDropDiagnostics: null }),
    ...(viewer.chromeMediaDiagnostics && { chromeMediaDiagnostics: viewer.chromeMediaDiagnostics() }),
    ...viewer.http?.(playback?.startEpochMs), ...(viewer.injection ? { firstReadInjection: { ...viewer.injection } } : {}),
    pageErrors: viewer.pageErrors ?? [] };
}

function validateViewer(result, mode, warmAhead, live, engine) {
  const peer = mode !== "origin-only";
  assert.ok(result.supportsFrameCallback, result.role + " did not support rendered frame observation");
  if (adaptiveDelivery && frameDropDiagnostics) {
    assert.ok(result.frameDropDiagnostics?.samples > 0, result.role + " did not sample frame drops");
    assert.ok(result.acquisitionHorizon?.dropSegments?.rows?.length > 0, result.role + " did not observe video segment timestamps");
  }
  if (singleAdaptiveOriginTrial) {
    const diagnostics = result.chromeMediaDiagnostics;
    const [player] = diagnostics?.players ?? [];
    assert.ok(diagnostics?.status === "observed" && player.current.videoDecoder === "FFmpegVideoDecoder" &&
      player.current.platformVideoDecoder === false && player.events.every(({ changes = {} }) =>
        (!Object.hasOwn(changes, "videoDecoder") || changes.videoDecoder === "FFmpegVideoDecoder") &&
        (!Object.hasOwn(changes, "platformVideoDecoder") || changes.platformVideoDecoder === false)),
    result.role + " did not verify a single Chromium software FFmpeg video decoder.");
    assert.ok(result.frameCadence?.samples.length >= 2 && result.frameCadence.finalSample,
      result.role + " did not observe an in-window native frame cadence interval.");
    assert.equal(result.uploadedBytes, 0, result.role + " plain HLS trial uploaded peer media");
  }
  if (startupProbeTrial) {
    const { startupProbe: observedStartupProbe, loads } = result.acquisitionHorizon;
    assert.ok(observedStartupProbe?.requested === startupProbe && observedStartupProbe.config && loads?.length > 0,
      result.role + " did not observe the requested startup policy and media loading");
    const { atMs, width, height, mediaTime } = result.firstFrame ?? {};
    assert.ok(Number.isFinite(atMs) && atMs >= 0 && atMs <= startupTimeoutMs &&
      Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      Number.isFinite(mediaTime) && Number.isFinite(result.firstFrameEpochMs),
    result.role + " did not observe the first native frame dimensions and media time");
  }
  if (!adaptivePackager) {
    assert.ok(result.firstFrame, result.role + " did not produce a rendered frame");
    assert.ok(result.firstFrameMs <= startupTimeoutMs, result.role + " missed its first-frame deadline");
    assert.equal(result.nativeErrors.length, 0, result.role + " had native media errors");
  }
  if (values.headed || chromeDisplayMode === "headed") {
    assert.ok(hasUsableVideoVisibility(result.visibility), result.role + " did not keep the video fully in the viewport at both visibility samples");
  }
  assert.match(result.engine, /^hls\.js /u);
  assert.equal(result.mode, peer ? "peer-first" : "off", result.role + " delivery mode changed");
  if (measuredAdaptiveProbe !== undefined) {
    const probe = adaptiveProbeForViewer(result.role, mode);
    assert.equal(result.adaptiveProbeConfigured, probe !== "off", result.role + " adaptive probe setting did not match");
    assert.equal(result.adaptivePeerWindowConfigured, probe === "measured" ? "measured" : probe === "bounded",
      result.role + " adaptive peer window did not match");
  }
  assert.equal(result.warmAheadEnabled, peer && warmAhead, result.role + " warm-ahead mode did not match");
  assert.equal(result.steadyPeerWindow, mode === "peer-first-steady-on", result.role + " steady mode did not match");
  if (!peer) {
    if (engine !== "novage") assert.ok(result.originBodyBytes > 0, result.role + " origin-only control did not account for media bytes");
    assert.equal(result.verifiedPeerBytes, 0, result.role + " origin-only control accepted peer media");
  }
  if (peer) {
    assert.equal(result.serving, live?.upload ?? true, result.role + " serving permission did not match");
    assert.equal(result.core, "ready", result.role + " WASM was not ready");
  }
  if (result.firstReadInjection) {
    const { appliedMs, forwarded, requestedMs } = result.firstReadInjection;
    assert.ok(forwarded && appliedMs >= requestedMs - 1, result.role + " did not complete the requested first-read hold");
  }
  assert.equal(result.pageErrors.length, 0, result.role + " had uncaught page errors");
  if (!live) assert.equal(result.fatalErrors, 0, result.role + " had fatal playback errors");
}

async function observeViewer(viewer, mode, warmAhead) {
  await viewer.page.waitForFunction(() => window.playbackQualification?.snapshot().firstFrame ||
    document.querySelector("video").error, undefined, { polling: 50, timeout: startupTimeoutMs });
  await viewer.page.waitForFunction(ms => {
    const probe = window.playbackQualification?.snapshot();
    return probe?.elapsedSinceFirstFrameMs >= ms || document.querySelector("video").error;
  }, observationMs, { polling: 100, timeout: observationMs + 1000 });
  viewer.result = await captureViewer(viewer);
  validateViewer(viewer.result, mode, warmAhead);
  if (viewer.result.fourKWindow?.coveredMs < observationMs) {
    // Give the callback spanning the UHD endpoint a bounded grace without recapturing wall-window evidence.
    try {
      const witness = await viewer.page.waitForFunction(ms => {
        const score = window.playbackQualification?.fourKWindow();
        return score?.coveredMs === ms ? score : false;
      }, observationMs, { polling: 20, timeout: UHD_FINAL_FRAME_GRACE_MS });
      viewer.result.fourKWindow = await witness.jsonValue();
      await witness.dispose();
    } catch (error) {
      if (!(error instanceof errors.TimeoutError)) throw error;
    }
  }
}

async function closeViewer(viewer, failures) {
  try {
    if (!viewer.page || viewer.page.isClosed()) return;
    if (!viewer.result && viewer.http) viewer.result = await captureViewer(viewer);
    if (!viewer.result) return;
    viewer.result.teardown = await viewer.page.evaluate(() => {
      const demo = window.relaySwarmDemo;
      if (!demo) return null;
      const before = demo.report(), hadSwarm = before.current !== null;
      demo.stop();
      window.playbackQualificationNovage?.stop();
      const after = demo.report(), stopped = hadSwarm ? after.sessions.at(-1)?.metrics : null;
      return { hadSwarm, active: after.current !== null, loaderRestored: after.loaderRestored,
        connected: stopped?.peers.connected ?? null, dialling: stopped?.peers.dialling ?? null,
        relays: stopped?.relays.connected ?? null, heldBytes: stopped?.bytes.held ?? null };
    });
    if (viewer.result.teardown?.hadSwarm) {
      const { active, loaderRestored, connected, dialling, relays, heldBytes } = viewer.result.teardown;
      assert.ok(!active && loaderRestored && [connected, dialling, relays, heldBytes].every(value => value === 0),
        viewer.role + " retained swarm resources after stop");
    }
  } catch (error) {
    failures.push(viewer.role + " teardown: " + error.message);
  } finally {
    await viewer.context?.close().catch(error => failures.push(viewer.role + " close: " + error.message));
  }
}

async function captureRoomHttp(viewers, fixture, { cutoffEpochMs, ranges } = {}) {
  const capture = (viewer, withFragments) => viewer.page?.evaluate(include => {
    const player = window.relaySwarmDemo?.report()?.player;
    if (!player) return null;
    return { count: player.fragmentsLoaded, timeOrigin: performance.timeOrigin,
      capturedEpochMs: performance.timeOrigin + performance.now(), ...(include && { fragments: player.fragments }) };
  }, withFragments).catch(() => null);
  // Bracket the synchronous CDP sample with the same document. Live callbacks
  // and HTTP bytes are projected to the same cutoff independently.
  const before = await Promise.all(viewers.map(viewer => capture(viewer, true)));
  const room = { captureEpochMs: Date.now(), viewers: viewers.map(viewer => ({ role: viewer.role,
    ...viewer.http(undefined, true, { ranges: ranges && viewer.role === "audience" }) })) };
  const after = await Promise.all(viewers.map(viewer => capture(viewer, false)));
  for (const [index, viewer] of room.viewers.entries()) {
    const accepted = projectAcceptedMedia(before[index], after[index], fixture, { cutoffEpochMs });
    const live = cutoffEpochMs !== undefined;
    Object.assign(viewer.matchedMedia, {
      acceptedBefore: (live ? accepted?.length : before[index]?.count) ?? null,
      acceptedAfter: (live ? accepted?.length : after[index]?.count) ?? null,
      accepted,
    });
  }
  return room;
}

async function runTrial(browser, fixture, regime, mode, trial, signal, profile) {
  const row = { trial, regime: regime.id, mode, viewers: [], failures: [] };
  const { warmAhead, originMediaPacing } = profile;
  const viewers = regime.roles.map(role => ({ role }));
  const operations = [];
  let server;
  try {
    server = await startDemoServer({ mediaDir: fixture.directory, manifest: fixture.manifest, playbackQualification: true,
      iceServers: [], pieceCommitments: true });
    const setup = await Promise.allSettled(viewers.map(viewer => prepareViewer(browser, viewer, mode, server.base, regime.id === "delayed-first-read", signal, profile, fixture)));
    for (const result of setup) if (result.status === "rejected") row.failures.push("Viewer setup: " + result.reason.message);
    if (!row.failures.length) {
      const observed = viewer => {
        operations.push(observeViewer(viewer, mode, warmAhead).catch(error => row.failures.push(viewer.role + ": " + error.message)));
      };
      const start = async viewer => { await viewer.page.locator("#start").click(); observed(viewer); };
      if (regime.id === "ahead-seeder") {
        const [leader, joiner] = viewers;
        await start(leader);
        await leader.page.waitForFunction(ms => {
          const frame = window.playbackQualification?.snapshot().firstFrame;
          const video = document.querySelector("video");
          return frame && (video.currentTime - frame.mediaTime) * 1000 >= ms;
        }, seederLeadMs, { polling: 50 });
        row.leaderAtJoin = await leader.page.evaluate(() => {
          const probe = window.playbackQualification.snapshot();
          const heldBytes = window.relaySwarmDemo.report().current?.metrics.bytes.held;
          return { advanceMs: (probe.currentTime - probe.firstFrame.mediaTime) * 1000, heldBytes };
        });
        if (mode !== "origin-only") assert.ok(row.leaderAtJoin.heldBytes > 0, "Ahead seeder had no held media at join.");
        await start(joiner);
      } else {
        const started = await Promise.allSettled(viewers.map(start));
        for (const result of started) if (result.status === "rejected") row.failures.push("Viewer start: " + result.reason.message);
      }
      await Promise.all(operations);
      if (regime.id === "simultaneous" && viewers.every(viewer => Number.isFinite(viewer.result?.startEpochMs))) {
        row.startSpreadMs = Math.abs(viewers[0].result.startEpochMs - viewers[1].result.startEpochMs);
        assert.ok(row.startSpreadMs <= SIMULTANEOUS_START_MS, "Viewer clicks were more than 250 ms apart.");
      }
    }
  } catch (error) {
    row.failures.push(error.message);
  } finally {
    await Promise.all(operations);
    if (viewers.every(viewer => viewer.http)) {
      row.roomHttp = await captureRoomHttp(viewers, fixture);
      if (originMediaPacing) {
        for (const { role, originMediaPacing: observed } of row.roomHttp.viewers) {
          const { missingRuleRequests, otherRuleRequests, largestCompleted, witness } = observed;
          if (missingRuleRequests || otherRuleRequests) row.failures.push(role + " saw an unexpected media pacing rule assignment.");
          if ((mode === "origin-only" || largestCompleted?.bodyBytes >= 1_000_000) && !witness) {
            row.failures.push(role + " is missing evidence of the configured HTTP pacing.");
          }
        }
      }
    }
    await Promise.all(viewers.map(viewer => closeViewer(viewer, row.failures)));
    row.viewers = viewers.map(({ role, result }) => result ?? { role });
    await server?.close().catch(error => row.failures.push("Server close: " + error.message));
  }
  return row;
}

function markChromeBurstTrace(viewer, boundary) {
  return viewer.page.evaluate(name => performance.timeOrigin + performance.mark(name).startTime,
    playbackBurstTraceMarker(viewer.role, boundary));
}

async function runLiveAudienceTrial(browser, encoded, trial, delaySeconds, signal, comparison) {
  const row = { trial, delaySeconds, viewers: [], failures: [], ...(comparison && { engine: comparison.engine }),
    ...(comparison?.horizon && { horizon: comparison.horizon }) };
  const mode = !comparison || comparison.engine === "relayswarm" ? "peer-first-steady-off" : "origin-only";
  const profile = { warmAhead: false, originMediaPacing: null };
  const viewers = ["donor", "audience"].map(role => ({
    role,
    live: { targetSeconds: liveBaselineSeconds + (role === "audience" ? delaySeconds : 0),
      upload: role === "donor", windowEnd: () => row.cutoffEpochMs },
  }));
  const burstViewer = viewers.find(({ role }) => role === chromeBurstRole);
  let fixture, server, tracker, peerRoom, stopHostCpu, stopBurstTrace;
  let startAnchorEpochMs, stopAnchorEpochMs;
  try {
    fixture = await createPacedPlaybackFixture(encoded, { signal });
    if (comparison?.engine === "novage") tracker = await startNovageTracker(() => server?.base);
    server = await startDemoServer({ mediaDir: fixture.directory, manifest: fixture.manifest, playbackQualification: true,
      iceServers: [], pieceCommitments: true, policySessionSnapshot: !comparison,
      ...(tracker && { qualificationTrackerOrigin: new URL(tracker.url).origin }) });
    if (comparison) {
      profile.comparison = { ...comparison, tracker: tracker?.url, unexpected: [] };
    }
    if (peerRepairTrial) {
      const id = fixture.media.objects.findIndex(([level, sequence]) => level === 1 && sequence === PEER_REPAIR_SEQUENCE);
      const path = [...fixture.objectIdsByPath].find(([, object]) => object === id)?.[0];
      assert.ok(path, "Missing the preselected UHD peer repair object.");
      const key = createHash("sha256").update(`${server.publisher.swarmId}\n${path}`).digest("hex");
      profile.comparison.repairTarget = { id, key, size: fixture.media.objects[id][2], refuse: peerRepair === "refuse" };
    }
    if (comparison?.peerEgress) {
      // The browser CDP readback requires the explicit automation switch in both arms.
      // Chromium applies the last disable-features switch. Keep both the
      // locked Playwright switch and the ordinary live override in the same order.
      const cadence = chromeCadence ?? "stock";
      const cadenceArgs = chromeTimingTrial ? [...browserArgs.map(arg => arg === stockLiveFeatureSwitch
        ? liveDisableFeaturesSwitch(cadence) : arg), "--enable-automation"] : browserArgs;
      const args = decoderThreadTrial ? [...browserArgs, "--enable-automation",
        ...(softwareDecoderThreads === "auto" ? [] : [`--video-threads=${softwareDecoderThreads}`])] : cadenceArgs;
      peerRoom = await comparison.peerEgress.launch({ executablePath: values.chrome, browserArgs: args, signal, displayMode: chromeDisplayMode,
        witnessBrowserBinary: adaptiveDelivery, loopbackUrls: tracker ? [server.base, tracker.url] : [server.base] });
      // Take the initial profile readback before any browser navigation can dial.
      row.egress = { before: await peerRoom.snapshot(), browserVersions: peerRoom.browserVersions,
        ...(adaptiveDelivery && { browserSha256: peerRoom.browserSha256 }) };
      if (decoderThreadTrial) {
        const readings = await comparison.peerEgress.settle(viewers.map(({ role }) =>
          () => observeSoftwareDecoderThreads(peerRoom.browsers[role], softwareDecoderThreads)), 2000);
        row.egress.softwareDecoderThreads = Object.fromEntries(viewers.map(({ role }, index) => [role,
          readings[index].status === "fulfilled" ? readings[index].value : { status: "unavailable" }]));
        assert.ok(viewers.every(({ role }) => row.egress.softwareDecoderThreads[role].status === "verified"),
          "Could not verify the software decoder launch setting in both Chromium browsers.");
      }
      if (chromeTimingTrial) {
        const readings = await comparison.peerEgress.settle(viewers.map(({ role }) =>
          () => observeLiveCadenceLaunch(peerRoom.browsers[role], cadence, chromeDisplayMode)), 2000);
        row.egress.adaptiveChromeCadence = Object.fromEntries(viewers.map(({ role }, index) => [role,
          readings[index].status === "fulfilled" ? readings[index].value : { status: "unavailable", cadence }]));
        const launches = Object.values(row.egress.adaptiveChromeCadence);
        assert.ok(launches.every(launch => launch.status === "verified") && launches[0].otherArgsSha256 === launches[1].otherArgsSha256,
          "Could not verify matching Chromium launch arguments in both roles.");
      }
    }
    const prepare = await Promise.allSettled(viewers.map(viewer =>
      prepareViewer(peerRoom?.browsers[viewer.role] ?? browser, viewer, mode, server.base, false, signal, profile, fixture)));
    for (const [index, result] of prepare.entries()) {
      if (result.status === "rejected") row.failures.push(viewers[index].role + " setup: " + result.reason.message);
    }
    if (!row.failures.length) {
      if (burstViewer) {
        const [armed] = await comparison.peerEgress.settle([async () => {
          stopBurstTrace = await startPlaybackNativeBurstTrace(peerRoom.browsers[chromeBurstRole], { role: chromeBurstRole });
          startAnchorEpochMs = await markChromeBurstTrace(burstViewer, "start");
        }], 5000);
        if (armed.status === "rejected") throw armed.reason;
      }
      const { publicationEpochMs } = fixture.start();
      row.cutoffEpochMs = publicationEpochMs + observationMs;
      const bounds = { publicationEpochMs, cutoffEpochMs: row.cutoffEpochMs };
      if (adaptiveFrameDiagnostics) stopHostCpu = startPlaybackHostCpu(bounds, { sustained: sustainedAdaptive });
      const started = await Promise.allSettled(viewers.map(async ({ page }) => {
        await page.evaluate(windowBounds => { window.playbackQualificationBounds = windowBounds; }, bounds);
        await page.locator("#start").click();
      }));
      for (const [index, result] of started.entries()) {
        if (result.status === "rejected") row.failures.push(viewers[index].role + " start: " + result.reason.message);
      }
      if (!row.failures.length) {
        if (chromeCadenceTrial) {
          await armChromeCadenceTail(peerRoom, viewers, comparison.peerEgress.settle, row.cutoffEpochMs, signal);
        }
        for (let remaining = row.cutoffEpochMs - Date.now(); remaining > 0; remaining = row.cutoffEpochMs - Date.now()) {
          await delay(remaining, undefined, { signal });
        }
        const captures = viewers.map(viewer => async () => {
          try {
            viewer.result = await captureViewer(viewer);
            validateViewer(viewer.result, mode, false, viewer.live, comparison?.engine);
            if (startupDiagnostics) {
              const { startupTiming: timing, admissionHold } = viewer.result;
              assert.ok(timing?.mounts === 1 && !timing.omitted && !timing.omittedResources &&
                timing.records.some(row => row.kind === "buffered") && timing.resources.some(row => row.path.endsWith(".ts")),
                "Incomplete startup timing evidence.");
              if (comparison.deferAdmission) {
                const challenge = timing.resources.find(row => row.path === "/admission/challenge");
                const ticket = timing.resources.find(row => row.path === "/admission/ticket");
                assert.ok(!admissionHold?.error && admissionHold?.releasedAtEpochMs - admissionHold?.startedAtEpochMs >= STARTUP_ADMISSION_HOLD_MS &&
                  challenge?.finishedAt >= admissionHold.releasedAtEpochMs - 2 &&
                  ticket?.startAt >= admissionHold.releasedAtEpochMs - 2 &&
                  timing.records.some(row => row.kind === "loaded" && row.source === "origin" && row.atEpochMs < admissionHold.releasedAtEpochMs),
                  "No witnessed admission challenge hold before ticket acquisition.");
              }
            }
            if (comparison?.engine === "novage") {
              assert.equal(viewer.result.novage?.upload, viewer.live.upload, "Novage upload role did not match.");
              if (!viewer.live.upload) assert.equal(viewer.result.novage.queuedUploadBytes, 0, "Novage audience uploaded media.");
            }
            const captureOffsetMs = viewer.result.captureEpochMs - row.cutoffEpochMs;
            assert.ok(captureOffsetMs >= -10 && captureOffsetMs <= 500, "Chrome missed the common capture boundary");
          } catch (error) {
            row.failures.push(viewer.role + ": " + error.message);
          }
        });
        if (peerRoom) {
          captures.push(async () => {
            const [after, paths] = await Promise.all([
              peerRoom.snapshot(),
              Promise.all(viewers.map(async ({ role, page }) => [role, await comparison.peerEgress.readPeerPath(page, row.cutoffEpochMs)])),
            ]);
            Object.assign(row.egress, { after, paths: Object.fromEntries(paths) });
          });
          const results = await comparison.peerEgress.settle(captures, 4000);
          for (const [index, result] of results.entries()) {
            if (result.status === "rejected") {
              row.failures.push(`${viewers[index]?.role ?? "Peer egress"} capture: ${result.reason.message}`);
            }
          }
          // Exporting native events can compete with the cutoff-bound page
          // and qdisc readings. The native start and stop marks bracket them.
          if (chromeCadenceTrial) {
            await captureChromeCadenceTail(viewers, comparison.peerEgress.settle, row.cutoffEpochMs, row.failures);
          }
          if (burstViewer) {
            const [marked] = await comparison.peerEgress.settle([() => markChromeBurstTrace(burstViewer, "stop")], 1000);
            if (marked.status === "rejected") throw marked.reason;
            stopAnchorEpochMs = marked.value;
          }
        } else await Promise.all(captures.map(capture => capture()));
        if (viewers.every(viewer => Number.isFinite(viewer.result?.startEpochMs))) {
          row.startSpreadMs = Math.abs(viewers[0].result.startEpochMs - viewers[1].result.startEpochMs);
          assert.ok(row.startSpreadMs <= SIMULTANEOUS_START_MS, "Viewer clicks were more than 250 ms apart.");
        }
      }
    }
  } catch (error) {
    row.failures.push(error.message);
  } finally {
    if (stopHostCpu) row.hostCpuPressure = stopHostCpu();
    if (fixture) {
      row.publication = fixture.snapshot();
      if (Number.isFinite(row.cutoffEpochMs)) {
        row.publication.timeline = row.publication.timeline.filter(tick => tick.atEpochMs <= row.cutoffEpochMs);
        row.publication.publishedSegments = row.publication.timeline.at(-1)?.publishedSegments ?? 0;
      }
    }
    if (viewers.every(viewer => viewer.http)) {
      const capture = async () => { row.roomHttp = await captureRoomHttp(viewers, fixture,
        { cutoffEpochMs: row.cutoffEpochMs, ranges: peerRepairTrial }); };
      if (peerRoom) {
        const [outcome] = await comparison.peerEgress.settle([capture], 3000);
        if (outcome.status === "rejected") row.failures.push("Room media evidence: " + outcome.reason.message);
      } else await capture();
    }
    if (tracker) row.tracker = tracker.snapshot();
    if (stopBurstTrace) {
      const [capture] = await comparison.peerEgress.settle([() => stopBurstTrace({
        startAnchorEpochMs, stopAnchorEpochMs, cutoffEpochMs: row.cutoffEpochMs,
        burst: burstViewer.result?.frameDropDiagnostics?.nativeBurst,
      })], 50_000);
      burstViewer.chromeBurst = capture.status === "fulfilled" ? capture.value
        : { role: chromeBurstRole, status: "incomplete", reasons: [capture.reason.message] };
      if (burstViewer.chromeBurst.status === "incomplete") {
        row.failures.push(chromeBurstRole + " native burst trace: " + burstViewer.chromeBurst.reasons.join(", "));
      }
    }
    if (peerRoom) {
      if (chromeCadenceTrial) await comparison.peerEgress.settle(viewers.map(viewer => () => viewer.stopChromeCadence?.()), 3000);
      const outcomes = await comparison.peerEgress.settle(viewers.map(viewer => () => closeViewer(viewer, row.failures)), 3000);
      if (outcomes.some(outcome => outcome.status === "rejected")) row.failures.push("Peer egress viewers did not close in time.");
      try {
        const teardown = await peerRoom.close();
        if (row.egress) row.egress.teardown = teardown;
        if (!teardown.ok) row.failures.push("Peer egress fixture did not close cleanly.");
      } catch (error) { row.failures.push("Peer egress fixture close: " + error.message); }
    } else await Promise.all(viewers.map(viewer => closeViewer(viewer, row.failures)));
    if (profile.comparison) row.failures.push(...profile.comparison.unexpected);
    row.viewers = viewers.map(viewer => {
      const result = viewer.result ?? { role: viewer.role,
        ...(adaptiveFrameDiagnostics && { chromeMediaDiagnostics: viewer.chromeMediaDiagnostics?.() ?? { status: "not-started" } }),
      };
      if (viewer === burstViewer) return { ...result, chromeBurst: viewer.chromeBurst ??
        { role: viewer.role, status: "incomplete", reasons: ["Native trace was not captured"] } };
      return chromeCadenceTrial ? { ...result, chromeCadence: viewer.chromeCadence ??
        { role: viewer.role, complete: false, reasons: ["Native trace was not captured"] } } : result;
    });
    await tracker?.close().catch(error => row.failures.push("Tracker close: " + error.message));
    await server?.close().catch(error => row.failures.push("Server close: " + error.message));
    await fixture?.close().catch(error => row.failures.push("Live fixture close: " + error.message));
  }
  return row;
}

function summarizeSingleAdaptiveOriginTrial({ environment, plan, trials, failures }) {
  const issues = [...failures];
  const [row] = trials;
  if (trials.length !== 1 || row.trial !== 1 || row.engine !== "origin" || row.delaySeconds !== 0) {
    issues.push("Expected one plain HLS origin room with the fixed 8s/8s target profile.");
  } else {
    issues.push(...row.failures);
    if (!row.failures.length) {
      const arm = readLivePlaybackArm(row, plan.observationMs, issues, "1/origin");
      if (!arm?.publication.keptPace || Object.values(arm.viewers).some(viewer =>
        viewer.quality === "incomplete" || viewer.targetStatus === "incomplete" || viewer.visibleThroughout === null)) {
        issues.push("Incomplete adaptive playback evidence.");
      }
      if (!readPeerEgress(row)) issues.push("Incomplete calibrated isolation or no-peer evidence.");
      if (!row.viewers.every(({ role }) => row.egress?.browserSha256?.[role] === environment.chromeSha256)) {
        issues.push("A Chromium runtime did not match the pinned executable.");
      }
    }
  }
  const ok = issues.length === 0;
  return { execution: { ok, expectedArms: 1, completeArms: Number(ok), issues } };
}

function summarizeAdaptivePeerRepair({ environment, plan, media, trials, failures }) {
  const issues = [...failures];
  const [row] = trials;
  let arm, range;
  if (trials.length !== 1 || row.trial !== 1 || row.engine !== "relayswarm" || row.delaySeconds !== 0) {
    issues.push("Expected one bounded RelaySwarm room with the fixed 8s/8s target profile.");
  } else {
    issues.push(...row.failures);
    arm = readLivePlaybackArm(row, plan.observationMs, issues, "1/relayswarm");
    if (!arm?.publication.keptPace || Object.values(arm.viewers).some(viewer =>
      viewer.quality === "incomplete" || viewer.targetStatus === "incomplete" || viewer.visibleThroughout === null || viewer.lag === null)) {
      issues.push("Incomplete adaptive playback evidence.");
    }
    if (!readPeerEgress(row)?.scopedTraffic) issues.push("Incomplete calibrated peer transport evidence.");
    if (!row.viewers.every(({ role }) => row.egress?.browserSha256?.[role] === environment.chromeSha256)) {
      issues.push("A Chromium runtime did not match the pinned executable.");
    }
    range = inspectAdaptivePeerRepair(row, media, { refuse: peerRepair === "refuse" });
  }
  const ok = issues.length === 0;
  const strictPlayback = ok && Object.values(arm.viewers).every(viewer =>
    viewer.quality === "pass" && viewer.targetStatus === "pass" && viewer.visibleThroughout);
  return { execution: { ok, expectedArms: 1, completeArms: Number(ok), issues },
    repairOutcome: { ok: strictPlayback && range?.ok === true, strictPlayback, range: range ?? null, playback: arm?.viewers ?? null } };
}

const runDirectory = values.resultsDir ?? join("artifacts", "playback-qualification",
  receiptBase.startedAt.replace(/[:.]/gu, "-") + "-" + process.pid);
const liveRun = liveEngineComparison ? {
  name: "live-engine-comparison", directory: runDirectory, output: join(runDirectory, "live-engine-comparison.json"),
  receipt: { ...receiptBase, v: 1, kind: decoderThreadTrial ? "relayswarm-software-decoder-thread-trial"
    : startupProbeTrial ? "relayswarm-adaptive-startup-probe-trial" : peerRepairTrial ? "relayswarm-adaptive-peer-repair-trial"
    : chromeCadenceTrial ? "relayswarm-adaptive-chrome-cadence-trial"
    : chromeBurstTrial ? "relayswarm-adaptive-chrome-burst-trial"
    : "relayswarm-live-engine-comparison",
    environment: { ...receiptBase.environment,
      topology: equalPeerEgress ? "separate owned Linux network namespaces, all outbound donor peer-link packets shaped at 10 Mbit/s, loopback HTTP and signalling"
        : "same host, loopback HTTP and signalling, no configured STUN or TURN",
      isolation: equalPeerEgress ? "two new Chrome processes, interfaces and a publisher per arm with a shared immutable encode"
        : "fresh publisher and browser contexts per arm with a shared immutable encode and browser",
      accounting: "CDP origin media response bodies through the common cutoff, including unfinished bodies. Engine byte counters are sampled at browser capture and exclude wire overhead and billing.",
      mediaTiming: "Common publication-started wall time with consecutive visible UHD frame callbacks and hls.js live-edge estimates.",
      playback: adaptiveDelivery ? "Stock hls.js Auto on two-second advancing HLS replay of verified 720p and UHD fMP4"
        : "same hls.js release and automatic ABR on a synthetic live HLS ladder with 2-second segments",
      ...(chromeTimingTrial && { adaptiveChromeCadence: chromeCadence ?? "stock" }) },
    plan: { profile: equalPeerEgress ? "equal-peer-egress" : "loopback", repeats, observationMs, engines: comparisonEngines,
      ...(sustained && { sustained }),
      ...(adaptiveDelivery && { adaptiveDelivery, packagerOrigin: adaptivePackager, audienceForwardBufferSeconds: [6, 6],
        warmAhead: false, originMedia: "unpaced", donorUploadBytesPerSecond: 1_250_000 }),
      ...(measuredAdaptiveProbe !== undefined && { measuredAdaptiveProbe }),
      ...(startupProbeTrial && { startupProbe }),
      ...(chromeCadenceTrial && { chromeCadence, chromeCadenceTailMs: CHROME_CADENCE_TAIL_MS }),
      ...(chromeDisplayMode !== undefined && { chromeDisplayMode }),
      ...(chromeBurstTrial && { chromeBurstRole }),
      ...(peerRepairTrial && { peerRepair, peerRepairSequence: PEER_REPAIR_SEQUENCE }),
      targetLatencySeconds: { donor: liveBaselineSeconds, audience: liveBaselineSeconds + engineDelaySeconds },
      upload: { origin: "off", relayswarm: { donorBytesPerSecond: 1_250_000 },
        ...(!sustained && !adaptiveDelivery && { novage: { version: "4.0.0", donorRate: "uncapped" } }) } },
    trials: [], failures: [], ...(startupDiagnostics && { startupControls: [], startupAdmissionHoldMs: STARTUP_ADMISSION_HOLD_MS }) },
} : liveAudienceHorizon ? {
  name: "live-audience-horizon", directory: runDirectory, output: join(runDirectory, "live-audience-horizon.json"),
  receipt: { ...receiptBase, v: 1, kind: "relayswarm-live-audience-horizon",
    environment: { ...receiptBase.environment,
      topology: "owned Linux network namespaces with donor peer-link egress capped at 10 Mbit/s; loopback HTTP and signalling",
      isolation: "two fresh Chrome processes and one fresh publisher per arm on one immutable encode",
      accounting: "CDP origin media bodies through the common cutoff, including unfinished bodies. Peer payload and SDK eligibility are observed at browser capture within 500 ms after the cutoff.",
      mediaTiming: "Common publication-started wall time with consecutive visible UHD frame callbacks and hls.js live-edge estimates.",
      playback: "Same stock hls.js automatic ABR on a two-rendition synthetic live HLS ladder with 2-second segments",
      acquisition: "Cutoff-bounded FRAG_LOADING playhead distance in the page clock. HAVE counts are first exact-key SDK eligibility decisions, including separately counted projection declines.",
    },
    plan: { profile: "equal-peer-egress", repeats, observationMs, engine: "relayswarm",
      arms: AUDIENCE_HORIZON_ARMS, targetLatencySeconds: { donor: 8, audience: 11 },
      bufferSeconds: { stock: { donor: [20, 30], audience: [20, 30] }, "audience-6s": { donor: [20, 30], audience: [6, 6] } },
      warmAhead: false, originMedia: "unpaced", donorUploadBytesPerSecond: 1_250_000 },
    trials: [], failures: [] },
} : liveAudienceDelay ? {
  name: "live-audience-delay", directory: runDirectory, output: join(runDirectory, "live-audience-delay.json"),
  receipt: { ...receiptBase, v: 2, kind: "relayswarm-live-audience-delay",
    environment: { ...receiptBase.environment,
      isolation: "new loopback demo server, paced publisher and two browser contexts per arm; shared immutable encode and browser",
      accounting: "CDP origin media response bodies observed by the common cutoff (including unfinished bodies). Verified peer playback payload and SDK upload reservations are sampled at browser capture, up to 500 ms later. Excludes wire overhead, signalling and provider billing.",
      mediaTiming: "Common publication-started wall-time window. Only consecutive visible UHD frame callbacks earn UHD time. Lag samples use hls.js live-edge estimates during rendering.",
      videoVisibility: "Document visibility through the window, viewport intersection at Start and capture.",
      playback: "Automatic rendition selection on a synthetic live HLS ladder with 2-second segments" },
    plan: { profile: "loopback", repeats, observationMs, targetLatencySeconds: { donor: liveBaselineSeconds, audience: [liveBaselineSeconds, liveBaselineSeconds + 3] },
      warmAhead: false, originMedia: "unpaced", donorUploadBytesPerSecond: 1_250_000,
      ...(adaptivePackager && { packagerOrigin: adaptivePackager, audienceForwardBufferSeconds: [6, 6] }) }, trials: [], failures: [] },
} : null;
const runs = liveRun ? [liveRun] : warmAheadProfiles.flatMap(warmAhead => originMediaProfiles.map(originMedia => {
  const warmName = warmAhead ? "warm-ahead-on" : "warm-ahead-off";
  const name = originMedia === "unpaced" && originMediaProfiles.length === 1 ? warmName : `${warmName}-origin-${originMedia}`;
  const directory = warmAheadProfiles.length * originMediaProfiles.length > 1 ? join(runDirectory, name) : runDirectory;
  const originMediaPacing = originMedia === "paced" ? ORIGIN_MEDIA_PACING : null;
  return { name, directory, output: join(directory, "playback-qualification.json"),
    receipt: { ...receiptBase, environment: { ...receiptBase.environment }, plan: { ...plan, warmAhead, originMedia, originMediaPacing }, trials: [], failures: [] } };
}));
const serialise = receipt => JSON.stringify(receipt, null, 2) + "\n";
async function save({ output, receipt }) {
  const staging = output + ".staging";
  await writeFile(staging, serialise(receipt));
  await rename(staging, output);
}

const abort = new AbortController();
let browser, fixture;
const stop = () => {
  abort.abort();
  browser?.close().catch(() => {});
};
for (const { directory, output, receipt } of runs) {
  await mkdir(directory, { recursive: true });
  await writeFile(output, serialise(receipt), { flag: "wx" });
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
  const durationSeconds = sustained ? SUSTAINED_FIXTURE_SECONDS : liveRun ? 64 : 48;
  if (adaptivePackager) {
    const { loadLiveAudiencePackagerFixture } = await import("./support/prepare-live-boundary-packagers.mjs");
    fixture = await loadLiveAudiencePackagerFixture(adaptiveFixture, adaptivePackager, { signal: abort.signal });
    assert.equal(fixture.media.durationSeconds, durationSeconds - fixture.media.segmentSeconds,
      "The captured adaptive fixture does not match the selected comparison duration.");
    const chromeHash = createHash("sha256");
    for await (const chunk of createReadStream(values.chrome, { signal: abort.signal })) chromeHash.update(chunk);
    liveRun.receipt.environment.chromeSha256 = chromeHash.digest("hex");
    liveRun.receipt.playbackPackager = { name: adaptivePackager, fixtureSha256: fixture.media.sha256 };
  } else {
    fixture = await createPlaybackQualificationFixture({ durationSeconds, ffmpegPath: values.ffmpeg, signal: abort.signal });
  }
  const novage = liveEngineComparison && comparisonEngines.includes("novage") ? await buildNovageControl(fixture, abort.signal) : null;
  let peerEgress;
  if (equalPeerEgress) {
    const [{ launchPeerEgressRoom, peerAddresses, settleCloses }, { installRtcPathWitness, readRtcPathWitness }] = await Promise.all([
      import("./support/peer-egress-browser-room.mjs"), import("./support/rtc-path-witness.mjs"),
    ]);
    peerEgress = { launch: launchPeerEgressRoom, addresses: peerAddresses, installPeerPath: installRtcPathWitness,
      readPeerPath: readRtcPathWitness, settle: settleCloses };
  }
  for (const { receipt } of runs) receipt.media = liveRun
    ? { ...fixture.media, kind: "live", encodeKind: adaptivePackager ? "captured-live" : "vod" } : fixture.media;
  abort.signal.throwIfAborted();
  if (!equalPeerEgress) {
    browser = await chromium.launch({ executablePath: values.chrome, headless: !values.headed, args: browserArgs });
    for (const { receipt } of runs) receipt.environment.browserVersion = browser.version();
  }
  for (let trial = 1; trial <= repeats; trial++) {
    if (liveRun) {
      const offset = (trial - 1) % comparisonEngines.length;
      const arms = liveEngineComparison
        ? [...comparisonEngines.slice(offset), ...comparisonEngines.slice(0, offset)]
          .map(engine => ({ delaySeconds: engineDelaySeconds, comparison: { engine, novage, peerEgress } }))
        : liveAudienceHorizon
          ? (trial % 2 ? AUDIENCE_HORIZON_ARMS : AUDIENCE_HORIZON_ARMS.toReversed()).map(horizon =>
            ({ delaySeconds: 3, comparison: { engine: "relayswarm", peerEgress, horizon } }))
          : (trial % 2 ? [0, 3] : [3, 0]).map(delaySeconds => ({ delaySeconds }));
      if (startupDiagnostics) {
        const peer = arms.findIndex(({ comparison }) => comparison.engine === "relayswarm");
        arms.splice(peer + trial % 2, 0, { delaySeconds: 3, comparison: { ...arms[peer].comparison, deferAdmission: true } });
      }
      for (const { delaySeconds, comparison } of arms) {
        abort.signal.throwIfAborted();
        const row = await runLiveAudienceTrial(browser, fixture, trial, delaySeconds, abort.signal, comparison);
        if (adaptiveDelivery && row.egress?.browserVersions?.audience) {
          liveRun.receipt.environment.browserVersion ??= row.egress.browserVersions.audience;
        }
        const deferred = comparison?.deferAdmission === true;
        if (deferred && peerEgress && !row.failures.length && !readPeerEgress(row)) {
          row.failures.push("Incomplete calibrated peer egress or selected path evidence.");
        }
        (deferred ? liveRun.receipt.startupControls : liveRun.receipt.trials).push(row);
        if (deferred) liveRun.receipt.failures.push(...row.failures.map(failure => `Trial ${trial} deferred admission: ${failure}`));
        await save(liveRun);
        console.error(`[${liveRun.name}]`, trial, deferred ? "deferred admission" : comparison?.horizon ?? comparison?.engine ?? delaySeconds,
          row.failures.join(" | ") || "measured");
      }
      continue;
    }
    for (const [index, regime] of regimes.entries()) {
      // Balance order across repetitions and regimes to reduce warm-host bias.
      const offset = (trial - 1 + index) % MODES.length;
      const paired = (trial + index) % 2 ? runs : runs.toReversed();
      for (const mode of [...MODES.slice(offset), ...MODES.slice(0, offset)]) {
        for (const run of paired) {
          abort.signal.throwIfAborted();
          const row = await runTrial(browser, fixture, regime, mode, trial, abort.signal, run.receipt.plan);
          run.receipt.trials.push(row);
          await save(run);
          console.error("[playback-qualification]", run.name, trial, regime.id, mode, row.failures.join(" | ") || "measured");
        }
      }
    }
  }
  const healthyRegimes = new Set(liveRun ? [] : regimes.filter(regime => regime.healthyStart).map(regime => regime.id));
  for (const { receipt } of runs) {
    if (healthyRegimes.size && !receipt.trials.some(row => row.mode === "origin-only" && !row.failures.length &&
        healthyRegimes.has(row.regime) && row.viewers.some(viewer => Number.isFinite(viewer.timeTo4kMs)))) {
      receipt.failures.push("The healthy origin-only control never rendered a 3840×2160 frame.");
    }
  }
} catch (error) {
  for (const { receipt } of runs) receipt.failures.push(error.message);
} finally {
  const closeFailed = (resource, error) => {
    for (const { receipt } of runs) receipt.failures.push(resource + " close: " + error.message);
  };
  await browser?.close().catch(error => closeFailed("Browser", error));
  await fixture?.close().catch(error => closeFailed("Media", error));
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
  const finishedAt = new Date().toISOString();
  for (const run of runs) {
    run.receipt.finishedAt = finishedAt;
    run.receipt.summary = singleAdaptiveOriginTrial ? summarizeSingleAdaptiveOriginTrial(run.receipt) :
      peerRepairTrial ? summarizeAdaptivePeerRepair(run.receipt) :
      liveEngineComparison ? summarizeLiveEngineComparison(run.receipt) :
      liveAudienceHorizon ? summarizeLiveAudienceHorizon(run.receipt) :
      liveAudienceDelay ? summarizeLiveAudienceDelay(run.receipt) : summarizePlaybackQualification(run.receipt);
    if (pairedCandidate !== undefined) {
      run.receipt.summary.pairedGates = evaluatePairedPlaybackGates(run.receipt.summary, pairedCandidate);
    }
    await save(run);
  }
}
for (const { output, receipt } of runs) {
  const { execution, pairedGates, comparison, sustainedOutcome, adaptiveDeliveryOutcome, repairOutcome } = receipt.summary;
  console.log(JSON.stringify({ receipt: output, execution, pairedGates, sustainedOutcome, adaptiveDeliveryOutcome, repairOutcome,
    ...(liveEngineComparison ? {} : { comparison }) }, null, 2));
}
const measured = runs.every(({ receipt: { summary } }) => peerRepairTrial ? summary.repairOutcome.ok :
  liveEngineComparison || liveAudienceHorizon ? summary.execution.ok : liveAudienceDelay
  ? summary.execution.ok && ["pass", "fail"].includes(summary.comparison.matchedMedia.status)
  : summary.pairedGates?.ok ?? summary.execution.ok);
process.exitCode = measured ? 0 : 1;
