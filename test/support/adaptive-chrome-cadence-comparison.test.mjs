import assert from "node:assert/strict";
import test from "node:test";
import { summarizeAdaptiveChromeCadence } from "./adaptive-chrome-cadence-comparison.mjs";
import { cadenceFeature, inspectLiveCadenceLaunch, linuxHeadedDisplayArgs, linuxHeadlessDisplayArgs, liveDisabledFeatures, liveDisableFeaturesSwitch,
  playwrightDisabledFeatures, playwrightDisableFeaturesSwitch } from "./chrome-video-cadence.mjs";
import { fixtureDigest } from "./prepare-live-boundary-packagers.mjs";

const order = ["sapflow-stock-1", "sapflow-unthrottled-1", "ffmpeg-unthrottled-1", "ffmpeg-stock-1",
  "ffmpeg-stock-2", "ffmpeg-unthrottled-2", "sapflow-unthrottled-2", "sapflow-stock-2"];
const roles = ["donor", "audience"];
const sha = (hex = "a") => hex.repeat(64);
const byRole = value => Object.fromEntries(roles.map(role => [role, value(role)]));

function preparedFixture() {
  const geometry = [["hd", 1280, 720], ["uhd", 3840, 2160]];
  const inputs = geometry.map(([name, width, height]) => ({ name, width, height, sha256: sha(), audioSha256: sha(),
    keyframes: Array.from({ length: 160 }, () => ({ sha256: sha() })) }));
  const publications = Object.fromEntries(["sapflow", "ffmpeg"].map((packager, index) => [packager, geometry.map(([name]) => ({
    name, initFile: "init.mp4", initSha256: sha(), initBytes: 100, playlistSha256: sha(),
    segments: Array.from({ length: 159 }, (_, offset) => ({ sequence: offset + 7, bytes: 1000 + index, name: `${offset}.m4s`,
      sha256: sha(index ? "b" : "a"), keyframeSha256: sha() })),
  }))]));
  const fixtureSha256ByPackager = Object.fromEntries(Object.entries(publications).map(([packager, rows]) =>
    [packager, fixtureDigest(sha(), rows)]));
  const tools = Object.fromEntries(["sapflow", "ffmpeg", "rtmp-publish", "ffprobe"].map(name => [name, { sha256: sha() }]));
  return { version: 1, profile: "adaptive-audience", firstSequence: 7, snapshotSegments: 159, sourceSeconds: 320,
    segmentSeconds: 2, frameRate: 30, masterSha256: sha(), inputs, publications, fixtureSha256ByPackager, tools };
}

function cadence(role, cutoffEpochMs, fast) {
  const rate = fast ? 60 : 30;
  const pulls = rate * 15;
  const quantiles = (samples, center) => ({ samples, p05Ms: center - 1, p50Ms: center, p95Ms: center + 1 });
  return { role, complete: true, dataLossOccurred: false, omittedEvents: 0, invalidDeadlineEvents: 0, invalidIntervals: 0, reasons: [],
    window: { startEpochMs: cutoffEpochMs - 15_000, cutoffEpochMs, durationMs: 15_000, clockDeltaMs: 0,
      coverageBeforeMs: 2900, coverageAfterMs: 100 },
    cadence: { pulls, pullRateHz: rate, pullSpanMs: 15_000 - 1000 / rate, pullsBySecond: Array(15).fill(rate),
      pullIntervals: quantiles(pulls - 1, 1000 / rate), deadlineWidths: quantiles(pulls, 1000 / rate),
      rendererSelections: pulls, uniqueSelectedFrames: 450, compositorFrames: 450 } };
}

function viewer(role, start, cutoff, setting, drops) {
  const startEpochMs = start + 40;
  const config = { maxBufferLength: role === "donor" ? 20 : 6, maxMaxBufferLength: role === "donor" ? 30 : 6,
    liveSyncDuration: 8, enableWorker: true, autoLevelEnabled: true };
  const current = { videoDecoder: "FFmpegVideoDecoder", platformVideoDecoder: false, renderer: "RendererImpl" };
  const lastFrameEpochMs = cutoff - 30;
  const sample = (elapsed, droppedFrames) => ({ atEpochMs: start + elapsed, mediaTime: elapsed / 1000,
    width: 3840, height: 2160, nativeDecodedFrames: elapsed, presentedFrames: elapsed - droppedFrames, droppedFrames });
  const visibility = { documentState: "visible", videoCssVisible: true, videoIntersection: 1 };
  return { role, engine: "hls.js 1.7.3", mode: "off", serving: false, core: "off", connected: 0,
    warmAheadEnabled: false, steadyPeerWindow: false, verifiedPeerBytes: 0, uploadedBytes: 0, pageErrors: [],
    startEpochMs, firstFrameEpochMs: start + 200, firstFrameMs: 160, timeTo4kMs: 2200,
    captureEpochMs: cutoff + 30, targetLatencyMs: 8000, visibleThroughout: true, visibility: { atClick: visibility, atCapture: visibility },
    liveLagSamples: Array.from({ length: 300 }, (_, index) => ({ atEpochMs: start + 200 + 1000 * index, latencyMs: 8200 })),
    fourKWindow: { horizonMs: 300_000, coveredMs: 300_000, fourKMs: 297_500 },
    stalls: 0, stalledMs: 0, droppedFrames: drops, fatalErrors: 0, totalVideoFrames: 299_980, presentedFrames: 299_980 - drops,
    observationQuality: { lastFrameEpochMs, lastDroppedFrames: drops, terminalDroppedFrames: drops, cutoffUncertainDrops: 0,
      positiveAudio: true, inViewportThroughout: true, nativeErrors: 0 },
    frameDropDiagnostics: { samples: 9000, baselineDrops: 0, counterResets: 0, lastSampleEpochMs: lastFrameEpochMs,
      unbracketedTerminalDelta: 0, windowTiming: { startEpochMs, cutoffEpochMs: cutoff, overflowDrops: 0, unlocatedDrops: 0,
        bucketMs: 1000, bucketCapacity: 300, observedDrops: drops, increases: drops ? 1 : 0,
        buckets: drops ? [{ index: 287, drops, increases: 1, boundarySpanningDrops: 0 }] : [] } },
    frameCadence: { samples: [sample(200, 0), sample(284_100, 0), sample(285_100, 0)], finalSample: sample(299_971, drops) },
    chromeCadence: cadence(role, cutoff, setting === "unthrottled"),
    chromeMediaDiagnostics: { status: "observed", omittedPlayerNotifications: 0, players: [{ current, omittedEvents: 0,
      events: [{ kind: "properties", changes: current }] }] },
    acquisitionHorizon: { mounts: 1, dropped: 0, initial: config, terminal: config, ladder: [[1280, 720], [3840, 2160]],
      dropSegments: { omitted: 0, detached: false, publicationEpochMs: start, cutoffEpochMs: cutoff,
        rows: Array.from({ length: 150 }, (_, index) => ({ atEpochMs: start + 100 + 2000 * index, level: 1, sequence: 10 + index,
          cc: 0, ranges: [[2 * index, 2 * index + 2]] })) } } };
}

function qdisc(time) {
  return { ok: true, operation: "readback", namespaceInode: "owned", interfaces: ["lo", "peer0"],
    profile: { id: "fixture-donor-peer-link-10mbit", capBitsPerSecond: 10_000_000, device: "peer0",
      selector: { direction: "egress", traffic: "all" } }, qdiscReadStartedEpochMs: time, qdiscReadFinishedEpochMs: time + 1,
    qdiscs: [{ root: true, handle: "10:", kind: "tbf", bytes: 0, packets: 0, drops: 0, overlimits: 0 }] };
}

function campaign({ drops = 0 } = {}) {
  const fixture = preparedFixture(), receipts = {};
  for (const [index, id] of order.entries()) {
    const [packager, setting] = id.split("-");
    const stock = setting === "stock", browserVersion = "159.0.0.1";
    const start = 1_800_000_000_000 + index * 310_000, cutoffEpochMs = start + 300_000;
    const fixtureSha256 = fixture.fixtureSha256ByPackager[packager];
    const objects = fixture.publications[packager].flatMap(({ initBytes, segments }, level) =>
      [[level, null, initBytes], ...segments.map(({ sequence, bytes }) => [level, sequence, bytes])]);
    const accepted = objects.flatMap(([level, sequence, bytes], id) => level === 1 && sequence >= 10 && sequence < 160 ? [[id, bytes]] : []);
    const timeline = Array.from({ length: 150 }, (_, index) => ({ atEpochMs: start + 2000 * index, driftMs: 0,
      publishedSegments: 8 + index, firstSequence: 7 + index, lastSequence: 14 + index }));
    const viewers = roles.map(role => viewer(role, start, cutoffEpochMs, setting, stock && role === "audience" ? drops : 0));
    const egress = { before: { qdisc: qdisc(start - 10) }, after: { qdisc: qdisc(cutoffEpochMs + 10) },
      paths: byRole(() => ({ status: "no-connection", supported: true, terminalRead: { sampled: true, cutoffEpochMs },
        dropped: 0, alternateWithData: false, observations: [] })), teardown: { ok: true, namespacesRemoved: 2 },
      browserVersions: byRole(() => browserVersion), browserSha256: byRole(() => sha()), adaptiveChromeCadence: byRole(() => ({
        status: "verified", cadence: setting, automationEnabled: true, disableFeatureSwitchCount: 2, temporaryProfileArgs: 1,
        disabledFeatures: stock ? [...liveDisabledFeatures] : [...liveDisabledFeatures, cadenceFeature],
        shadowedDisabledFeatures: [...playwrightDisabledFeatures], otherArgsSha256: sha(),
      })) };
    const roomHttp = { viewers: roles.map(role => ({ role, originBodyBytes: accepted.reduce((sum, row) => sum + row[1], 0),
      originIncompleteBytes: 0, originRequests: accepted.length, matchedMedia: { accepted: structuredClone(accepted), http: accepted.map(row => [...row, 1]),
        acceptedBefore: accepted.length, acceptedAfter: accepted.length } })) };
    receipts[id] = { v: 1, kind: "relayswarm-adaptive-chrome-cadence-trial", source: { commit: "f".repeat(40), dirty: false },
      startedAt: new Date(start - 100).toISOString(), finishedAt: new Date(cutoffEpochMs + 100).toISOString(), failures: [],
      environment: { platform: "linux", kernel: "7.0", arch: "x64", viewport: { width: 1280, height: 1440 },
        browser: "headless Chromium", browserVersion, chromeSha256: sha(), adaptiveChromeCadence: setting },
      playbackPackager: { name: packager, fixtureSha256 },
      media: { kind: "live", container: "fmp4", durationSeconds: 318, segmentSeconds: 2, frameRate: 30, sha256: fixtureSha256,
        packager, packagerBinarySha256: sha(), encoderBinarySha256: sha(), objects },
      plan: { chromeCadence: setting, chromeCadenceTailMs: 15_000, profile: "equal-peer-egress", repeats: 1, sustained: true,
        adaptiveDelivery: true, observationMs: 300_000, engines: ["origin"], packagerOrigin: packager, warmAhead: false, originMedia: "unpaced",
        targetLatencySeconds: byRole(() => 8), audienceForwardBufferSeconds: [6, 6] },
      summary: { execution: { ok: true } }, trials: [{ trial: 1, engine: "origin", delaySeconds: 0, failures: [], egress, cutoffEpochMs,
        viewers, roomHttp, startSpreadMs: 0, publication: { publicationEpochMs: start, totalSegments: 159, publishedSegments: 157,
          segmentMs: 2000, timeline, error: null, exhausted: false } }] };
  }
  return { fixture, order, receipts };
}

function displayCampaign(drops = 0) {
  const input = campaign({ drops });
  const receipts = {};
  const displayOrder = input.order.map(id => {
    const mode = id.includes("-unthrottled-") ? "headed" : "headless";
    const displayId = id.replace(/-(?:stock|unthrottled)-/u, `-${mode}-`);
    const receipt = input.receipts[id];
    receipt.plan.chromeCadence = "stock";
    receipt.plan.chromeDisplayMode = mode;
    receipt.environment.adaptiveChromeCadence = "stock";
    receipt.environment.browser = `${mode} Chromium`;
    const row = receipt.trials[0];
    for (const viewer of row.viewers) {
      viewer.chromeCadence = cadence(viewer.role, row.cutoffEpochMs, false);
      Object.assign(row.egress.adaptiveChromeCadence[viewer.role], {
        cadence: "stock", displayMode: mode, disabledFeatures: [...liveDisabledFeatures],
        displayArgs: [...(mode === "headless" ? linuxHeadlessDisplayArgs : linuxHeadedDisplayArgs)],
      });
    }
    receipts[displayId] = receipt;
    return displayId;
  });
  return { fixture: input.fixture, order: displayOrder, receipts, display: true };
}

test("keeps strict quality separate from like-for-like drop and native tail evidence", () => {
  const scored = summarizeAdaptiveChromeCadence(campaign({ drops: 2 }));
  assert.equal(scored.comparable, true);
  assert.equal(scored.cadenceContrast, true);
  assert.equal(scored.strictPlayback, false);
  assert.deepEqual(scored.strictPlaybackBySetting, { stock: false, unthrottled: true });
  assert.equal(scored.dropOutcome, "reduced");
  assert.equal(scored.verifiedDropReduction, true);
  assert.deepEqual(scored.dropsBySetting.stock, { inWindow: 8, terminal: 8, cutoffUncertain: 0,
    tail: { dropsAtLeast: 8, dropsAtMost: 8 } });
  assert.equal(scored.comparison.unthrottledMinusStockDrops, -8);
  assert.deepEqual(scored.pairs[0].viewers[1].unthrottledMinusStockTailDropBounds, [-2, -2]);
});

test("complete no-contrast and clean-stock cases do not establish a reduction", () => {
  const clean = summarizeAdaptiveChromeCadence(campaign());
  assert.equal(clean.cadenceContrast, true);
  assert.equal(clean.dropOutcome, "no-stock-drops");
  assert.equal(clean.verifiedDropReduction, false);
  const unchanged = campaign({ drops: 2 });
  const row = unchanged.receipts["sapflow-unthrottled-1"].trials[0];
  row.viewers[0].chromeCadence = cadence("donor", row.cutoffEpochMs, false);
  const scored = summarizeAdaptiveChromeCadence(unchanged);
  assert.equal(scored.comparable, true);
  assert.equal(scored.cadenceContrast, false);
  assert.equal(scored.verifiedDropReduction, false);
});

test("incompatible Chrome flags, incomplete trace or changed appended PTS withhold direction", () => {
  const invalid = campaign({ drops: 2 });
  const stock = invalid.receipts["sapflow-stock-1"].trials[0];
  const treatment = invalid.receipts["ffmpeg-unthrottled-1"].trials[0];
  stock.egress.adaptiveChromeCadence.donor.otherArgsSha256 = sha("b");
  stock.viewers[0].chromeCadence.cadence.pullsBySecond[0]--;
  treatment.viewers[1].acquisitionHorizon.dropSegments.rows[0].ranges[0][0] += 0.1;
  const scored = summarizeAdaptiveChromeCadence(invalid);
  assert.equal(scored.comparable, false);
  assert.equal(scored.pairs[2].viewers[1].sameMedia, false);
  assert.equal(scored.runs[0].viewers[0].native.valid, false);
  assert.equal(scored.dropsBySetting.stock.inWindow, 8);
  assert.equal(scored.comparison.unthrottledMinusStockDrops, null);
  assert.equal(scored.verifiedDropReduction, false);
});

test("a terminal drop outside the last sampled callback stays separate from in-window counts", () => {
  const uncertain = campaign({ drops: 2 });
  const { viewers } = uncertain.receipts["sapflow-stock-1"].trials[0];
  viewers[1].observationQuality.terminalDroppedFrames++;
  viewers[1].observationQuality.cutoffUncertainDrops = 1;
  viewers[1].frameDropDiagnostics.unbracketedTerminalDelta = 1;
  const scored = summarizeAdaptiveChromeCadence(uncertain);
  assert.equal(scored.comparable, true);
  assert.equal(scored.dropsBySetting.stock.cutoffUncertain, 1);
  assert.equal(scored.dropsBySetting.stock.inWindow, 8);
  assert.equal(scored.dropsBySetting.stock.terminal, 9);
  assert.equal(scored.verifiedDropReduction, false);
  assert.equal(scored.pairs[0].viewers[1].unthrottledMinusStockTailDropBounds, null);
});

test("requires measured lag parity in both roles while retaining strict and raw results", () => {
  const input = campaign({ drops: 2 });
  const { viewers } = input.receipts["sapflow-unthrottled-1"].trials[0];
  for (const sample of viewers[1].liveLagSamples) sample.latencyMs += 1000;
  const boundary = summarizeAdaptiveChromeCadence(input);
  assert.equal(boundary.comparable, true);
  assert.equal(boundary.verifiedDropReduction, true);
  assert.deepEqual(boundary.pairs[0].viewers[1].lag, { p50DifferenceMs: 1000, p95DifferenceMs: 1000 });

  for (const sample of viewers[1].liveLagSamples.slice(-30)) sample.latencyMs++;
  const mismatch = summarizeAdaptiveChromeCadence(input);
  assert.equal(mismatch.pairs[0].comparableLag, false);
  assert.deepEqual(mismatch.pairs[0].viewers[1].lag, { p50DifferenceMs: 1000, p95DifferenceMs: 1001 });
  assert.equal(mismatch.verifiedDropReduction, false);
  assert.equal(mismatch.dropsBySetting.stock.inWindow, 8);
  assert.deepEqual(mismatch.strictPlaybackBySetting, { stock: false, unthrottled: true });

  viewers[0].liveLagSamples = [];
  const missing = summarizeAdaptiveChromeCadence(input);
  assert.equal(missing.pairs[0].viewers[0].lag, null);
  assert.equal(missing.comparable, false);
  assert.equal(missing.verifiedDropReduction, false);
});

test("compares two stock Chrome display modes without requiring a native cadence change", () => {
  const scored = summarizeAdaptiveChromeCadence(displayCampaign(2));
  assert.equal(scored.kind, "relayswarm-adaptive-chrome-display-comparison");
  assert.equal(scored.comparable, true);
  assert.equal(scored.verifiedDropReduction, true);
  assert.equal(scored.dropOutcome, "reduced");
  assert.deepEqual(scored.strictPlaybackBySetting, { headless: false, headed: true });
  assert.equal(scored.comparison.headedMinusHeadlessDrops, -8);
  assert.equal(scored.runs[0].viewers[0].native.cadence.pullRateHz, 30);
  assert.equal(scored.runs[1].viewers[0].native.cadence.pullRateHz, 30);
  assert.equal(scored.pairs[0].headless, "sapflow-headless-1");
  assert.equal(scored.pairs[0].headed, "sapflow-headed-1");
  assert.deepEqual(scored.pairs[0].viewers[1].headedMinusHeadlessTailDropBounds, [-2, -2]);
  const clean = summarizeAdaptiveChromeCadence(displayCampaign());
  assert.equal(clean.strictPlayback, true);
  assert.equal(clean.dropOutcome, "no-headless-drops");
  assert.equal(clean.verifiedDropReduction, false);
});

test("display results require both seats to witness the assigned stock Chrome mode", () => {
  const input = displayCampaign(2);
  const headed = input.receipts["sapflow-headed-1"].trials[0];
  const headless = input.receipts["ffmpeg-headless-1"].trials[0];
  headed.egress.adaptiveChromeCadence.audience.displayMode = "headless";
  headless.egress.adaptiveChromeCadence.donor.disabledFeatures.push(cadenceFeature);
  const invalid = summarizeAdaptiveChromeCadence(input);
  assert.equal(invalid.comparable, false);
  assert.equal(invalid.verifiedDropReduction, false);
  assert.equal(invalid.comparison.headedMinusHeadlessDrops, null);
  assert.equal(invalid.dropsBySetting.headless.inWindow, 8);
  assert.deepEqual(invalid.strictPlaybackBySetting, { headless: false, headed: true });
});

test("validates Chrome's Linux X11 and headless arguments before comparing the remaining command line", () => {
  const argv = ["chrome", playwrightDisableFeaturesSwitch, liveDisableFeaturesSwitch("stock"),
    "--enable-automation", "--enable-unsafe-swiftshader", "--user-data-dir=/tmp/pw-profile", "--window-size=1360,1550"];
  const headed = inspectLiveCadenceLaunch([...argv, "--ozone-platform=x11"], "stock", "headed");
  const headlessArgv = [...argv, "--headless", "--noerrdialogs", "--ozone-platform=headless",
    "--ozone-override-screen-size=800,600", "--use-gl=angle", "--use-angle=swiftshader-webgl"];
  const headless = inspectLiveCadenceLaunch(headlessArgv, "stock", "headless");
  assert.equal(headed.status, "verified");
  assert.equal(inspectLiveCadenceLaunch(argv, "stock", "headed").status, "mismatch");
  assert.equal(headless.status, "verified");
  assert.equal(headless.otherArgsSha256, headed.otherArgsSha256);
  assert.equal(inspectLiveCadenceLaunch(headlessArgv.slice(0, -1), "stock", "headless").status, "mismatch");
  const wrongGpu = inspectLiveCadenceLaunch([...headlessArgv.slice(0, -2), "--disable-gpu"], "stock", "headless");
  assert.equal(wrongGpu.status, "mismatch");
  assert.equal(wrongGpu.displayArgs, null);
  assert.ok(wrongGpu.observedDisplayArgs.includes("--disable-gpu"));
  const wrongHeaded = inspectLiveCadenceLaunch([...argv, "--ozone-platform=x11", "--use-gl=/private/local-file"], "stock", "headed");
  assert.equal(wrongHeaded.status, "mismatch");
  assert.deepEqual(wrongHeaded.observedDisplayArgs, ["--ozone-platform=x11", "--use-gl=<unrecognised>"]);
  assert.equal(JSON.stringify(wrongHeaded).includes("/private/local-file"), false);
  assert.notEqual(inspectLiveCadenceLaunch([...headlessArgv, "--window-size=1200,1200"], "stock", "headless").otherArgsSha256,
    headed.otherArgsSha256);
});
