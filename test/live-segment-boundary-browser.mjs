#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { createFmp4Fixture } from "./support/fmp4-fixture.mjs";
import { startObservedFmp4Demo } from "./support/fmp4-observed-demo.mjs";

const { values } = parseArgs({ options: {
  chrome: { type: "string", default: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  ffmpeg: { type: "string", default: "ffmpeg" },
  "media-dir": { type: "string" }, manifest: { type: "string", default: "master.m3u8" },
  resultsDir: { type: "string", default: "artifacts/live-segment-boundary" },
  receipt: { type: "string" },
} });
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const git = (...args) => execFileSync("git", args, { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000 }).trim();
const external = values["media-dir"] ? resolve(values["media-dir"]) : null;
const receiptPath = resolve(values.receipt ?? join(values.resultsDir, "live-segment-boundary.json"));
const scenarios = [
  { name: "ordinary-auto-start", boundary: false },
  { name: "boundary-auto-start", boundary: true },
  { name: "ordinary-auto-start-and-switch", boundary: false, switchAfter: true },
  { name: "boundary-auto-start-and-switch", boundary: true, switchAfter: true },
  { name: "ordinary-manual-choice-before-buffer", boundary: false, holdFirst: true },
  { name: "boundary-manual-choice-before-buffer", boundary: true, holdFirst: true },
];
const receipt = { v: 1, kind: "relayswarm-live-segment-boundary", ok: false,
  scope: { network: "loopback", autoplayOverride: false, delivery: "origin only", sameFixtureWithinRun: true,
    exposure: "initial live fMP4 playback and explicit quality choice", input: external ? "supplied live playlists" : "synthetic advancing live playlists" },
  cases: [], failures: [], cleanup: {} };

function safePath(path) {
  assert.match(path, /^(?:[\w-]+\/)*[\w.-]+$/u);
  assert.ok(path.split("/").every(part => part !== "." && part !== ".."), "Fixture media paths must be local");
  return path;
}

async function inspectLadder(directory) {
  const master = await readFile(join(directory, safePath(values.manifest)), "utf8");
  const levels = [...master.matchAll(/^#EXT-X-STREAM-INF:([^\r\n]+)\r?\n([^#\r\n]+)/gmu)].map(([, tags, playlist]) => {
    const [, width, height] = /(?:^|,)RESOLUTION=(\d+)x(\d+)(?:,|$)/u.exec(tags) ?? [];
    const [, bandwidth] = /(?:^|,)BANDWIDTH=(\d+)(?:,|$)/u.exec(tags) ?? [];
    assert.ok(width && height && bandwidth, "Expected declared rendition resolution and bandwidth");
    return { playlist: safePath(playlist), width: Number(width), height: Number(height), bandwidth: Number(bandwidth) };
  }).sort((a, b) => a.bandwidth - b.bandwidth);
  assert.equal(levels.length, 2, "Expected exactly two video renditions");
  assert.ok(levels[0].height < levels[1].height, "Expected distinct low and high video heights");
  const mediaObjects = new Map();
  for (const [levelIndex, level] of levels.entries()) {
    const text = await readFile(join(directory, level.playlist), "utf8");
    assert.match(text, /^#EXT-X-MAP:URI="[^"\r\n]+"$/mu);
    assert.doesNotMatch(text, /^#EXT-X-(?:ENDLIST|START|PART(?:-INF)?|BYTERANGE|KEY|PLAYLIST-TYPE:VOD)\b/mu);
    const objects = [...text.matchAll(/^#EXTINF:(\d+(?:\.\d+)?),[^\r\n]*\r?\n([^#\r\n]+)/gmu)];
    assert.ok(objects.length >= 8, "Expected eight complete two-second live objects per rendition");
    assert.equal(objects.length, [...text.matchAll(/^#EXTINF:/gmu)].length, "Every listed live object must have a complete local segment");
    const sequence = Number(/^#EXT-X-MEDIA-SEQUENCE:(\d+)$/mu.exec(text)?.[1]);
    assert.ok(Number.isSafeInteger(sequence), "Expected a live media sequence");
    for (const [index, [, duration, segment]] of objects.entries()) {
      assert.ok(Number(duration) >= 1.92 && Number(duration) <= 2.08, "Expected each segment duration within 80ms of two seconds");
      assert.match(segment, /\.(?:m4s|mp4)$/u);
      const path = new URL(safePath(segment), `http://fixture.invalid/media/${level.playlist}`).pathname;
      assert.equal(mediaObjects.has(path), false, "Each complete segment must have its own fixture path");
      mediaObjects.set(path, { level: levelIndex, sequence: sequence + index });
    }
    level.playlistSha256 = sha256(text);
  }
  return { levels, mediaObjects, masterSha256: sha256(master) };
}

async function paceGeneratedFixture(directory) {
  const lists = await Promise.all(["low", "high"].map(async level => {
    const path = join(directory, level, "index.m3u8");
    const text = await readFile(path, "utf8");
    const first = text.indexOf("#EXTINF:");
    assert.ok(first > 0);
    const header = text.slice(0, first).replace(/^#EXT-X-PLAYLIST-TYPE:VOD\r?\n/mu, "");
    const objects = text.slice(first).match(/^#EXTINF:2(?:\.0+)?,[^\r\n]*\r?\n[^#\r\n]+\r?\n/gmu);
    assert.equal(objects?.length, 16, "Expected sixteen encoded objects per rendition");
    return { path, header, objects };
  }));
  const publish = count => Promise.all(lists.map(async ({ path, header, objects }) => {
    const next = path + ".next";
    await writeFile(next, header + objects.slice(0, count).join(""));
    await rename(next, path);
  }));
  const stop = new AbortController();
  await publish(8);
  const advancing = (async () => {
    for (let count = 9; count <= 16; count++) {
      await delay(2000, undefined, { signal: stop.signal });
      await publish(count);
    }
  })().catch(error => {
    if (error.name !== "AbortError" || !stop.signal.aborted) receipt.failures.push(String(error));
  });
  return async () => { stop.abort(); await advancing; };
}

function installInteractionWitness() {
  const witness = window.boundaryInteraction = { gestures: [], plays: [], frames: [] };
  let inStart = false;
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (this.id !== "settings" || type !== "submit" || typeof listener !== "function") return Reflect.apply(add, this, [type, listener, options]);
    return Reflect.apply(add, this, [type, function (event) {
      inStart = event.isTrusted && event.submitter?.id === "start";
      try { return Reflect.apply(listener, this, [event]); }
      finally { inStart = false; }
    }, options]);
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (this === document.querySelector("video") && witness.plays.length < 4) {
      witness.plays.push({ atMs: performance.now(), trustedStart: inStart, active: navigator.userActivation.isActive });
    }
    return Reflect.apply(play, this, args);
  };
  window.addEventListener("click", event => {
    if (!event.target.closest("#start") || witness.gestures.length) return;
    const video = document.querySelector("video");
    witness.gestures.push({ trusted: event.isTrusted, atMs: performance.now() });
    const frame = (atMs, metadata) => {
      const { width, height, mediaTime } = metadata;
      if (!witness.frames.some(row => row.width === width && row.height === height) && witness.frames.length < 4) {
        const box = video.getBoundingClientRect();
        const intersectWidth = Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0));
        const intersectHeight = Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0));
        const { droppedVideoFrames, totalVideoFrames } = video.getVideoPlaybackQuality();
        witness.frames.push({ atMs, width, height, mediaTime, droppedVideoFrames, totalVideoFrames,
          visible: document.visibilityState === "visible" && intersectWidth > 0 && intersectHeight > 0,
          viewport: { height: innerHeight, top: box.top, bottom: box.bottom, intersectHeight } });
      }
      video.requestVideoFrameCallback(frame);
    };
    video.requestVideoFrameCallback(frame);
  }, true);
}

function firstDemand(observed) {
  return observed.records.find(({ event, fragment }) => event === "FRAG_LOADING" &&
    fragment?.main && Number.isSafeInteger(fragment.sequence) && !fragment.bitrateTest);
}

const observation = page => page.evaluate(() => window.relaySwarmFmp4Startup());
const firstFrame = page => page.waitForFunction(() => window.boundaryInteraction.frames.length > 0);

async function choose(page, level) {
  const quality = page.locator("#quality");
  // Select through the public form control. Playwright dispatches the select
  // change event, unlike the native trusted Start click below.
  assert.deepEqual(await quality.selectOption(String(level)), [String(level)]);
}

async function playbackCase(browser, demo, input, { boundary, holdFirst, switchAfter }, result) {
  // Keep the live picture and the Start button in view at the same time.
  const context = await browser.newContext({ viewport: { width: 1280, height: 1440 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const gate = Promise.withResolvers();
  const { origin } = new URL(demo.base);
  const pageErrors = [];
  const originErrors = [];
  page.on("pageerror", error => { if (pageErrors.length < 5) pageErrors.push(error.message.slice(0, 200)); });
  page.on("response", response => {
    if (response.url().startsWith(`${origin}/media/`) && !response.ok() && originErrors.length < 5) originErrors.push(response.status());
  });
  try {
    if (holdFirst) await page.route(url => url.origin === origin && input.mediaObjects.has(url.pathname), async route => {
      if (result.held) return route.continue();
      const path = new URL(route.request().url()).pathname;
      const demand = firstDemand(await observation(page).catch(() => ({ records: [] })));
      const object = input.mediaObjects.get(path);
      if (demand?.state.segmentBoundary !== boundary || demand.mediaPath !== path || demand.fragment.level !== object.level || demand.fragment.sequence !== object.sequence) return route.continue();
      // Hold a real origin response, after the app started loading that object.
      result.held = { request: path, ...object };
      try {
        const response = await route.fetch({ timeout: 4000 });
        result.held.status = response.status();
        result.held.bytes = (await response.body()).byteLength;
        await gate.promise;
        result.held.released = true;
        await route.fulfill({ response });
      } catch (error) {
        result.held.error = String(error).slice(0, 240);
        await route.abort().catch(() => {});
      }
    });
    await page.addInitScript(installInteractionWitness);
    const url = new URL(demo.base);
    if (boundary) url.searchParams.set("segmentBoundaryStart", "1");
    await page.goto(url.href);
    await page.waitForFunction(() => window.relaySwarmDemo?.ready() && !document.getElementById("start").disabled);
    await page.locator("#mode").selectOption("off");
    await page.locator("#start").click();
    if (holdFirst) {
      const expires = AbortSignal.timeout(4500);
      while (result.held?.bytes === undefined && !result.held?.error) await delay(25, undefined, { signal: expires });
      assert.ok(result.held.status === 200 && result.held.bytes > 0, "Expected a complete physical origin response");
      const before = await observation(page);
      result.beforeChoice = before.state;
      result.firstDemand = firstDemand(before);
      assert.equal(before.state.segmentBoundary, boundary, "First genuine media demand disagreed with the URL option");
      assert.equal(before.state.startupBuffered, false);
      assert.deepEqual(before.state.media.buffered, []);
      assert.equal(before.state.autoLevel, true);
      const wanted = 1 - result.firstDemand.fragment.level;
      await choose(page, wanted);
      const after = await observation(page);
      result.afterChoice = after.state;
      result.qualityChange = after.records.filter(row => row.event === "quality-change").at(-1);
      assert.equal(result.qualityChange?.selectedLevel, wanted, "The ordinary quality control must emit the selected level");
      assert.equal(after.state.selectedLevel, wanted);
      assert.equal(after.state.manualLevel, wanted);
      assert.equal(after.state.segmentBoundary, false, "Explicit quality must retire the option before a playable buffer");
      assert.equal(after.state.startupBuffered, false);
      assert.deepEqual(after.state.media.buffered, []);
      gate.resolve();
      await page.waitForFunction(height => window.boundaryInteraction.frames.some(row => row.height === height), input.levels[wanted].height);
      const rendered = await observation(page);
      result.replacementBuffer = rendered.records.find(({ event, fragment, state }) =>
        event === "FRAG_BUFFERED" && fragment?.main && fragment.level === wanted && state.startupBuffered === true);
      assert.equal(result.replacementBuffer?.state.segmentBoundary, false, "The replacement must buffer with the boundary retired");
      result.renderedChoice = wanted;
    } else {
      await firstFrame(page);
      const after = await observation(page);
      result.firstDemand = firstDemand(after);
      assert.equal(result.firstDemand?.state.segmentBoundary, boundary, "First genuine media demand disagreed with the URL option");
      assert.equal(after.state.segmentBoundary, false, "The startup option remained active after the first frame");
      assert.equal(after.state.autoLevel, true);
      result.firstPlayableBuffer = after.records.find(({ event, fragment, state }) =>
        event === "FRAG_BUFFERED" && fragment?.main && !fragment.bitrateTest && state.startupBuffered === true);
      assert.equal(result.firstPlayableBuffer?.state.segmentBoundary, false, "The option must retire at the first playable buffer");
      for (const key of ["level", "sequence", "cc"]) assert.equal(result.firstPlayableBuffer.fragment[key], result.firstDemand.fragment[key]);
      if (switchAfter) {
        const initialHeight = await page.evaluate(() => window.boundaryInteraction.frames[0].height);
        const wanted = input.levels.findIndex(level => level.height !== initialHeight);
        assert.ok(wanted === 0 || wanted === 1);
        await choose(page, wanted);
        await page.waitForFunction(height => window.boundaryInteraction.frames.some(row => row.height === height), input.levels[wanted].height);
        result.renderedChoice = wanted;
        await choose(page, -1);
        assert.equal((await observation(page)).state.autoLevel, true, "Auto must return control to hls.js");
      }
    }
    await page.waitForFunction(() => document.querySelector("video").webkitAudioDecodedByteCount > 0);
    result.playback = await page.evaluate(() => {
      const video = document.querySelector("video"), { player, current } = window.relaySwarmDemo.report();
      const { droppedVideoFrames, totalVideoFrames } = video.getVideoPlaybackQuality();
      return { witness: window.boundaryInteraction, engine: player.engine, audioBytes: video.webkitAudioDecodedByteCount,
        paused: video.paused, live: player.isLive, mediaError: video.error?.code ?? null, fatalErrors: player.fatalErrors,
        drops: droppedVideoFrames, totalVideoFrames, stalls: player.stalls,
        mode: current?.mode, serving: current?.metrics.serving };
    });
    const { witness, ...played } = result.playback;
    result.firstFrameMs = witness.frames[0].atMs - witness.gestures[0].atMs;
    assert.equal(played.mode, "off");
    assert.equal(played.serving, false);
    assert.equal(played.live, true);
    assert.equal(played.paused, false);
    assert.equal(played.mediaError, null);
    assert.equal(played.fatalErrors, 0);
    assert.equal(played.drops, 0);
    assert.equal(played.stalls, 0);
    assert.ok(played.audioBytes > 0);
    assert.equal(witness.gestures.length, 1);
    assert.equal(witness.gestures[0].trusted, true);
    assert.ok(witness.plays[0]?.trustedStart && witness.plays[0].active, "The first play() must run inside trusted Start");
    assert.ok(witness.frames.every(frame => frame.visible), "Decoded frames must be presented in a visible player");
    if (!holdFirst) assert.ok(result.firstFrameMs > 0 && result.firstFrameMs < 3000, "Initial frame exceeded 3s");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(originErrors, []);
    result.ok = true;
  } catch (error) {
    result.failure = error.stack || String(error);
  } finally {
    gate.resolve();
    result.observation = await observation(page).catch(() => null);
    result.interaction = await page.evaluate(() => window.boundaryInteraction).catch(() => null);
    result.pageErrors = pageErrors;
    result.originErrors = originErrors;
    await context.close();
  }
}

if (external) {
  const outputWithinMedia = relative(external, receiptPath);
  assert.ok(isAbsolute(outputWithinMedia) || outputWithinMedia === ".." || outputWithinMedia.startsWith("../"),
    "Store the browser receipt outside the supplied media directory");
}
await mkdir(dirname(receiptPath), { recursive: true });
let fixture, stopPublication, demo, browser;
try {
  receipt.revision = git("rev-parse", "HEAD");
  receipt.dirty = Boolean(git("status", "--porcelain"));
  receipt.boundarySha256 = sha256(await readFile(new URL("../demo/live-segment-boundary.mjs", import.meta.url)));
  if (!external) {
    fixture = await createFmp4Fixture({ seconds: 32, ffmpegPath: values.ffmpeg });
    stopPublication = await paceGeneratedFixture(fixture.directory);
  }
  const directory = external ?? fixture.directory;
  const ladder = await inspectLadder(directory);
  receipt.input = { masterSha256: ladder.masterSha256, levels: ladder.levels };
  demo = await startObservedFmp4Demo({ mediaDir: directory, manifest: values.manifest, iceServers: [] }, { useDemoDefines: true, includeMediaPath: true });
  receipt.observedBundle = demo.observation;
  browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 10000 });
  receipt.chrome = browser.version();
  for (const config of scenarios) {
    const result = { ...config, ok: false };
    receipt.cases.push(result);
    await playbackCase(browser, demo, await inspectLadder(directory), config, result);
    if (!result.ok) receipt.failures.push(`${config.name}: ${result.failure}`);
  }
} catch (error) {
  receipt.failures.push(error.stack || String(error));
} finally {
  for (const [name, close] of [
    ["browser", browser?.close.bind(browser)], ["server", demo?.close.bind(demo)],
    ["publication", stopPublication], ["generatedFixture", fixture?.close],
  ]) {
    if (!close) continue;
    try { await close(); receipt.cleanup[name] = true; }
    catch (error) { receipt.cleanup[name] = false; receipt.failures.push(`${name}: ${String(error)}`); }
  }
  receipt.ok = receipt.failures.length === 0 && receipt.cases.length === scenarios.length && receipt.cases.every(result => result.ok);
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify({ ok: receipt.ok, receipt: receiptPath, failures: receipt.failures,
    cases: receipt.cases.map(({ name, ok, firstFrameMs, renderedChoice }) => ({ name, ok, firstFrameMs, renderedChoice })) }));
  process.exitCode = receipt.ok ? 0 : 1;
}
