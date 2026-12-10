import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { installPlaybackFrameDrops } from "./support/playback-frame-drops.mjs";
import { playbackNativeTraceMarker, startPlaybackNativeMediaTrace } from "./support/playback-native-media-trace.mjs";

const { values } = parseArgs({ options: { chrome: { type: "string" }, fixture: { type: "string" }, receipt: { type: "string" },
  "compare-begin-frame-cadence": { type: "boolean" } } });
for (const key of ["chrome", "fixture", "receipt"]) assert.ok(values[key], "--" + key + " is required");
const windowMs = 20_000, frameSeconds = 1 / 30;
const primaryRole = "donor", additionalRole = "audience";
const engines = ["sapflow", "ffmpeg"];
const order = [["sapflow", 1], ["sapflow", 2], ["ffmpeg", 2], ["ffmpeg", 1]];
const compareCadence = values["compare-begin-frame-cadence"] === true;
const cadenceFeature = "OnBeginFrameThrottleVideo";
const cadenceModes = ["stock", "unthrottled"];
const cadenceOrder = engines.flatMap(engine => cadenceModes.map(mode => [engine, 2, mode]));
const cadenceWindowStartMs = 1000;
const cadenceFirstFrameToleranceSeconds = frameSeconds + 0.001;
const cadenceGate = { minimumStockRateHz: 25, minimumRateRatio: 1.5, maximumIntervalRatio: 0.75 };
const viewport = { width: 1280, height: 1440 };
const browserArgs = ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"];
// Playwright 1.63.0 uses one switch. A second switch can shadow its entire list.
const disableFeaturePrefix = "--disable-features=";
const stockDisableFeatures = disableFeaturePrefix + [
  "AvoidUnnecessaryBeforeUnloadCheckSync", "DestroyProfileOnBrowserClose", "DialMediaRouteProvider", "GlobalMediaControls",
  "HttpsUpgrades", "LensOverlay", "MediaRouter", "PaintHolding", "ThirdPartyStoragePartitioning",
  "BlockOriginHeaderModificationOnRedirect", "Translate", "AutoDeElevate", "OptimizationHints",
  "msForceBrowserSignIn", "msEdgeUpdateLaunchServicesPreferredVersion",
].join(",");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = createHash("sha256");
for await (const data of createReadStream(values.chrome)) digest.update(data);
const git = (...args) => execFileSync("git", args, { cwd: new URL("..", import.meta.url), encoding: "utf8" }).trim();
const source = { commit: git("rev-parse", "HEAD"), clean: !git("status", "--porcelain") };
const fixtureBytes = await readFile(join(values.fixture, "fixture.json"));
const fixture = JSON.parse(fixtureBytes);
assert.ok(fixture.scope === "frozen UHD published segments" && fixture.firstSequence === 11 &&
  fixture.snapshotSegments === 12 && fixture.segmentSeconds === 2 && fixture.frameRate === 30);
const sourceClip = fixture.inputs[0];
assert.ok(fixture.inputs.length === 1 && sourceClip.name === "uhd" && sourceClip.width === 3840 && sourceClip.height === 2160);
const receipt = { version: 1, scope: "frozen UHD direct MSE", windowMs, source, fixtureSha256: hash(fixtureBytes),
  sourceSha256: sourceClip.sha256, chromeSha256: digest.digest("hex"), native: fixture.tools, arms: [], ok: false };

// Use the actual AVCDecoderConfigurationRecord inside the packaged init.
async function loadClip(engine) {
  const [clip] = fixture.publications[engine];
  assert.ok(clip.name === "uhd" && clip.segments.length === fixture.snapshotSegments);
  assert.match(clip.initFile, /^[a-f0-9]{12}_init\d*\.mp4$/u);
  const directory = join(values.fixture, engine, clip.name);
  const init = await readFile(join(directory, clip.initFile));
  assert.equal(hash(init), clip.initSha256);
  const avc = init.indexOf("avcC");
  assert.ok(avc >= 4 && init[avc + 4] === 1 && init.readUInt32BE(avc - 4) >= 15 && init.length >= avc + 8,
    "Expected an AVC decoder configuration record");
  const mime = 'video/mp4; codecs="avc1.' + init.subarray(avc + 5, avc + 8).toString("hex") + ',mp4a.40.2"';
  const segments = await Promise.all(clip.segments.map(async (segment, index) => {
    assert.equal(segment.sequence, fixture.firstSequence + index);
    assert.equal(segment.keyframeSha256, sourceClip.keyframes[4 + index].sha256);
    assert.match(segment.name, /^[a-f0-9]{12}_seg\d+\.mp4$/u);
    const body = await readFile(join(directory, segment.name));
    assert.equal(body.length, segment.bytes);
    assert.equal(hash(body), segment.sha256);
    return body;
  }));
  return { mime, bodies: [init, ...segments], initSha256: clip.initSha256, segments: clip.segments };
}

// Serialised into two fresh browser contexts. Every fetch and append finishes
// before either page can start its timed observation.
async function preparePage({ mime, objects, marker, windowMs, cadence }) {
  if (!MediaSource.isTypeSupported(mime)) throw new Error("Chrome rejected " + mime);
  const event = (target, name) => new Promise((resolve, reject) => {
    const listeners = new AbortController();
    target.addEventListener(name, () => { listeners.abort(); resolve(); }, { signal: listeners.signal });
    target.addEventListener("error", () => { listeners.abort(); reject(new Error("Media failed waiting for " + name)); }, { signal: listeners.signal });
  });
  const video = document.querySelector("video"), start = document.querySelector("button");
  const source = new MediaSource();
  const opened = event(source, "sourceopen");
  video.src = URL.createObjectURL(source);
  await opened;
  const buffer = source.addSourceBuffer(mime);
  if (buffer.mode !== "segments") throw new Error("Expected original segment timestamps");
  for (let index = 0; index < objects; index++) {
    const response = await fetch("/clip/" + index, { cache: "no-store" });
    if (!response.ok) throw new Error("Missing frozen media object " + index);
    const bytes = await response.arrayBuffer();
    const updated = event(buffer, "updateend");
    buffer.appendBuffer(bytes);
    await updated;
  }
  source.endOfStream();
  // The video is paused while primed. Seek with the packaged timestamps and
  // wait for the first usable frame so timed playback has no remaining appends.
  if (video.readyState < 1) await event(video, "loadedmetadata");
  if (video.buffered.length !== 1) throw new Error("Expected a single contiguous buffer");
  const from = video.buffered.start(0), end = video.buffered.end(0);
  if (end - from < windowMs / 1000 + 2) throw new Error("The buffer does not cover the playback window");
  if (Math.abs(video.currentTime - from) > 0.001) {
    const seeked = event(video, "seeked");
    video.currentTime = from;
    await seeked;
  }
  if (video.readyState < 2) await event(video, "loadeddata");
  const baseline = video.getVideoPlaybackQuality();
  const clock = () => performance.timeOrigin + performance.now();
  const setup = { from, end, paused: video.paused, width: video.videoWidth, height: video.videoHeight,
    preparedAtEpochMs: clock(), readyState: video.readyState, drops: baseline.droppedVideoFrames,
    audioBytes: video.webkitAudioDecodedByteCount,
    ...(cadence && { startPositionSeconds: video.currentTime,
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio } }) };
  const counters = { waiting: 0, errors: 0, hidden: false, frames: 0, maxGapMs: 0 };
  const visible = () => {
    const bounds = video.getBoundingClientRect();
    return document.visibilityState === "visible" && bounds.bottom > 0 && bounds.top < innerHeight &&
      bounds.right > 0 && bounds.left < innerWidth;
  };
  let witness;
  start.addEventListener("click", click => {
    const mark = performance.mark(marker);
    const at = performance.timeOrigin + mark.startTime, cutoff = at + windowMs;
    witness = { at, cutoff, trusted: click.isTrusted && navigator.userActivation.isActive, first: null, last: null };
    const drops = window.createPlaybackFrameDrops(video, at, cutoff);
    video.addEventListener("waiting", () => { if (clock() <= cutoff) counters.waiting++; });
    video.addEventListener("error", () => { if (clock() <= cutoff) counters.errors++; });
    document.addEventListener("visibilitychange", () => { if (clock() <= cutoff) counters.hidden ||= !visible(); });
    const frame = (now, metadata) => {
      const atEpochMs = performance.timeOrigin + now;
      if (atEpochMs > cutoff) return;
      const row = { atEpochMs, time: metadata.mediaTime, width: metadata.width, height: metadata.height };
      witness.first ??= row;
      if (witness.last) counters.maxGapMs = Math.max(counters.maxGapMs, atEpochMs - witness.last.atEpochMs);
      witness.last = row;
      counters.frames++;
      counters.hidden ||= !visible();
      drops.observe(now, metadata);
      video.requestVideoFrameCallback(frame);
    };
    video.requestVideoFrameCallback(frame);
    window.frozenPlaybackDrops = count => drops.snapshot(count);
    video.play().catch(error => { witness.playError = error.message; });
  }, { once: true });
  window.frozenPlaybackSample = () => {
    const sampledAt = clock();
    const { droppedVideoFrames } = video.getVideoPlaybackQuality();
    return { setup, witness, sampledAt, counters, visible: visible(), paused: video.paused,
      currentTime: video.currentTime, audioBytes: video.webkitAudioDecodedByteCount, droppedVideoFrames,
      frameDrops: window.frozenPlaybackDrops?.(droppedVideoFrames) };
  };
  return setup;
}

async function observePage(browser, base, clip, role, cadence) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.addInitScript(installPlaybackFrameDrops);
  const session = await context.newCDPSession(page);
  const players = new Map();
  session.on("Media.playerPropertiesChanged", ({ playerId, properties }) => {
    const state = players.get(playerId) ?? {};
    for (const { name, value } of properties) if (/decoder|platform|pipeline|resolution/iu.test(name)) state[name] = value;
    players.set(playerId, state);
  });
  await session.send("Media.enable");
  await page.goto(base);
  await Promise.race([
    page.evaluate(preparePage, { mime: clip.mime, objects: clip.bodies.length, marker: playbackNativeTraceMarker(role), windowMs, cadence }),
    pause(15_000, null, { ref: false }).then(() => { throw new Error("Frozen clip preparation timed out"); }),
  ]);
  const button = await page.getByRole("button").boundingBox({ timeout: 2000 });
  assert.ok(button?.width > 0 && button.height > 0, "Expected a visible Start control");
  return { page, role, button, players };
}

function inspectFramePath(events, traceStart) {
  const seconds = Array.from({ length: windowMs / 1000 }, () =>
    ({ deadlines: 0, renderCalls: 0, newSelections: 0, repeatSelections: 0, compositorFrames: 0,
      submitAttempts: 0, droppedFrames: 0 }));
  const selected = new Set(), composited = new Set(), attempted = new Set();
  for (const [name, , , ts, data] of events) {
    const index = Math.min(seconds.length - 1, Math.floor((ts - traceStart) / 1_000_000));
    const second = seconds[index];
    if (name === "VideoFramesDropped" && Number.isSafeInteger(data.count)) second.droppedFrames += data.count;
    if (name === "VideoFrameCompositor::UpdateCurrentFrame") second.deadlines++;
    const pts = data.framePtsUs;
    if (!Number.isSafeInteger(pts)) continue;
    if (name === "VideoRendererImpl::Render") {
      second.renderCalls++;
      if (selected.has(pts)) second.repeatSelections++;
      else { selected.add(pts); second.newSelections++; }
    } else if (name === "VideoFrameCompositor::SetCurrentFrame") {
      composited.add(pts);
      second.compositorFrames++;
    } else if (name === "VideoFrameSubmitter::SubmitFrame") {
      attempted.add(pts);
      second.submitAttempts++;
    }
  }
  const reachedCompositor = [...selected].filter(pts => composited.has(pts));
  return { seconds, selected: selected.size, reachedCompositor: reachedCompositor.length,
    reachedSubmitAttempt: reachedCompositor.filter(pts => attempted.has(pts)).length };
}

function inspectCadence(events, traceStart) {
  const steadyStart = traceStart + cadenceWindowStartMs * 1000;
  const steadyEvents = events.filter(([, , , timestamp]) => timestamp >= steadyStart);
  const pulls = steadyEvents.filter(([name]) => name === "VideoFrameCompositor::UpdateCurrentFrame");
  const gaps = pulls.slice(1).map(([, , , timestamp], index) => timestamp - pulls[index][3]);
  const widths = pulls.map(([, , , , data]) => data.deadlineMaxUs - data.deadlineMinUs);
  const stats = values => {
    const sorted = values.filter(value => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
    const quantile = p => sorted.length ? sorted[Math.floor((sorted.length - 1) * p)] / 1000 : null;
    return { samples: sorted.length, p05Ms: quantile(0.05), p50Ms: quantile(0.5), p95Ms: quantile(0.95) };
  };
  const first = pulls[0]?.[3], last = pulls.at(-1)?.[3];
  const selections = steadyEvents.filter(([name]) => name === "VideoRendererImpl::Render");
  return {
    pulls: pulls.length, steadyWindowMs: windowMs - cadenceWindowStartMs,
    pullSpanMs: pulls.length > 1 ? (last - first) / 1000 : null,
    pullRateHz: pulls.length / ((windowMs - cadenceWindowStartMs) / 1000),
    pullIntervals: stats(gaps), deadlineWidths: stats(widths),
    rendererSelections: selections.length,
    uniqueSelectedFrames: new Set(selections.map(([, , , , data]) => data.framePtsUs).filter(Number.isSafeInteger)).size,
    compositorSubmissions: steadyEvents.filter(([name, , , , data]) => name === "Pre-submit buffering" && data.phase === "e").length,
  };
}

function inspectWindow(sample, nativeTrace, role, cadence) {
  const { witness, setup, counters, audioBytes, droppedVideoFrames, sampledAt } = sample;
  const marks = nativeTrace.events.filter(([name]) => name === playbackNativeTraceMarker(role));
  if (!witness || marks.length !== 1) return { exposure: false, strict: false };
  const [, rendererPid, , traceStart] = marks[0];
  const traced = nativeTrace.events.filter(([, pid, , ts]) => pid === rendererPid && ts >= traceStart && ts <= traceStart + windowMs * 1000);
  const traceComplete = nativeTrace.dataLossOccurred === false && nativeTrace.omittedEvents === 0;
  const nativeDropRows = traced.filter(([name]) => name === "VideoFramesDropped");
  const renderCalls = traced.filter(([name]) => name === "VideoRendererImpl::Render").length;
  const exposure = witness.trusted && setup.paused && setup.readyState >= 2 && setup.end - setup.from >= windowMs / 1000 + 2 &&
    witness.first?.time >= setup.from - frameSeconds && witness.first?.time <= setup.from + 2 * frameSeconds &&
    witness.first.width === 3840 && witness.first.height === 2160 &&
    witness.last?.time - witness.first.time >= windowMs / 1000 - 1.5 && audioBytes > setup.audioBytes &&
    sampledAt >= witness.cutoff && sampledAt - witness.cutoff <= 750 && renderCalls >= 450 && !sample.paused &&
    !counters.hidden && sample.visible;
  const nativeDrops = nativeDropRows.reduce((count, [, , , , data]) => count + data.count, 0);
  return { exposure, rendererPid, renderCalls, nativeDrops,
    ...(traceComplete && { framePath: inspectFramePath(traced, traceStart) }),
    ...(cadence && traceComplete && { cadence: inspectCadence(traced, traceStart) }),
    strict: exposure && !witness.playError && counters.frames >= 450 &&
    droppedVideoFrames === 0 && nativeDrops === 0 && counters.waiting === 0 && counters.errors === 0 && counters.maxGapMs < 500 };
}

function inspectLaunch(args, expectedDisableSwitch) {
  const observed = args.filter(arg => arg === "--disable-features" || arg.startsWith(disableFeaturePrefix));
  const enableFeatures = args.filter(arg => arg.startsWith("--enable-features="));
  const automationEnabled = args.includes("--enable-automation");
  const otherArgs = args.slice(1).filter(arg => !observed.includes(arg))
    .map(arg => arg.startsWith("--user-data-dir=") ? "--user-data-dir=<temporary>" : arg);
  return {
    automationEnabled, disableFeatureSwitch: observed.length === 1 ? observed[0] : null,
    disableFeatureSwitchCount: observed.length, otherArgsSha256: hash(JSON.stringify(otherArgs)),
    verified: automationEnabled && observed.length === 1 && observed[0] === expectedDisableSwitch &&
      enableFeatures.every(arg => !arg.includes(cadenceFeature)),
  };
}

function compareCadenceViewers(stock, unthrottled) {
  const a = stock?.cadence, b = unthrottled?.cadence;
  const complete = cadence => cadence && cadence.pulls > 1 && cadence.pullIntervals.samples === cadence.pulls - 1 &&
    cadence.deadlineWidths.samples === cadence.pulls && cadence.pullSpanMs >= cadence.steadyWindowMs - 500 &&
    cadence.compositorSubmissions > 0;
  const witnessed = Boolean(complete(a) && complete(b) && a.pullRateHz >= cadenceGate.minimumStockRateHz &&
    b.pullRateHz >= a.pullRateHz * cadenceGate.minimumRateRatio &&
    b.pullIntervals.p50Ms <= a.pullIntervals.p50Ms * cadenceGate.maximumIntervalRatio &&
    b.deadlineWidths.p50Ms <= a.deadlineWidths.p50Ms * cadenceGate.maximumIntervalRatio);
  const dropCounts = viewer => viewer?.sample ? {
    dom: viewer.sample.droppedVideoFrames, native: viewer.nativeDrops,
    windowObserved: viewer.sample.frameDrops?.windowTiming?.observedDrops ?? null,
  } : null;
  return { witnessed, stockDrops: dropCounts(stock), unthrottledDrops: dropCounts(unthrottled) };
}

function summarizeCadence(arms) {
  const roles = [primaryRole, additionalRole];
  const sameStarts = engines.every(engine => {
    const cohort = arms.filter(arm => arm.engine === engine);
    return roles.every(role => {
      const viewers = cohort.map(arm => arm.viewers?.find(viewer => viewer.role === role));
      const first = viewers.map(viewer => viewer?.sample.witness?.first?.time);
      const setup = viewers[0]?.sample.setup;
      return setup && first.every(Number.isFinite) && Math.max(...first) - Math.min(...first) <= cadenceFirstFrameToleranceSeconds &&
        viewers.every(viewer => viewer?.sample.setup.from === setup.from && viewer.sample.setup.end === setup.end &&
          Number.isFinite(viewer.sample.setup.startPositionSeconds) &&
          Math.abs(viewer.sample.setup.startPositionSeconds - setup.startPositionSeconds) <= 0.001 &&
          viewer.sample.setup.viewport?.width === viewport.width && viewer.sample.setup.viewport.height === viewport.height &&
          Number.isFinite(viewer.sample.setup.viewport.devicePixelRatio) &&
          viewer.sample.setup.viewport.devicePixelRatio === setup.viewport?.devicePixelRatio &&
          viewer.properties[0]?.kVideoDecoderName === "FFmpegVideoDecoder" && viewer.properties[0].kIsPlatformVideoDecoder === "false");
    });
  });
  const sameCohorts = engines.every(engine => {
    const cohort = arms.filter(arm => arm.engine === engine);
    return cohort.every(arm => arm.mediaCohortSha256 && arm.mediaCohortSha256 === cohort[0].mediaCohortSha256);
  });
  const sameLaunch = arms.every(arm => arm.launch?.verified && arm.launch.otherArgsSha256 === arms[0].launch.otherArgsSha256);
  const pairs = engines.flatMap(engine => [1, 2].map(repeat => {
    const [stock, unthrottled] = cadenceModes.map(mode => arms.find(arm => arm.engine === engine &&
      arm.cadenceMode === mode && arm.repeat === repeat));
    const viewers = roles.map(role => ({ role, ...compareCadenceViewers(stock.viewers?.find(viewer => viewer.role === role),
      unthrottled.viewers?.find(viewer => viewer.role === role)) }));
    return { engine, repeat, viewers, cadenceContrast: viewers.every(viewer => viewer.witnessed),
      controlDropReproduced: viewers.some(({ stockDrops }) => stockDrops?.windowObserved > 0 || stockDrops?.native > 0) };
  }));
  const cadenceContrast = pairs.every(pair => pair.cadenceContrast);
  return { feature: cadenceFeature, viewport, steadyFromMs: cadenceWindowStartMs, cadenceFirstFrameToleranceSeconds, gate: cadenceGate, pairs,
    sameStarts: Boolean(sameStarts), sameCohorts: Boolean(sameCohorts), sameLaunch, cadenceContrast,
    comparable: Boolean(sameStarts && sameCohorts && sameLaunch && cadenceContrast) };
}

async function runArm(clip, activePlayers, arm) {
  let bytesServed = 0, mediaRequests = 0;
  const pageBody = '<!doctype html><meta charset="utf-8"><title>Frozen UHD playback</title>' +
    '<button type="button">Start</button><br><video width="640" height="360" preload="auto" playsinline></video>';
  const server = createServer((request, response) => {
    const index = /^\/clip\/(\d+)$/u.exec(request.url)?.[1];
    const body = index === undefined ? undefined : clip.bodies[Number(index)];
    if (request.method === "GET" && body) {
      bytesServed += body.length;
      mediaRequests++;
      response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": body.length, "Cache-Control": "no-store" });
      response.end(body);
    } else if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(pageBody);
    } else {
      response.writeHead(404); response.end();
    }
  });
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  let browser;
  try {
    await ready;
    const unthrottled = arm.cadenceMode === "unthrottled";
    const disableFeatureSwitch = unthrottled ? stockDisableFeatures + "," + cadenceFeature : stockDisableFeatures;
    const args = arm.cadenceMode ? [...browserArgs, "--enable-automation"] : browserArgs;
    if (unthrottled) args.push(disableFeatureSwitch);
    browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 15_000, args,
      ...(unthrottled && { ignoreDefaultArgs: [stockDisableFeatures] }) });
    arm.chrome = browser.version();
    if (arm.cadenceMode) {
      const session = await browser.newBrowserCDPSession();
      try {
        const command = await session.send("Browser.getBrowserCommandLine");
        arm.launch = inspectLaunch(command.arguments, disableFeatureSwitch);
        assert.ok(arm.launch.verified, "Expected one verified disable-features switch and no override for " + cadenceFeature);
      } finally { await session.detach(); }
    }
    const base = "http://127.0.0.1:" + server.address().port;
    const pages = await Promise.all([primaryRole, additionalRole].map(role => observePage(browser, base, clip, role, arm.cadenceMode)));
    const expectedBytes = 2 * clip.bodies.reduce((bytes, object) => bytes + object.length, 0);
    assert.equal(bytesServed, expectedBytes, "Both pages must preload every exact media object");
    assert.equal(mediaRequests, 2 * clip.bodies.length, "Both pages must finish object access before Start");
    const stopTrace = await startPlaybackNativeMediaTrace(browser, { decodePipeline: true });
    await Promise.all(pages.slice(0, activePlayers).map(({ page, button }) =>
      page.mouse.click(button.x + button.width / 2, button.y + button.height / 2)));
    const starts = await Promise.all(pages.map(({ page }) => page.evaluate(() => window.frozenPlaybackSample().witness?.at ?? null)));
    assert.ok(starts.slice(0, activePlayers).every(Number.isFinite) && starts.slice(activePlayers).every(at => at === null));
    const lastStart = Math.max(...starts.filter(Number.isFinite));
    const samples = await Promise.all(pages.map(({ page }) => page.evaluate(async cutoff => {
      // Use the same clock as the page's playback witness to avoid an early sample.
      const remaining = () => cutoff - (performance.timeOrigin + performance.now());
      while (remaining() > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(remaining())));
      return window.frozenPlaybackSample();
    }, lastStart + windowMs)));
    const trace = await stopTrace();
    arm.nativeTrace = trace;
    arm.playbackMediaBytes = bytesServed - expectedBytes;
    arm.viewers = pages.map(({ role, players }, index) => {
      const sample = samples[index], active = index < activePlayers;
      const properties = [...players.entries()].map(([playerId, props]) => ({ playerId, ...props }));
      return { role, active, sample, properties, ...(active && inspectWindow(sample, trace, role, arm.cadenceMode)) };
    });
    const active = arm.viewers.filter(viewer => viewer.active), standby = arm.viewers.find(viewer => !viewer.active);
    arm.startSkewMs = lastStart - Math.min(...starts.filter(Number.isFinite));
    const [first, second] = active;
    const decoder = viewer => viewer.properties.length === 1 && viewer.properties[0].kVideoDecoderName
      ? viewer.properties[0].playerId : null;
    arm.overlapMs = second ? Math.min(...active.map(viewer => viewer.sample.witness.last?.atEpochMs)) -
      Math.max(...active.map(viewer => viewer.sample.witness.first?.atEpochMs)) : null;
    arm.exposure = arm.playbackMediaBytes === 0 && trace.dataLossOccurred === false && trace.omittedEvents === 0 &&
      arm.startSkewMs <= 100 && active.every(viewer => viewer.exposure && decoder(viewer)) &&
      (standby ? standby.sample.paused && Math.abs(standby.sample.currentTime - standby.sample.setup.from) <= frameSeconds :
        first.rendererPid !== second.rendererPid && decoder(first) !== decoder(second) && arm.overlapMs >= windowMs - 1500);
    arm.strict = arm.exposure && active.every(viewer => viewer.strict) &&
      arm.viewers.every(viewer => viewer.sample.setup.drops === 0);
  } finally {
    try { await browser?.close(); }
    finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  }
}

try {
  for (const engine of engines) assert.ok(fixture.publications[engine].length === 1);
  const firstPass = compareCadence ? cadenceOrder : order;
  for (const [position, [engine, activePlayers, cadenceMode]] of [...firstPass, ...firstPass.toReversed()].entries()) {
    const arm = { engine, activePlayers, ...(cadenceMode && { cadenceMode, repeat: position < firstPass.length ? 1 : 2 }) };
    receipt.arms.push(arm);
    try {
      const clip = await loadClip(engine);
      Object.assign(arm, { initSha256: clip.initSha256, objects: clip.segments.map(segment => segment.sha256), mime: clip.mime });
      if (cadenceMode) {
        arm.mediaCohortSha256 = hash(JSON.stringify([clip.initSha256, clip.mime,
          clip.segments.map(({ sequence, bytes, sha256, keyframeSha256 }) => [sequence, bytes, sha256, keyframeSha256])]));
      }
      await runArm(clip, activePlayers, arm);
    } catch (error) { arm.failure = error.stack ?? error.message; }
    console.log(JSON.stringify({ engine, activePlayers, ...(cadenceMode && { cadenceMode, repeat: arm.repeat }),
      exposure: arm.exposure, strict: arm.strict, failure: arm.failure,
      drops: arm.viewers?.map(({ role, active, sample, nativeDrops }) => ({ role, active, dom: sample.droppedVideoFrames, nativeDrops })) }));
  }
  receipt.comparable = source.clean && receipt.arms.every(arm => arm.exposure && !arm.failure) &&
    new Set(receipt.arms.map(arm => arm.chrome)).size === 1 && engines.every(engine => {
      const runs = receipt.arms.filter(arm => arm.engine === engine);
      const initial = runs.map(arm => arm.viewers?.[0].sample.witness?.first?.time);
      return runs.every(arm => JSON.stringify(arm.objects) === JSON.stringify(runs[0].objects) && arm.initSha256 === runs[0].initSha256) &&
        initial.every(Number.isFinite) && Math.max(...initial) - Math.min(...initial) <=
        (compareCadence ? cadenceFirstFrameToleranceSeconds : frameSeconds);
    });
  if (compareCadence) {
    receipt.cadenceComparison = summarizeCadence(receipt.arms);
    receipt.cadenceComparison.comparable &&= receipt.comparable;
    receipt.comparable = receipt.cadenceComparison.comparable;
    receipt.cadenceComparison.controlDropReproduced = receipt.comparable &&
      receipt.cadenceComparison.pairs.some(pair => pair.controlDropReproduced);
  }
  receipt.ok = receipt.comparable && receipt.arms.every(arm => arm.strict);
} finally {
  await writeFile(values.receipt, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}
if (!receipt.ok) process.exitCode = 1;
