import assert from "node:assert/strict";
import { chromium } from "playwright-core";

// Serialised by Playwright. Only observes the qualification-enabled demo.
function installLiveIngestWitness() {
  const limit = 128;
  const epoch = (now = performance.now()) => performance.timeOrigin + now;
  const acceptedSegments = [], renderedObjects = { low: [], high: [] }, selections = [];
  const dropped = { accepted: 0, rendered: 0 };
  let video, startEpochMs, trustedStartCount = 0, observerAttachments = 0, hidden = false;
  let firstFrame, levels, active, stage, stageEpochMs, selectedLevel, run, unsupportedMainLoads = 0;

  function object(frag, part) {
    if (frag?.type !== "main" || part || frag.gap || frag.bitrateTest || !Number.isSafeInteger(frag.sn) ||
        !Number.isSafeInteger(frag.cc) || !Number.isSafeInteger(frag.level) || frag.byteRangeEndOffset != null) return null;
    const url = new URL(frag.url, location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith("/media/") || url.search || url.hash) return null;
    return { level: frag.level, sequence: frag.sn, discontinuity: frag.cc, path: url.pathname };
  }

  window.observeQualificationStartup = (hls, events) => {
    observerAttachments++;
    if (observerAttachments !== 1) return;
    const loads = new WeakMap();
    hls.on(events.MANIFEST_PARSED, () => {
      levels = hls.levels.map(({ width, height }, level) => ({ level, width, height }));
    });
    hls.on(events.FRAG_LOADED, (_event, { frag, part, payload, networkDetails }) => {
      if (startEpochMs === undefined || frag?.type !== "main" || !Number.isSafeInteger(frag.sn) || frag.bitrateTest) return;
      const identity = object(frag, part);
      // The hls.js worker can take ownership before a FRAG_LOADED listener.
      const bytes = payload?.detached === true ? frag.stats?.loaded : payload?.byteLength;
      if (!identity || !Number.isSafeInteger(bytes) || bytes <= 0 || networkDetails?.status !== 200 ||
          networkDetails.responseURL !== new URL(identity.path, location.origin).href ||
          Number(networkDetails.getResponseHeader("Content-Length")) !== bytes) {
        unsupportedMainLoads++;
        return;
      }
      if (acceptedSegments.length >= limit) { dropped.accepted++; return; }
      const accepted = { ...identity, bytes, atEpochMs: epoch() };
      acceptedSegments.push(accepted);
      loads.set(frag, { accepted, tracks: {} });
    });
    hls.on(events.BUFFER_APPENDED, (_event, { type, frag, part, timeRanges }) => {
      const load = !part && loads.get(frag);
      const stream = load && frag.elementaryStreams[type];
      const ranges = timeRanges?.[type];
      if (!stream || !Number.isFinite(stream.startPTS) || !Number.isFinite(stream.endPTS) ||
          stream.startPTS >= stream.endPTS || !ranges?.length || ranges.length > 16) return;
      load.tracks[type] = { startPTS: stream.startPTS, endPTS: stream.endPTS, atEpochMs: epoch(),
        ranges: Array.from({ length: ranges.length }, (_, index) => [ranges.start(index), ranges.end(index)]) };
    });
    hls.on(events.FRAG_CHANGED, (_event, { frag }) => { active = loads.get(frag); });
  };

  function visible() {
    const { top, right, bottom, left, width, height } = video.getBoundingClientRect();
    return document.visibilityState === "visible" && width > 0 && height > 0 &&
      left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
  }

  function frame(now, { mediaTime, width, height, presentedFrames }) {
    video.requestVideoFrameCallback(frame);
    hidden ||= !visible();
    const atEpochMs = epoch(now);
    const sample = { atEpochMs, mediaTime, width, height, presentedFrames, audioBytes: video.webkitAudioDecodedByteCount };
    firstFrame ??= sample;
    if (!stage || atEpochMs < stageEpochMs || hidden || video.paused || video.seeking || !active ||
        active.accepted.level !== selectedLevel || (stage === "high" && active.accepted.atEpochMs < stageEpochMs) ||
        width !== levels[selectedLevel]?.width || height !== levels[selectedLevel]?.height) { run = null; return; }
    const { video: picture, audio: sound, audiovideo } = active.tracks;
    const videoAppend = audiovideo ?? picture, audioAppend = audiovideo ?? sound;
    const covers = track => track?.atEpochMs <= atEpochMs && track.startPTS <= mediaTime && mediaTime < track.endPTS &&
      track.ranges.some(([start, end]) => start <= mediaTime && mediaTime < end);
    if (!covers(videoAppend) || !covers(audioAppend)) { run = null; return; }
    if (run?.load !== active) run = { load: active, first: sample };
    const { first } = run;
    if (mediaTime - first.mediaTime < 0.25 || presentedFrames <= first.presentedFrames || sample.audioBytes <= first.audioBytes ||
        renderedObjects[stage].some(witness => witness.object.path === active.accepted.path &&
          witness.object.sequence === active.accepted.sequence && witness.object.discontinuity === active.accepted.discontinuity)) return;
    if (renderedObjects[stage].length >= limit) { dropped.rendered++; return; }
    renderedObjects[stage].push({ object: active.accepted, first, last: sample,
      videoAppendEpochMs: videoAppend.atEpochMs, audioAppendEpochMs: audioAppend.atEpochMs });
  }

  document.addEventListener("click", event => {
    if (!event.isTrusted || !event.target.closest("#start")) return;
    trustedStartCount++;
    if (trustedStartCount !== 1) return;
    startEpochMs = epoch();
    video = document.querySelector("video");
    hidden = !visible();
    document.addEventListener("visibilitychange", () => { hidden ||= !visible(); });
    video.requestVideoFrameCallback(frame);
  }, true);
  document.addEventListener("change", event => {
    if (event.target.id !== "quality" || startEpochMs === undefined || !levels) return;
    const level = Number(event.target.value);
    const height = levels[level]?.height;
    if (height !== 720 && height !== 2160) return;
    selectedLevel = level;
    stage = height === 720 ? "low" : "high";
    stageEpochMs = epoch();
    selections.push({ stage, level, atEpochMs: stageEpochMs });
    run = null;
  }, true);

  window.relaySwarmLiveIngestWitness = {
    levels: () => levels,
    candidate: (stage, index) => renderedObjects[stage][index],
    snapshot() {
      const receipt = window.relaySwarmDemo?.report();
      const { player, totals, network, current, stream } = receipt ?? {};
      const quality = video?.getVideoPlaybackQuality();
      return { cutoffEpochMs: epoch(), startEpochMs, switchEpochMs: selections.find(({ stage }) => stage === "high")?.atEpochMs,
        trustedStartCount, observerAttachments, firstFrame, levels, selections, acceptedSegments, renderedObjects,
        dropped, unsupportedMainLoads, hidden: hidden || (video ? !visible() : false), eventId: stream?.eventId,
        hlsErrors: player?.errorRecords.slice(-8).map(({ type, details, fatal }) => ({ type, details, fatal })),
        playback: { engine: player?.engine, live: player?.isLive, paused: video?.paused, ended: video?.ended,
          stalls: player?.stalls, stalledMs: player ? player.stallMs + player.activeStallMs : null,
          fatalErrors: player?.fatalErrors, nativeError: video?.error?.code ?? null,
          droppedVideoFrames: quality?.droppedVideoFrames, totalVideoFrames: quality?.totalVideoFrames,
          decodedAudioBytes: video?.webkitAudioDecodedByteCount, mode: current?.mode,
          serving: current?.metrics.serving, peerBytes: totals?.peerFirstBytes, uploadedBytes: totals?.uploaded,
          originMediaRequests: network?.originMediaRequests, originMediaBytes: network?.encodedOriginMediaBytes } };
    },
  };
}

// `acceptRenderedObject` should consult the publisher ledger for freshness. The
// default demonstrates a rendition switch without making a publication claim.
export async function observeLiveAdaptiveIngest({ demoUrl, chrome, signal, timeoutMs = 45_000, acceptRenderedObject = () => true }) {
  const url = new URL(demoUrl);
  assert.ok(["http:", "https:"].includes(url.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    !url.username && !url.password, "Expected an owned loopback demo URL");
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60_000, "Expected a bounded browser timeout");
  assert.equal(typeof acceptRenderedObject, "function");
  url.searchParams.set("qualificationLiveSync", "8");
  const deadline = performance.now() + timeoutMs;
  const remaining = () => {
    signal?.throwIfAborted();
    const time = Math.ceil(deadline - performance.now());
    assert.ok(time > 0, "Live browser observation exceeded its time budget");
    return time;
  };
  const result = { ok: false, failures: [], browserVersion: null, rendered: { low: null, high: null }, pageErrors: [], originErrors: [] };
  let browser, page, closing, cancelAcceptance;
  function abort() {
    cancelAcceptance?.(signal.reason);
    closing ??= browser?.close();
    closing?.catch(() => {});
  }
  signal?.addEventListener("abort", abort, { once: true });
  try {
    browser = await chromium.launch({ executablePath: chrome, headless: true, timeout: Math.min(remaining(), 15_000) });
    signal?.throwIfAborted();
    result.browserVersion = browser.version();
    const context = await browser.newContext({ viewport: { width: 1280, height: 1440 }, serviceWorkers: "block" });
    page = await context.newPage();
    page.on("pageerror", error => { if (result.pageErrors.length < 8) result.pageErrors.push(error.message.slice(0, 200)); });
    page.on("response", response => {
      const resource = new URL(response.url());
      if (resource.origin === url.origin && resource.pathname.startsWith("/media/") && response.status() >= 400 &&
          result.originErrors.length < 8) result.originErrors.push({ path: resource.pathname, status: response.status() });
    });
    await page.addInitScript(installLiveIngestWitness);
    await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: Math.min(remaining(), 10_000) });
    assert.equal(new URL(page.url()).origin, url.origin, "Demo navigation left the owned origin");
    await page.waitForFunction(() => window.relaySwarmDemo?.ready() && !document.getElementById("start").disabled,
      null, { timeout: Math.min(remaining(), 10_000) });
    assert.equal(await page.locator("#upload").isChecked({ timeout: remaining() }), false);
    await page.locator("#mode").selectOption("off", { timeout: remaining() });
    await page.locator("#start").click({ timeout: remaining() });
    const levelHandle = await page.waitForFunction(() => window.relaySwarmLiveIngestWitness.levels(), null, { timeout: remaining() });
    const levels = await levelHandle.jsonValue();
    await levelHandle.dispose();
    assert.deepEqual(levels.map(({ width, height }) => [width, height]), [[1280, 720], [3840, 2160]], "Expected the exact two-rendition ladder");
    const startEpochMs = await page.evaluate(() => window.relaySwarmLiveIngestWitness.snapshot().startEpochMs);
    assert.ok(Number.isFinite(startEpochMs), "The player requires one trusted Start");
    const quality = page.locator("#quality");
    for (const [index, stage] of ["low", "high"].entries()) {
      const value = String(levels[index].level);
      assert.deepEqual(await quality.selectOption(value, { timeout: remaining() }), [value]);
      for (let candidateIndex = 0; !result.rendered[stage]; candidateIndex++) {
        const candidateHandle = await page.waitForFunction(({ stage, candidateIndex }) =>
          window.relaySwarmLiveIngestWitness.candidate(stage, candidateIndex), { stage, candidateIndex },
        { polling: 100, timeout: remaining() });
        const candidate = await candidateHandle.jsonValue();
        await candidateHandle.dispose();
        let timer;
        try {
          const timedOut = new Promise((_, reject) => {
            cancelAcceptance = reject;
            timer = setTimeout(() => reject(new Error("Publisher freshness check exceeded the observation budget")), remaining());
          });
          if (await Promise.race([timedOut, Promise.resolve().then(() => {
            signal?.throwIfAborted();
            return acceptRenderedObject(candidate.object, startEpochMs);
          })]) === true) result.rendered[stage] = candidate;
        } finally { clearTimeout(timer); cancelAcceptance = undefined; }
      }
    }
  } catch (error) { result.failures.push(String(error)); }
  finally {
    signal?.removeEventListener("abort", abort);
    if (page && !closing) {
      try { Object.assign(result, await page.evaluate(() => window.relaySwarmLiveIngestWitness.snapshot())); }
      catch (error) { result.failures.push(`Browser evidence unavailable (${String(error)})`); }
    }
    try { await (closing ?? browser?.close()); }
    catch (error) { result.failures.push(`Browser cleanup failed (${String(error)})`); }
  }
  const playback = result.playback;
  if (result.trustedStartCount !== 1 || result.observerAttachments !== 1 ||
      result.selections?.map(({ stage }) => stage).join(",") !== "low,high") result.failures.push("Expected one playback session and the requested quality switch");
  if (!result.rendered.low || !result.rendered.high || result.hidden || result.dropped?.accepted || result.dropped?.rendered ||
      result.unsupportedMainLoads) result.failures.push("Complete visible audio/video object witnesses were unavailable");
  if (!playback?.live || playback.paused || playback.ended || playback.mode !== "off" || playback.serving !== false ||
      playback.nativeError !== null || [playback.stalls, playback.stalledMs, playback.fatalErrors, playback.droppedVideoFrames,
        playback.peerBytes, playback.uploadedBytes].some(value => value !== 0) || result.pageErrors.length || result.originErrors.length) {
    result.failures.push("Expected error-free, stall-free, drop-free origin-only live playback");
  }
  result.ok = result.failures.length === 0;
  return result;
}
