import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { verifyEvent } from "nostr-tools/pure";
import { createBroadcastRetainedFiles } from "../src/broadcast-retained-files.mjs";
import { startSapflowBroadcastPipeline } from "../src/sapflow-broadcast-pipeline.mjs";
import { validateSapflowOrigin, parseSapflowMedia } from "../src/sapflow-hls.mjs";

const firstPrefix = "aaaaaaaaaaaa", secondPrefix = "bbbbbbbbbbbb";
const sourcePath = "/live/event-pilot/";
const master = '#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=2600000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720\nstream.m3u8\n';
const masterHeader = "x-sapflow-master";
const encodeMaster = body => Buffer.from(body).toString("base64url");
const media = (prefix, sequence, extra, { firstDiscontinuity = false } = {}) =>
  `#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${sequence}\n#EXT-X-DISCONTINUITY-SEQUENCE:0\n` +
  `#EXT-X-MAP:URI="${prefix}_init.mp4"\n` + (firstDiscontinuity ? "#EXT-X-DISCONTINUITY\n" : "") +
  `#EXTINF:2.00000,\n${prefix}_seg${sequence}.mp4\n` + (extra ? `#EXTINF:2.00000,\n${prefix}_seg${sequence + 1}.mp4\n` : "");

async function until(predicate, message) {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await pause(20);
  }
  assert.fail(message);
}

async function startSapflowReloadFixture(t, { publicationIntervalMs = 80, publicationNow, holdMaster = false, heldAsset } = {}) {
  const mediaDir = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-sapflow-reload-"));
  const requests = [];
  const origin = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const name = url.pathname.slice(sourcePath.length);
    if (name === "stream.m3u8" || name === heldAsset || (holdMaster && name === "index.m3u8")) {
      requests.push({ name, query: url.searchParams, receivedAt: performance.now(), response, closed: once(response, "close") });
      return;
    }
    response.end(name === "index.m3u8" ? master : name);
  });
  let pipeline;
  t.after(async () => {
    try { await pipeline?.close(); }
    finally {
      origin.closeAllConnections();
      if (origin.listening) await new Promise(done => origin.close(done));
      await rm(mediaDir, { recursive: true, force: true });
    }
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  pipeline = await startSapflowBroadcastPipeline({
    origin: `http://127.0.0.1:${origin.address().port}${sourcePath}`, mediaDir, publicationIntervalMs, publicationNow,
  });
  return {
    mediaDir, pipeline, requests, publicationIntervalMs,
    requestAt: index => until(() => requests[index], `did not receive upstream request ${index + 1}`),
    playlist: () => readFile(join(mediaDir, "stream.m3u8"), "utf8"),
  };
}

function answerSapflowReload(request, body, { capability = true, status = 200, headers = {}, masterBody = master } = {}) {
  const respondedAt = performance.now();
  const advertised = capability && status === 200
    ? { "x-sapflow-whole-reload": "1", [masterHeader]: encodeMaster(masterBody) } : {};
  request.response.writeHead(status, { ...advertised, ...headers });
  request.response.end(body);
  return respondedAt;
}

async function answerSapflowMaster(fixture, index, body) {
  const request = await fixture.requestAt(index);
  assert.equal(request.name, "index.m3u8");
  assert.deepEqual([...request.query], []);
  const answeredAt = performance.now();
  request.response.end(body);
  return answeredAt;
}

function assertSapflowReload(request, prefix, msn) {
  assert.equal(request.name, "stream.m3u8");
  assert.deepEqual([...request.query].sort(), prefix === undefined ? [] : [
    ["_HLS_msn", String(msn)],
    ["sapflow_prefix", prefix],
  ]);
}

test("Sapflow keeps paced plain reloads for an origin without whole-reload support", async t => {
  const fixture = await startSapflowReloadFixture(t);
  const original = media(firstPrefix, 7, false);
  const initial = await fixture.requestAt(0);
  assertSapflowReload(initial);
  answerSapflowReload(initial, original, { capability: false });
  let request = await fixture.requestAt(1);
  for (let index = 2; index <= 3; index++) {
    assertSapflowReload(request);
    const answeredAt = answerSapflowReload(request, original, { capability: false });
    request = await fixture.requestAt(index);
    assert.ok(request.receivedAt - answeredAt >= fixture.publicationIntervalMs - 2);
  }
  assertSapflowReload(request);
  assert.equal(fixture.pipeline.metrics().publications, 1);
});

test("Sapflow negotiates one whole-segment wait and validates its body before publication", { timeout: 8000 }, async t => {
  const nextSegment = `${firstPrefix}_seg8.mp4`;
  let publicationTime = 1000;
  const fixture = await startSapflowReloadFixture(t, {
    publicationIntervalMs: 4000, publicationNow: () => publicationTime, heldAsset: nextSegment,
  });
  const initial = await fixture.requestAt(0);
  assertSapflowReload(initial);
  answerSapflowReload(initial, media(firstPrefix, 7, false));
  await fixture.pipeline.ready({ timeoutMs: 2000 });
  const previous = await fixture.playlist();

  const blocked = await fixture.requestAt(1);
  assertSapflowReload(blocked, firstPrefix, 8);
  publicationTime += 12_000;
  assert.equal(fixture.pipeline.hasFreshPublication(), false);
  answerSapflowReload(blocked, media(firstPrefix, 7, true));
  const asset = await fixture.requestAt(2);
  assert.equal(asset.name, nextSegment);
  assert.deepEqual([...asset.query], []);
  assert.equal(await fixture.playlist(), previous);
  assert.equal(fixture.pipeline.hasFreshPublication(), false);
  const nextPublication = fixture.pipeline.ready({ timeoutMs: 2000 });
  asset.response.end(nextSegment);

  await nextPublication;
  const nextWait = await fixture.requestAt(3);
  assertSapflowReload(nextWait, firstPrefix, 9);
  assert.equal(await readFile(join(fixture.mediaDir, nextSegment), "utf8"), nextSegment);
  assert.equal(fixture.pipeline.metrics().publications, 2);
  await fixture.pipeline.close();
  await nextWait.closed;
  assert.equal(nextWait.response.writableEnded, false, "shutdown must cancel the parked request");
  assert.equal(fixture.requests.length, 4);
});

test("Sapflow paces plain recovery after an unsuccessful negotiated wait", async t => {
  const original = media(firstPrefix, 7, false);
  const advanced = media(firstPrefix, 7, true);
  const failures = [
    { label: "server timeout", status: 503 },
    { label: "unchanged playlist", body: original },
    { label: "wrong prefix", body: media(secondPrefix, 8, false) },
    { label: "invalid playlist", body: "not a playlist" },
    { label: "lost capability", body: advanced, capability: false },
    { label: "encoded playlist", body: advanced, headers: { "content-encoding": "gzip" } },
  ];
  for (const { label, body, ...options } of failures) {
    await t.test(label, async t => {
      let publicationTime = 1000;
      const fixture = await startSapflowReloadFixture(t, { publicationNow: () => publicationTime });
      const initial = await fixture.requestAt(0);
      assertSapflowReload(initial);
      answerSapflowReload(initial, original);
      const blocked = await fixture.requestAt(1);
      assertSapflowReload(blocked, firstPrefix, 8);
      const previous = await fixture.playlist();
      publicationTime += 12_000;

      const answeredAt = answerSapflowReload(blocked, body, options);
      const recovery = await fixture.requestAt(2);
      assertSapflowReload(recovery);
      assert.ok(recovery.receivedAt - answeredAt >= fixture.publicationIntervalMs - 2);
      assert.equal(await fixture.playlist(), previous);
      assert.equal(fixture.pipeline.hasFreshPublication(), false);
      assert.equal(fixture.pipeline.metrics().publications, 1);

      const recoveryAnsweredAt = answerSapflowReload(recovery, original);
      const nextPlain = await fixture.requestAt(3);
      assertSapflowReload(nextPlain);
      assert.ok(nextPlain.receivedAt - recoveryAnsweredAt >= fixture.publicationIntervalMs - 2);
      answerSapflowReload(nextPlain, advanced);
      assertSapflowReload(await fixture.requestAt(4), firstPrefix, 9);
      assert.equal(fixture.pipeline.metrics().publications, 2);
    });
  }
});

test("Sapflow resets a stale whole-reload coordinate and preserves the local timeline", async t => {
  const fixture = await startSapflowReloadFixture(t);
  const original = await fixture.requestAt(0);
  assertSapflowReload(original);
  answerSapflowReload(original, media(firstPrefix, 100, false));
  const blocked = await fixture.requestAt(1);
  assertSapflowReload(blocked, firstPrefix, 101);

  const answeredAt = answerSapflowReload(blocked, undefined, { status: 409 });
  const recovery = await fixture.requestAt(2);
  assertSapflowReload(recovery);
  assert.ok(recovery.receivedAt - answeredAt >= fixture.publicationIntervalMs - 2);
  answerSapflowReload(recovery, media(secondPrefix, 2, false, { firstDiscontinuity: true }));
  const nextWait = await fixture.requestAt(3);
  assertSapflowReload(nextWait, secondPrefix, 3);

  const published = parseSapflowMedia((await fixture.playlist()).replace(/^# relayswarm-sapflow:[^\n]+\n/mu, ""));
  assert.deepEqual([published.firstSequence, published.lastSequence, published.lastDiscontinuity], [101, 101, 1]);
  assert.equal(published.prefix, secondPrefix);
  assert.equal(await readFile(join(fixture.mediaDir, `${firstPrefix}_seg100.mp4`), "utf8"), `${firstPrefix}_seg100.mp4`);
});

test("Sapflow publishes the exact inline master across bandwidth and presentation changes without a separate request", async t => {
  const rawMaster = master.replaceAll("\n", "\r\n");
  const advancedMaster = rawMaster.replace("2600000", "3200000").padEnd(4096, "\n");
  const resetMaster = master.replace("1280x720", "1920x1080");
  const fixture = await startSapflowReloadFixture(t, { holdMaster: true });
  const initial = await fixture.requestAt(0);
  assertSapflowReload(initial);
  answerSapflowReload(initial, media(firstPrefix, 100, false), { masterBody: rawMaster });
  const blocked = await fixture.requestAt(1);
  assertSapflowReload(blocked, firstPrefix, 101);
  const storedMaster = () => readFile(join(fixture.mediaDir, "master.m3u8"), "utf8");
  assert.equal(await storedMaster(), rawMaster);

  answerSapflowReload(blocked, media(firstPrefix, 100, true), { masterBody: advancedMaster });
  const blockedAgain = await fixture.requestAt(2);
  assertSapflowReload(blockedAgain, firstPrefix, 102);
  assert.equal(await storedMaster(), advancedMaster);

  answerSapflowReload(blockedAgain, undefined, { status: 409 });
  const recovery = await fixture.requestAt(3);
  assertSapflowReload(recovery);
  answerSapflowReload(recovery, media(secondPrefix, 2, false, { firstDiscontinuity: true }), { masterBody: resetMaster });
  assertSapflowReload(await fixture.requestAt(4), secondPrefix, 3);
  const published = parseSapflowMedia((await fixture.playlist()).replace(/^# relayswarm-sapflow:[^\n]+\n/mu, ""));
  assert.deepEqual([published.prefix, published.lastSequence, published.lastDiscontinuity], [secondPrefix, 102, 1]);
  assert.equal(await storedMaster(), resetMaster);
  assert.equal(await readFile(join(fixture.mediaDir, `${firstPrefix}_seg100.mp4`), "utf8"), `${firstPrefix}_seg100.mp4`);
  assert.equal(fixture.pipeline.hasFreshPublication(), true);
  assert.equal(fixture.pipeline.metrics().publications, 3);
  assert.equal(fixture.requests.filter(request => request.name === "index.m3u8").length, 0);
});

test("Sapflow rejects a malformed inline master before fetching assets", async t => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  // A final group with one byte has four unused bits. Flip one of those bits.
  const partialGroup = encodeMaster(master + "\n".repeat((4 - master.length % 3) % 3));
  const noncanonical = partialGroup.slice(0, -1) + alphabet[alphabet.indexOf(partialGroup.at(-1)) + 1];
  const invalid = [
    ["empty", ""],
    ["padded", encodeMaster(master) + "="],
    ["noncanonical trailing bits", noncanonical],
    ["oversized", encodeMaster(master.padEnd(4097, "\n"))],
    ["unparsable", encodeMaster("#EXTM3U\nsegment.mp4\n")],
  ];
  for (const [label, value] of invalid) {
    await t.test(label, async t => {
      let publicationTime = 1000;
      const fixture = await startSapflowReloadFixture(t, { holdMaster: true, publicationNow: () => publicationTime });
      const initial = await fixture.requestAt(0);
      assertSapflowReload(initial);
      answerSapflowReload(initial, media(firstPrefix, 7, false));
      const blocked = await fixture.requestAt(1);
      assertSapflowReload(blocked, firstPrefix, 8);
      const previous = await fixture.playlist();
      publicationTime += 12_000;

      const answeredAt = answerSapflowReload(blocked, media(firstPrefix, 7, true), { headers: { [masterHeader]: value } });
      const recovery = await fixture.requestAt(2);
      assertSapflowReload(recovery);
      assert.ok(recovery.receivedAt - answeredAt >= fixture.publicationIntervalMs - 2);
      assert.equal(await fixture.playlist(), previous);
      assert.equal(await readFile(join(fixture.mediaDir, "master.m3u8"), "utf8"), master);
      await assert.rejects(stat(join(fixture.mediaDir, `${firstPrefix}_seg8.mp4`)), { code: "ENOENT" });
      assert.equal(fixture.pipeline.hasFreshPublication(), false);
      assert.equal(fixture.pipeline.metrics().publications, 1);
    });
  }
});

test("Sapflow without an inline master checks the original media bytes before switching masters", async t => {
  const resetMaster = master.replace("1280x720", "1920x1080");
  let publicationTime = 1000;
  const fixture = await startSapflowReloadFixture(t, { holdMaster: true, publicationNow: () => publicationTime });
  const legacy = { capability: false };
  const originalMedia = media(firstPrefix, 100, false);
  const initial = await fixture.requestAt(0);
  assertSapflowReload(initial);
  answerSapflowReload(initial, originalMedia, legacy);
  await answerSapflowMaster(fixture, 1, master);
  const initialRepeat = await fixture.requestAt(2);
  assertSapflowReload(initialRepeat);
  answerSapflowReload(initialRepeat, originalMedia, legacy);
  await fixture.pipeline.ready({ timeoutMs: 2000 });
  const previous = await fixture.playlist();
  publicationTime += 12_000;

  const oldPresentation = media(firstPrefix, 100, true);
  const beforeSwitch = await fixture.requestAt(3);
  assertSapflowReload(beforeSwitch);
  answerSapflowReload(beforeSwitch, oldPresentation, legacy);
  await answerSapflowMaster(fixture, 4, resetMaster);
  const changedRepeat = await fixture.requestAt(5);
  assertSapflowReload(changedRepeat);
  const answeredAt = answerSapflowReload(changedRepeat, oldPresentation.replaceAll("\n", "\r\n"), legacy);
  const recovery = await fixture.requestAt(6);
  assertSapflowReload(recovery);
  assert.ok(recovery.receivedAt - answeredAt >= fixture.publicationIntervalMs - 2);
  assert.equal(await fixture.playlist(), previous);
  assert.equal(await readFile(join(fixture.mediaDir, "master.m3u8"), "utf8"), master);
  await assert.rejects(stat(join(fixture.mediaDir, `${firstPrefix}_seg101.mp4`)), { code: "ENOENT" });
  assert.equal(fixture.pipeline.hasFreshPublication(), false);

  const resetMedia = media(secondPrefix, 2, false, { firstDiscontinuity: true });
  answerSapflowReload(recovery, resetMedia, legacy);
  await answerSapflowMaster(fixture, 7, master);
  const matchingRepeat = await fixture.requestAt(8);
  assertSapflowReload(matchingRepeat);
  answerSapflowReload(matchingRepeat, resetMedia, legacy);
  await fixture.pipeline.ready({ timeoutMs: 2000 });
  const published = parseSapflowMedia((await fixture.playlist()).replace(/^# relayswarm-sapflow:[^\n]+\n/mu, ""));
  assert.deepEqual([published.prefix, published.lastSequence, published.lastDiscontinuity], [secondPrefix, 101, 1]);
  assert.equal(await readFile(join(fixture.mediaDir, "master.m3u8"), "utf8"), master);
  assert.equal(fixture.pipeline.metrics().publications, 2);

  const init = `${secondPrefix}_init1.mp4`;
  const changedMap = resetMedia + `#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="${init}"\n#EXTINF:2.00000,\n${secondPrefix}_seg3.mp4\n`;
  const beforeMap = await fixture.requestAt(9);
  assertSapflowReload(beforeMap);
  answerSapflowReload(beforeMap, changedMap, legacy);
  await answerSapflowMaster(fixture, 10, master);
  const mapRepeat = await fixture.requestAt(11);
  assertSapflowReload(mapRepeat);
  assert.equal((await fixture.playlist()).includes(init), false);
  answerSapflowReload(mapRepeat, changedMap, legacy);
  assertSapflowReload(await fixture.requestAt(12));
  assert.ok((await fixture.playlist()).includes(init));
  assert.equal(await readFile(join(fixture.mediaDir, init), "utf8"), init);
  assert.equal(fixture.pipeline.metrics().publications, 3);
});

test("Sapflow wakes startup waiters when a complete snapshot becomes available", { timeout: 8000 }, async (t) => {
  const mediaDir = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-sapflow-ready-"));
  const playlistRequest = Promise.withResolvers();
  const origin = createServer((req, res) => {
    const name = req.url.slice(sourcePath.length);
    if (name === "stream.m3u8") {
      res.setHeader(masterHeader, encodeMaster(master));
      playlistRequest.resolve(res);
    } else res.end(name === "index.m3u8" ? master : name);
  });
  let pipeline;
  t.after(async () => {
    try { await pipeline?.close(); }
    finally {
      origin.closeAllConnections();
      if (origin.listening) await new Promise(done => origin.close(done));
      await rm(mediaDir, { recursive: true, force: true });
    }
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  let publicationTime = 1000;
  pipeline = await startSapflowBroadcastPipeline({
    origin: `http://127.0.0.1:${origin.address().port}${sourcePath}`, mediaDir,
    publicationIntervalMs: 5000, publicationNow: () => publicationTime,
  });
  const playlistResponse = await playlistRequest.promise;
  const ready = Promise.all([pipeline.ready({ timeoutMs: 0 }), pipeline.ready({ timeoutMs: Number.MAX_SAFE_INTEGER })]);
  await assert.rejects(pipeline.ready({ timeoutMs: 25 }), /startup deadline/u);
  playlistResponse.end(media(firstPrefix, 7, false));
  const readyTooLate = Symbol();
  const result = await Promise.race([ready, pause(1500, readyTooLate, { ref: false })]);
  assert.notEqual(result, readyTooLate, "readiness should wake before the next publication poll");
  assert.equal(pipeline.metrics().hls.state, "publishing");
  assert.equal(await readFile(join(mediaDir, "master.m3u8"), "utf8"), master);
  assert.equal(await readFile(join(mediaDir, `${firstPrefix}_seg7.mp4`), "utf8"), `${firstPrefix}_seg7.mp4`);

  publicationTime += 12_000;
  const stopped = assert.rejects(pipeline.ready({ timeoutMs: 0 }), /pipeline stopped/u);
  await pipeline.close();
  await stopped;
});

test("Sapflow publication holds a complete snapshot across a partial refresh and rebases a new presentation after restarting", { timeout: 15_000 }, async (t) => {
  const mediaDir = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-sapflow-source-"));
  const requests = new Map();
  let source, missing = null, pipeline;
  const origin = createServer((req, res) => {
    assert.ok(req.url.startsWith(sourcePath));
    const name = req.url.slice(sourcePath.length);
    requests.set(name, (requests.get(name) ?? 0) + 1);
    if (!source || name === missing) { res.writeHead(404).end(); return; }
    if (name === "index.m3u8") res.end(master);
    else if (name === "stream.m3u8") res.end(source);
    else { assert.match(name, /^(?:a{12}|b{12})_(?:init|seg\d+)\.mp4$/u); res.end(name); }
  });
  t.after(async () => {
    try { await pipeline?.close(); }
    finally {
      origin.closeAllConnections();
      if (origin.listening) await new Promise(done => origin.close(done));
      await rm(mediaDir, { recursive: true, force: true });
    }
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  let publicationTime = 1000;
  const options = { origin: `http://127.0.0.1:${origin.address().port}${sourcePath}`, mediaDir,
    publicationIntervalMs: 30, publicationNow: () => publicationTime };
  const localMedia = () => readFile(join(mediaDir, "stream.m3u8"), "utf8");
  pipeline = await startSapflowBroadcastPipeline(options);
  assert.equal(pipeline.hasFreshPublication(), false);
  await assert.rejects(pipeline.ready({ timeoutMs: 70 }), /startup deadline/u);
  await assert.rejects(startSapflowBroadcastPipeline(options), /exclusive lease/u);

  const masterPath = join(mediaDir, "master.m3u8");
  await mkdir(masterPath);
  source = media(firstPrefix, 7, false).replace("#EXT-X-MEDIA-SEQUENCE:7", "#EXT-X-MEDIA-SEQUENCE:6")
    .replace("#EXTINF:2.00000,", "#EXT-X-GAP\n#EXTINF:2.00000,\ngap.mp4\n#EXTINF:2.00000,");
  await until(() => pipeline.metrics().hls.state === "publication-error", "did not observe the interrupted master publication");
  assert.match(await localMedia(), /#EXT-X-MEDIA-SEQUENCE:7\b/u);
  assert.equal(pipeline.hasFreshPublication(), false);
  const repaired = pipeline.ready({ timeoutMs: 2000 });
  await rmdir(masterPath);
  await repaired;
  assert.equal(pipeline.hasFreshPublication(), true);
  const original = await localMedia();
  assert.match(original, /#EXT-X-MEDIA-SEQUENCE:7\b/u);
  assert.doesNotMatch(original, /gap\.mp4/u);
  assert.equal(requests.has("gap.mp4"), false);
  assert.equal(await readFile(join(mediaDir, `${firstPrefix}_seg7.mp4`), "utf8"), `${firstPrefix}_seg7.mp4`);
  publicationTime += 11_999;
  assert.equal(pipeline.hasFreshPublication(), true);
  publicationTime++;
  assert.equal(pipeline.hasFreshPublication(), false);

  source = media(firstPrefix, 7, true).replace("seg7.mp4", "seg42.mp4");
  await until(() => pipeline.metrics().hls.state === "publication-error", "did not reject the changed segment context");
  assert.equal(await localMedia(), original);
  assert.equal(requests.has(`${firstPrefix}_seg42.mp4`), false);

  missing = `${firstPrefix}_seg8.mp4`;
  source = media(firstPrefix, 7, true);
  await until(() => pipeline.metrics().hls.state === "upstream-unavailable", "did not observe the incomplete candidate");
  assert.equal(await localMedia(), original);
  missing = null;
  const advanced = await until(async () => {
    const text = await localMedia();
    return pipeline.hasFreshPublication() && text.includes(`${firstPrefix}_seg8.mp4`) && text;
  }, "did not publish the completed candidate");
  assert.equal(requests.get(`${firstPrefix}_seg7.mp4`), 1);
  await pipeline.close();
  assert.equal(pipeline.hasFreshPublication(), false);

  source = null;
  pipeline = await startSapflowBroadcastPipeline(options);
  await assert.rejects(pipeline.ready({ timeoutMs: 70 }), /startup deadline/u);
  assert.equal(await localMedia(), advanced);
  source = media(secondPrefix, 7, true, { firstDiscontinuity: true });
  await pipeline.ready({ timeoutMs: 2000 });
  assert.equal(pipeline.hasFreshPublication(), true);
  const recovered = await localMedia();
  const publicMedia = parseSapflowMedia(recovered.replace(/^# relayswarm-sapflow:[^\n]+\n/mu, ""));
  assert.deepEqual([publicMedia.firstSequence, publicMedia.lastSequence, publicMedia.lastDiscontinuity], [9, 10, 1]);
  assert.equal(await readFile(join(mediaDir, `${firstPrefix}_seg8.mp4`), "utf8"), `${firstPrefix}_seg8.mp4`);
  await pipeline.close();
  pipeline = await startSapflowBroadcastPipeline(options);
  await pipeline.ready({ timeoutMs: 2000, allowHeldPublication: true });
  await assert.rejects(pipeline.ready({ timeoutMs: 70 }), /startup deadline/u);
  assert.equal(pipeline.hasFreshPublication(), false);
  assert.equal(await localMedia(), recovered);
  assert.equal(pipeline.metrics().publications, 0);
  assert.equal(requests.get(`${secondPrefix}_seg7.mp4`), 1);
});

test("Sapflow origin validation rejects alternate endpoints and credentials", () => {
  assert.equal(validateSapflowOrigin("http://[::1]:8888/live/event-pilot").pathname, sourcePath);
  for (const origin of ["http://127.1:8888/live/event-pilot", "http://127.0.0.1/live/event-pilot",
    "http://name:secret@127.0.0.1:8888/live/event-pilot", "http://127.0.0.1:8888/live/event-pilot/?a=b",
    "http://127.0.0.1:8888/live/event-pilot/../event-other", "https://127.0.0.1:8888/live/event-pilot"]) {
    assert.throws(() => validateSapflowOrigin(origin), /loopback/u);
  }
});

test("Sapflow stages a segment during transfer and publishes it only after a complete retry", { timeout: 10_000 }, async (t) => {
  const mediaDir = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-sapflow-stream-"));
  const segmentName = `${firstPrefix}_seg8.mp4`;
  const segmentPath = join(mediaDir, segmentName);
  const mediaPath = join(mediaDir, "stream.m3u8");
  const payload = Buffer.alloc(512 * 1024, 0x65);
  const firstChunk = payload.subarray(0, 128 * 1024);
  let source = media(firstPrefix, 7, false);
  let partial, retry = false, pipeline;
  const origin = createServer((req, res) => {
    const name = req.url.slice(sourcePath.length);
    if (name === "index.m3u8") res.end(master);
    else if (name === "stream.m3u8") res.end(source);
    else if (name !== segmentName) res.end(name);
    else if (retry) res.end(payload);
    else if (!partial) {
      partial = res;
      res.writeHead(200, { "content-length": payload.length });
      res.write(firstChunk);
    } else res.writeHead(404).end();
  });
  t.after(async () => {
    try { await pipeline?.close(); }
    finally {
      origin.closeAllConnections();
      if (origin.listening) await new Promise(done => origin.close(done));
      await rm(mediaDir, { recursive: true, force: true });
    }
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  pipeline = await startSapflowBroadcastPipeline({
    origin: `http://127.0.0.1:${origin.address().port}${sourcePath}`, mediaDir, publicationIntervalMs: 100,
  });
  await pipeline.ready({ timeoutMs: 2000 });
  const original = await readFile(mediaPath, "utf8");
  source = media(firstPrefix, 7, true);
  const stageName = await until(async () => {
    const file = (await readdir(mediaDir)).find(name => name.startsWith(`${segmentName}.`) && name.endsWith(".tmp"));
    return file && (await stat(join(mediaDir, file))).size === firstChunk.length && file;
  }, "did not write a partial response into the staging file");
  assert.equal(await readFile(mediaPath, "utf8"), original);
  await assert.rejects(stat(segmentPath), { code: "ENOENT" });
  partial.destroy();
  await until(() => pipeline.metrics().hls.state === "publication-error", "did not reject the truncated response");
  await assert.rejects(stat(join(mediaDir, stageName)), { code: "ENOENT" });
  await assert.rejects(stat(segmentPath), { code: "ENOENT" });
  assert.equal(await readFile(mediaPath, "utf8"), original);

  retry = true;
  await until(async () => (await readFile(mediaPath, "utf8")).includes(segmentName), "did not publish the retry");
  assert.deepEqual(await readFile(segmentPath), payload);
  assert.equal(pipeline.metrics().publications, 2);
});

test("broadcaster reopens the last complete Sapflow presentation while its source is down", { timeout: 20_000 }, async (t) => {
  const state = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-sapflow-cli-recovery-"));
  const cli = fileURLToPath(new URL("../scripts/broadcast.mjs", import.meta.url));
  const previousFile = `${firstPrefix}_seg7.mp4`;
  let source = media(firstPrefix, 7, false), current;
  const origin = createServer((req, res) => {
    if (!source || !req.url.startsWith(sourcePath)) { res.writeHead(404).end(); return; }
    const name = req.url.slice(sourcePath.length);
    res.end(name === "index.m3u8" ? master : name === "stream.m3u8" ? source : name);
  });
  t.after(async () => {
    try { await current?.close(); }
    finally {
      origin.closeAllConnections();
      if (origin.listening) await new Promise(done => origin.close(done));
      await rm(state, { recursive: true, force: true });
    }
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");

  async function start(port = "0") {
    const child = spawn(process.execPath, [cli, "--state-dir", state, "--port", port, "--sapflow-origin",
      `http://127.0.0.1:${origin.address().port}${sourcePath}`], { stdio: ["ignore", "pipe", "inherit"] });
    const exit = once(child, "exit");
    let output = "";
    child.stdout.on("data", bytes => { output += bytes; });
    current = { async close() { child.kill("SIGTERM"); assert.deepEqual(await exit, [0, null]); } };
    return until(() => {
      assert.equal(child.exitCode, null, "Sapflow broadcaster quit before opening the player");
      return output.match(/RelaySwarm broadcaster player: (\S+)/u)?.[1];
    }, "the Sapflow broadcaster did not open the player");
  }

  const initial = await start();
  const token = (await readFile(join(state, "operator-token"), "utf8")).trim();
  const signedStatus = async base => {
    const event = await (await fetch(`${base}/stream.json`)).json();
    const { streamEvent } = await (await fetch(`${base}/session.json`)).json();
    assert.equal(event.pubkey, streamEvent.pubkey);
    assert.equal(verifyEvent(event), true);
    return event.tags.find(([name]) => name === "status")?.[1];
  };
  const playback = async base => {
    const session = await (await fetch(`${base}/session.json`)).json();
    const playlist = await (await fetch(`${base}/media/stream.m3u8`)).text();
    const response = await fetch(`${base}/media/${previousFile}`, { headers: { range: "bytes=0-3" } });
    assert.equal(response.status, 206);
    return { swarmId: session.swarmId, streamId: session.streamEvent.id, playlist, bytes: await response.text() };
  };
  const before = await playback(initial);
  assert.equal(before.bytes, "aaaa");
  assert.equal(await signedStatus(initial), "live");
  await current.close();
  current = null;
  source = null;

  const reopened = await start(new URL(initial).port);
  assert.equal(reopened, initial);
  assert.deepEqual(await playback(reopened), before);
  assert.equal(await signedStatus(reopened), "ended");
  const status = await until(async () => {
    const value = await (await fetch(`${reopened}/operator/status`, { headers: { authorization: `Bearer ${token}` } })).json();
    return value.broadcast.hls.state === "upstream-unavailable" && value;
  }, "the reopened Sapflow player did not observe the unavailable source");
  assert.equal(status.broadcast.publications, 0);
  assert.ok(Number.isFinite(Date.parse(status.broadcast.lastPublishedAt)));
  source = media(firstPrefix, 7, false);
  await until(async () => {
    const value = await (await fetch(`${reopened}/operator/status`, { headers: { authorization: `Bearer ${token}` } })).json();
    return value.broadcast.hls.state === "holding-publication";
  }, "the reopened Sapflow player did not observe the unchanged source");
  assert.equal(await signedStatus(reopened), "ended");
  source = media(secondPrefix, 7, false);
  await until(async () => (await (await fetch(`${reopened}/media/stream.m3u8`)).text()).includes(`${secondPrefix}_seg7.mp4`),
    "the reopened Sapflow player did not publish the returning source");
  await until(async () => await signedStatus(reopened) === "live", "the advancing Sapflow publication did not advertise live");
});

test("Sapflow retains a slid segment and init map across restart and cache pressure", { timeout: 15_000 }, async (t) => {
  const mediaDir = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-sapflow-retention-"));
  const localMedia = () => readFile(join(mediaDir, "stream.m3u8"), "utf8");
  const checkpointPath = join(mediaDir, ".sapflow-retained-files.json");
  const checkpoint = () => readFile(checkpointPath, "utf8");
  const prefix = firstPrefix;
  const oldSegment = `${prefix}_seg7.mp4`, oldMap = `${prefix}_init.mp4`, newMap = `${prefix}_init2.mp4`;
  const object = seq => `#EXTINF:2.00000,\n${prefix}_seg${seq}.mp4\n`;
  const rolled = media(prefix, 8, true).replace(oldMap, newMap).replace("DISCONTINUITY-SEQUENCE:0", "DISCONTINUITY-SEQUENCE:1");
  let source = media(prefix, 7, false) + `#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="${newMap}"\n` + object(8);
  const origin = createServer((req, res) => {
    const name = req.url.slice(sourcePath.length);
    if (name === "index.m3u8") res.end(master);
    else if (name === "stream.m3u8") res.end(source);
    else res.end(name);
  });
  let pipeline;
  t.after(async () => {
    try { await pipeline?.close(); }
    finally {
      origin.closeAllConnections();
      if (origin.listening) await new Promise(done => origin.close(done));
      await rm(mediaDir, { recursive: true, force: true });
    }
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const options = { origin: `http://127.0.0.1:${origin.address().port}${sourcePath}`, mediaDir, publicationIntervalMs: 30 };
  const monotonicNow = performance.now.bind(performance);
  let elapsedMs = 0;
  t.mock.method(performance, "now", () => monotonicNow() + elapsedMs);
  pipeline = await startSapflowBroadcastPipeline(options);
  await pipeline.ready({ timeoutMs: 2000 });
  source = rolled;
  const stable = await until(async () => {
    const text = await localMedia();
    return text.includes("#EXT-X-MEDIA-SEQUENCE:8\n") && text;
  }, "did not rotate the cached playlist");
  await pipeline.close();

  const actual = new Map(JSON.parse(await checkpoint()).files);
  assert.equal(actual.get(oldSegment), 6000);
  assert.equal(actual.get(oldMap), 6000);
  assert.equal(actual.get(newMap), 6000);
  for (const name of [oldSegment, oldMap]) {
    assert.equal(await readFile(join(mediaDir, name), "utf8"), name);
    await utimes(join(mediaDir, name), 10, 10);
  }

  // Model earlier unexpired publications with tiny named assets. Fill the real
  // file-count cap without allocating the byte cap or changing runtime limits.
  const maxEntries = 1024;
  const full = await createBroadcastRetainedFiles({
    load: checkpoint,
    save: value => writeFile(checkpointPath, value),
    isAssetName: name => /^(?:[a-f0-9]{12})_(?:init\d*|seg\d+)\.mp4$/u.test(name),
    maxEntries,
  });
  const filler = new Map();
  for (let i = 0; i < maxEntries - actual.size; i++) filler.set(`${prefix}_seg${1000 + i}.mp4`, 6000);
  const names = [...filler.keys()];
  for (let i = 0; i < names.length; i += 16) {
    await Promise.all(names.slice(i, i + 16).map(name => writeFile(join(mediaDir, name), "x", { mode: 0o600 })));
  }
  await full.beforePublish(filler);

  elapsedMs += 10_000;
  pipeline = await startSapflowBroadcastPipeline(options);
  await pipeline.ready({ timeoutMs: 2000, allowHeldPublication: true });
  assert.equal(pipeline.metrics().cachedAssets, maxEntries);
  source = rolled + object(10) + object(11);
  await until(() => pipeline.metrics().hls.state === "publication-error", "did not hold publication at the file cap");
  assert.equal(await localMedia(), stable);
  assert.equal(pipeline.metrics().publications, 0);
  for (const name of [oldSegment, oldMap]) assert.equal(await readFile(join(mediaDir, name), "utf8"), name);

  elapsedMs += 7000;
  await until(() => pipeline.metrics().publications === 1, "did not resume publication after grace");
  assert.ok((await localMedia()).includes(`${prefix}_seg11.mp4`));
  for (const name of [oldSegment, oldMap]) await assert.rejects(readFile(join(mediaDir, name)), { code: "ENOENT" });
  for (const name of [newMap, `${prefix}_seg8.mp4`, `${prefix}_seg11.mp4`]) {
    assert.equal(await readFile(join(mediaDir, name), "utf8"), name);
  }
});
