import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { startDemoServer } from "../demo/server.mjs";
import { createFmp4Fixture } from "./support/fmp4-fixture.mjs";

const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const lowInit = "/media/low/init.mp4";
const lowMedia = "/media/low/segment-00000.m4s";
const highMedia = "/media/high/segment-00000.m4s";
const resourcePath = request => new URL(request.url()).pathname;
const timeout = 12000;
let fixture, demo, browser;
const release = Promise.withResolvers();

try {
  fixture = await createFmp4Fixture({ seconds: 8 });
  demo = await startDemoServer({ mediaDir: fixture.directory, iceServers: [] });
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"] });
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(timeout);
  await page.addInitScript(() => {
    window.coldSwitch = { first: null, latest: null };
    document.addEventListener("DOMContentLoaded", () => {
      const video = document.querySelector("video");
      function observe(_now, { width, height, mediaTime }) {
        const frame = { width, height, time: mediaTime };
        window.coldSwitch.first ??= frame;
        window.coldSwitch.latest = frame;
        video.requestVideoFrameCallback(observe);
      }
      video.requestVideoFrameCallback(observe);
    }, { once: true });
  });
  const held = new Set();
  const replacementRequests = [];
  const bothHeld = Promise.withResolvers();
  const failed = [];
  await page.route(/\/media\/low\/(?:init\.mp4|segment-00000\.m4s)$/u, async route => {
    held.add(resourcePath(route.request()));
    if (held.size === 2) bothHeld.resolve();
    await release.promise;
    await route.continue().catch(() => {});
  });
  page.on("requestfailed", request => failed.push(resourcePath(request)));
  page.on("request", request => {
    const path = resourcePath(request);
    if (path.startsWith("/media/high/") && path.endsWith(".m4s")) replacementRequests.push(path);
  });
  await page.goto(demo.base);
  await page.waitForFunction(() => window.relaySwarmDemo?.ready());
  await page.locator("#mode").selectOption("off");
  const [replacement] = await Promise.all([
    page.waitForRequest(request => resourcePath(request) === highMedia),
    (async () => {
      await page.locator("#start").click();
      let holdDeadline;
      try {
        await Promise.race([bothHeld.promise, new Promise((_, reject) => {
          holdDeadline = setTimeout(() => reject(new Error("The low init and media requests did not both reach the gate.")), timeout);
        })]);
      } finally { clearTimeout(holdDeadline); }
      assert.equal(await page.evaluate(() => window.relaySwarmDemo.report().player.firstPlayingAtMs), null);
      assert.equal(await page.evaluate(() => window.coldSwitch.first), null);
      await page.locator("#quality").selectOption("1");
    })(),
  ]);
  release.resolve();
  assert.equal((await replacement.response())?.ok(), true, "The replacement media request was aborted.");
  await page.waitForFunction(() => {
    const { first, latest } = window.coldSwitch;
    return first && latest?.height === 360 && latest.time >= first.time + 0.15
      && window.relaySwarmDemo.media.webkitAudioDecodedByteCount > 0;
  });
  const playback = await page.evaluate(() => ({
    first: window.coldSwitch.first,
    playback: window.relaySwarmDemo.report().player,
  }));
  assert.deepEqual(new Set(held), new Set([lowInit, lowMedia]));
  assert.ok(failed.includes(lowInit), "The old init request did not cancel.");
  assert.equal(replacementRequests[0], highMedia, "The replacement skipped its startup segment.");
  assert.equal(playback.first.width, 640);
  assert.equal(playback.first.height, 360);
  assert.ok(playback.first.time < 0.2, `The replacement started at ${playback.first.time}s.`);
  assert.equal(playback.playback.fatalErrors, 0);
  assert.ok(!playback.playback.errorRecords.some(error => error.details === "bufferSeekOverHole"));
  console.log("Cold fMP4 rendition switch rendered the replacement from its startup segment.");
} finally {
  release.resolve();
  try { await browser?.close(); }
  finally {
    try { await demo?.close(); }
    finally { await fixture?.close(); }
  }
}
