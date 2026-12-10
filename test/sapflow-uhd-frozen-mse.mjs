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

const { values } = parseArgs({ options: { chrome: { type: "string" }, fixture: { type: "string" }, receipt: { type: "string" } } });
for (const key of ["chrome", "fixture", "receipt"]) assert.ok(values[key], "--" + key + " is required");
const windowMs = 20_000, frameSeconds = 1 / 30;
const primaryRole = "donor", additionalRole = "audience";
const engines = ["sapflow", "ffmpeg"];
const order = [["sapflow", 1], ["sapflow", 2], ["ffmpeg", 2], ["ffmpeg", 1]];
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
async function preparePage({ mime, objects, marker, windowMs }) {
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
    audioBytes: video.webkitAudioDecodedByteCount };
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

async function observePage(browser, base, clip, role) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1440 } });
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
    page.evaluate(preparePage, { mime: clip.mime, objects: clip.bodies.length, marker: playbackNativeTraceMarker(role), windowMs }),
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

function inspectWindow(sample, nativeTrace, role) {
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
    strict: exposure && !witness.playError && counters.frames >= 450 &&
    droppedVideoFrames === 0 && nativeDrops === 0 && counters.waiting === 0 && counters.errors === 0 && counters.maxGapMs < 500 };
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
    browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 15_000,
      args: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
    arm.chrome = browser.version();
    const base = "http://127.0.0.1:" + server.address().port;
    const pages = await Promise.all([primaryRole, additionalRole].map(role => observePage(browser, base, clip, role)));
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
      return { role, active, sample, properties, ...(active && inspectWindow(sample, trace, role)) };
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
  for (const [engine, activePlayers] of [...order, ...order.toReversed()]) {
    const arm = { engine, activePlayers };
    receipt.arms.push(arm);
    try {
      const clip = await loadClip(engine);
      Object.assign(arm, { initSha256: clip.initSha256, objects: clip.segments.map(segment => segment.sha256), mime: clip.mime });
      await runArm(clip, activePlayers, arm);
    } catch (error) { arm.failure = error.stack ?? error.message; }
    console.log(JSON.stringify({ engine, activePlayers, exposure: arm.exposure, strict: arm.strict, failure: arm.failure,
      drops: arm.viewers?.map(({ role, active, sample, nativeDrops }) => ({ role, active, dom: sample.droppedVideoFrames, nativeDrops })) }));
  }
  receipt.comparable = source.clean && receipt.arms.every(arm => arm.exposure && !arm.failure) &&
    new Set(receipt.arms.map(arm => arm.chrome)).size === 1 && engines.every(engine => {
      const runs = receipt.arms.filter(arm => arm.engine === engine);
      const initial = runs.map(arm => arm.viewers?.[0].sample.witness?.first?.time);
      return runs.every(arm => JSON.stringify(arm.objects) === JSON.stringify(runs[0].objects) && arm.initSha256 === runs[0].initSha256) &&
        initial.every(Number.isFinite) && Math.max(...initial) - Math.min(...initial) <= frameSeconds;
    });
  receipt.ok = receipt.comparable && receipt.arms.every(arm => arm.strict);
} finally {
  await writeFile(values.receipt, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}
if (!receipt.ok) process.exitCode = 1;
