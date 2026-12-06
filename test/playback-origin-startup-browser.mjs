#!/usr/bin/env node
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { createMediaFixture } from "../demo/media-fixture.mjs";
import { startDemoServer } from "../demo/server.mjs";

const { values } = parseArgs({ options: { chrome: { type: "string", default: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" } } });
const ticket = Promise.withResolvers(), released = Promise.withResolvers();
let fixture, demo, browser;
let masters = 0;
const pageErrors = [];
try {
  fixture = await createMediaFixture();
  demo = await startDemoServer({ mediaDir: fixture.directory, iceServers: [], telemetry: false });
  browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 10000 });
  const page = await browser.newPage(); page.setDefaultTimeout(6000);
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", request => { if (new URL(request.url()).pathname === "/media/master.m3u8") masters++; });
  await page.route("**/admission/ticket", async route => {
    const response = await route.fetch();
    ticket.resolve(response.status());
    await released.promise;
    await route.fulfill({ response });
  });
  await page.addInitScript(() => {
    const witness = window.originStartupWitness = { submits: 0, plays: [], frame: null };
    let trustedSubmit = false;
    const add = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, callback, options) {
      if (type !== "submit" || this.id !== "settings" || typeof callback !== "function") return Reflect.apply(add, this, [type, callback, options]);
      return Reflect.apply(add, this, [type, function (event) {
        witness.submits++; trustedSubmit = event.isTrusted;
        try { return Reflect.apply(callback, this, [event]); }
        finally { trustedSubmit = false; }
      }, options]);
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      if (this === document.querySelector("video")) witness.plays.push({ trustedSubmit, active: navigator.userActivation?.isActive === true });
      return Reflect.apply(play, this, args);
    };
  });
  await page.goto(demo.base);
  await page.waitForFunction(() => window.relaySwarmDemo?.ready() && !document.getElementById("start").disabled);
  await page.evaluate(() => {
    const video = window.relaySwarmDemo.media;
    const sample = (_now, { mediaTime, presentedFrames }) => {
      window.originStartupWitness.frame = { mediaTime, presentedFrames };
      video.requestVideoFrameCallback(sample);
    };
    video.requestVideoFrameCallback(sample);
  });
  await page.locator("#mode").selectOption("peer-first"); await page.locator("#upload").check();
  await page.locator("#start").click();
  assert.equal(await Promise.race([ticket.promise, delay(4000, "ticket request timed out", { ref: false })]), 200);
  await page.waitForFunction(() => window.originStartupWitness.frame?.presentedFrames >= 6, null, { timeout: 3500 });
  const read = () => page.evaluate(() => ({ witness: window.originStartupWitness, report: window.relaySwarmDemo.report() }));
  const before = await read();
  assert.equal(before.witness.submits, 1);
  assert.deepEqual(before.witness.plays[0], { trustedSubmit: true, active: true });
  assert.equal(before.witness.plays.filter(play => play.trustedSubmit).length, 1);
  assert.equal(before.report.current.mode, "off"); assert.equal(before.report.current.upload, false);
  assert.ok(before.report.player.fragments.some(fragment => fragment.source === "origin"));
  assert.ok(!before.report.controlTimings.records.some(row => row.route === "admissionTicket" && row.outcome === "ok"));
  const mastersBefore = masters;
  assert.equal(mastersBefore, 1);
  released.resolve();
  await page.waitForFunction(({ mediaTime, presentedFrames }) => {
    const { frame } = window.originStartupWitness, { current } = window.relaySwarmDemo.report();
    return current?.mode === "peer-first" && current.upload && current.metrics.serving && frame.mediaTime > mediaTime + 0.25 && frame.presentedFrames > presentedFrames;
  }, before.witness.frame);
  const after = await read();
  assert.equal(after.witness.submits, 1);
  assert.equal(after.witness.plays.filter(play => play.trustedSubmit).length, 1);
  assert.equal(masters, mastersBefore); assert.equal(after.report.player.fatalErrors, 0);
  assert.equal(after.report.player.mediaRecovery.attempted, 0);
  assert.deepEqual(pageErrors, []);
  console.log(JSON.stringify({ browser: browser.version(), network: "loopback", startupMs: before.report.player.startupMs,
    beforeRelease: before.witness.frame, afterActivation: after.witness.frame, stalls: after.report.player.stalls, trustedPlay: true, masterRequests: masters, ok: true }));
} finally {
  released.resolve();
  const cleanupErrors = [];
  for (const resource of [browser, demo, fixture]) {
    try { await resource?.close(); }
    catch (error) { cleanupErrors.push(error); }
  }
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Origin startup fixture cleanup failed");
}
