#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { verifySegmentCommitment } from "../src/browser/segment-commitment.mjs";
import { parseHlsMaster, parseHlsMedia } from "../src/hls-media-catalogue.mjs";
import { installBroadcastRecoveryFrameProbe } from "./support/broadcast-recovery-frame-probe.mjs";
import { startBroadcastRtmpSuspension } from "./support/broadcast-rtmp-suspension.mjs";

const fixtureSha256 = "016bc4e0e819cdb94a032f12c45485f56524189ffdd5855280fc4e5f34549a6b";
const fixtureBytes = 11_565_393;
const maxAssetBytes = 8 * 1024 * 1024;
const playlistBytes = 65_536;
const senderOutageMs = 3900;
const project = fileURLToPath(new URL("..", import.meta.url));
const hash = value => createHash("sha256").update(value).digest("hex");
const names = ["sapflow", "rtmp-publish", "ffmpeg", "ffprobe", "input", "chrome", "receipt"];
const { values } = parseArgs({ options: { ...Object.fromEntries(names.map(name => [name, { type: "string" }])),
  "buffer-trial": { type: "boolean", default: false } } });
for (const name of names) assert.ok(values[name], `--${name} is required`);
const bufferTrial = values["buffer-trial"];
const epoch = () => performance.timeOrigin + performance.now();

const interruption = new AbortController();
const interrupt = () => interruption.abort(new Error("Broadcast qualification interrupted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

async function digestFile(path) {
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(path, { signal: interruption.signal })) digest.update(bytes);
  return digest.digest("hex");
}

async function executable(value) {
  assert.ok(isAbsolute(value), `Expected an absolute executable path for ${value}`);
  const path = await realpath(value);
  assert.ok((await stat(path)).isFile(), "Expected a regular executable file");
  await access(path, constants.X_OK);
  return path;
}

async function localPorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(socket => {
      const ready = once(socket, "listening");
      socket.listen(0, "127.0.0.1");
      return ready;
    }));
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(done => socket.close(done))));
  }
}

function child(label, file, args, directory, env) {
  const process = spawn(file, args, { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "", spawnError;
  process.stdout.setEncoding("utf8").on("data", data => { output = (output + data).slice(-8192); });
  process.stderr.setEncoding("utf8").on("data", data => { errors = (errors + data).slice(-8192); });
  process.once("error", error => { spawnError = error; });
  const closed = new Promise(done => process.once("close", (code, signal) => done({ code, signal })));
  return {
    check() {
      if (spawnError) throw spawnError;
      assert.ok(process.exitCode === null && process.signalCode === null, `${label} stopped: ${errors.trim()}`);
    },
    output: () => output,
    async close(signal = "SIGTERM") {
      if (process.exitCode !== null || process.signalCode !== null || spawnError) return closed;
      process.kill(signal);
      const force = setTimeout(() => process.kill("SIGKILL"), 4000);
      try { return await closed; } finally { clearTimeout(force); }
    },
  };
}

async function waitFor(probe, label, timeoutMs = 12_000) {
  const deadline = performance.now() + timeoutMs;
  do {
    interruption.signal.throwIfAborted();
    const result = await probe();
    if (result) return result;
    await sleep(100, undefined, { signal: interruption.signal });
  } while (performance.now() < deadline);
  throw new Error(label);
}

async function read(origin, path, { bytes = playlistBytes, status = 200, range } = {}) {
  const url = new URL(path, origin);
  assert.equal(url.origin, new URL(origin).origin, "Request left the owned origin");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([interruption.signal, AbortSignal.timeout(2000)]),
    ...(range && { headers: { range } }) });
  try {
    assert.equal(response.status, status, `${url.pathname} returned ${response.status}`);
    if (status === 404) return { status };
    const chunks = [];
    let count = 0;
    for await (const chunk of response.body) {
      count += chunk.length;
      assert.ok(count <= bytes, `${url.pathname} exceeded its body limit`);
      chunks.push(chunk);
    }
    assert.ok(count > 0, `${url.pathname} returned an empty body`);
    return { body: Buffer.concat(chunks, count), headers: response.headers };
  } finally {
    if (response.body && !response.bodyUsed) await response.body.cancel();
  }
}

const json = async (origin, path) => JSON.parse((await read(origin, path)).body);

async function presentation(origin, manifest) {
  const master = (await read(origin, manifest)).body.toString();
  const { variants, audio } = parseHlsMaster(master, manifest);
  assert.equal(variants.length, 1, "Expected one encoded rendition");
  assert.ok([0, 720].includes(variants[0].height), "A declared rendition height must be 720p");
  assert.equal(audio.length, 0, "Audio must be muxed into the single rendition");
  const playlist = variants[0].path;
  const media = (await read(origin, playlist)).body.toString();
  assert.doesNotMatch(media, /#EXT-X-(?:ENDLIST|PART:|SKIP:|BYTERANGE:)/u);
  const { records } = parseHlsMedia(media, playlist, 0);
  assert.ok(records.length <= 24, "Publication exceeded the configured live window");
  const complete = records.filter(record => !record.path.endsWith("/gap.mp4"));
  assert.ok(complete.every(record => record.map?.path.endsWith(".mp4") && record.part === null && record.path.endsWith(".mp4")),
    "Expected complete fMP4 fragments with initialisation objects");
  return complete;
}

function packets(probe, file, input) {
  const data = JSON.parse(execFileSync(probe, ["-v", "error", "-show_streams", "-show_packets", "-show_data_hash", "sha256",
    "-show_entries", "stream=index,codec_type,codec_name,width,height,channels,sample_rate:packet=stream_index,flags,data_hash",
    "-of", "json", file], { input, encoding: "utf8", timeout: 8000, maxBuffer: 4 * 1024 * 1024 }));
  const video = data.streams.find(row => row.codec_type === "video");
  const audio = data.streams.find(row => row.codec_type === "audio");
  assert.deepEqual([data.streams.length, video?.codec_name, video?.width, video?.height, audio?.codec_name, audio?.channels, audio?.sample_rate],
    [2, "h264", 1280, 720, "aac", 2, "48000"]);
  const digest = packet => {
    const sha256 = /^SHA256:([a-f\d]{64})$/iu.exec(packet.data_hash)?.[1];
    assert.ok(sha256, "Missing compressed packet digest");
    return sha256.toLowerCase();
  };
  const videoPackets = data.packets.filter(row => row.stream_index === video.index);
  const audioPackets = data.packets.filter(row => row.stream_index === audio.index);
  assert.ok(videoPackets[0]?.flags.includes("K") && audioPackets.length > 0, "Expected keyed AVC and positive AAC packets");
  return { video: videoPackets.map(digest), audio: audioPackets.map(digest), keyPackets: videoPackets.filter(row => row.flags.includes("K")).map(digest) };
}

function contained(packets, source) {
  return source.some((value, index) => value === packets[0] && packets.every((packet, offset) => source[index + offset] === packet));
}

async function verifyObject(origin, session, record, probe, source) {
  const { path, level, sequence, discontinuity } = record;
  const { body, headers } = await read(origin, path, { bytes: maxAssetBytes });
  assert.match(headers.get("content-type") ?? "", /^video\/mp4(?:;|$)/u);
  assert.equal(Number(headers.get("content-length")), body.length);
  const init = await read(origin, record.map.path, { bytes: maxAssetBytes });
  assert.match(init.headers.get("content-type") ?? "", /^video\/mp4(?:;|$)/u);
  const partial = await read(origin, path, { bytes: 64, status: 206, range: "bytes=16-79" });
  assert.equal(partial.headers.get("content-range"), `bytes 16-79/${body.length}`);
  assert.deepEqual(partial.body, body.subarray(16, 80));
  const params = new URLSearchParams({ path, level, sequence, cc: discontinuity });
  const event = await json(origin, `/commitment?${params}`);
  const key = hash(`${session.swarmId}\n${path}`);
  const signed = verifySegmentCommitment(event, { streamEvent: session.streamEvent, swarmId: session.swarmId, key,
    context: { frag: { level, sn: sequence, cc: discontinuity } }, maxSegmentBytes: maxAssetBytes });
  assert.equal(signed?.sha256, hash(body), "Commitment must authenticate the served body and exact context");
  assert.equal(signed.size, body.length);
  params.set("cc", discontinuity + 2048);
  await read(origin, `/commitment?${params}`, { status: 404 });
  const compressed = packets(probe, "pipe:0", Buffer.concat([init.body, body]));
  assert.ok(contained(compressed.video, source.video) && contained(compressed.audio, source.audio),
    "Packaged AVC/AAC payloads must be contiguous subsequences of the shared input");
  return { path, sequence, discontinuity, bytes: body.length, sha256: signed.sha256, commitmentId: event.id,
    initSha256: hash(init.body), rangeBytes: partial.body.length, wrongDiscontinuityStatus: 404,
    videoPackets: compressed.video.length, videoPacketSequenceSha256: hash(compressed.video.join("\n")),
    firstVideoKeyPacketSha256: compressed.keyPackets[0], audioPackets: compressed.audio.length };
}

function readPlayer() {
  const { player, totals, network } = window.relaySwarmDemo.report();
  const video = document.querySelector("video");
  const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality();
  const observation = window.broadcastQualification;
  return { first: observation.first, last: observation.last, totalVideoFrames, droppedVideoFrames,
    decodedAudioBytes: video.webkitAudioDecodedByteCount, nativeError: video.error?.code ?? null,
    stalls: player.stalls, stalledMs: player.stallMs + player.activeStallMs, fatalErrors: player.fatalErrors,
    targetSeconds: player.targetLatencySeconds, liveLagSeconds: player.liveLatencySeconds, bufferAheadSeconds: player.bufferedSeconds,
    originMediaRequests: network.originMediaRequests, originMediaBytes: network.encodedOriginMediaBytes,
    live: player.isLive, paused: player.paused, peerBytes: totals.peerFirstBytes,
    fragments: player.fragments.filter(fragment => fragment.part === null).map(fragment => ({ sequence: fragment.sequence,
      discontinuity: fragment.discontinuity, source: fragment.source, playlist: fragment.playlist })) };
}

function assertPlayback(result) {
  assert.ok(result.first?.atMs >= 0 && result.last?.mediaTime >= result.first.mediaTime + 2, "No advancing visible video frames");
  assert.deepEqual([result.first.width, result.first.height, result.last.width, result.last.height], [1280, 720, 1280, 720]);
  assert.ok(result.totalVideoFrames > 0 && result.decodedAudioBytes > 0, "Chrome did not decode both tracks");
  assert.ok(result.live && !result.paused && result.fragments.some(fragment => fragment.source === "origin"));
  assert.deepEqual([result.nativeError, result.fatalErrors, result.peerBytes, result.droppedVideoFrames], [null, 0, 0, 0]);
}

async function play(context, origin, arm) {
  const page = await context.newPage();
  await page.addInitScript(installBroadcastRecoveryFrameProbe);
  if (arm.targetSeconds) {
    const url = new URL("/client.js", origin).href;
    await page.route(url, async route => {
      try {
        assert.equal(arm.clientBundle, undefined, "The browser must load exactly one player bundle");
        const response = await route.fetch({ maxRedirects: 0, timeout: 5000 });
        const source = await response.text();
        const config = "liveSyncDurationCount:4";
        assert.equal(response.status(), 200);
        assert.equal(source.split(config).length, 2, "Expected exactly one player live target in the served bundle");
        const trial = source.replace(config, `liveSyncDuration:${arm.targetSeconds}`);
        arm.clientBundle = { originalSha256: hash(source), trialSha256: hash(trial) };
        await route.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: trial });
      } catch (error) {
        arm.failures.push(error.message);
        await route.abort();
      }
    });
  }
  await page.goto(origin, { timeout: 10_000 });
  await page.waitForFunction(() => window.relaySwarmDemo?.ready() && !document.getElementById("start").disabled, null, { timeout: 10_000 });
  assert.equal(await page.locator("#upload").isChecked(), false);
  await page.locator("#mode").selectOption("off");
  await page.locator("#start").click({ timeout: 5000 });
  try {
    await page.waitForFunction(() => {
      const { first, last } = window.broadcastQualification;
      return first && last?.mediaTime - first.mediaTime >= 2 && document.querySelector("video").webkitAudioDecodedByteCount > 0;
    }, null, { timeout: 12_000 });
  } catch (error) {
    const details = await page.evaluate(() => {
      const video = document.querySelector("video"), { top, bottom } = video.getBoundingClientRect();
      const { player } = window.relaySwarmDemo.report();
      return { clicked: window.broadcastQualification.start !== null, visibility: document.visibilityState, top, bottom,
        viewportHeight: innerHeight, currentTime: video.currentTime, decodedAudioBytes: video.webkitAudioDecodedByteCount,
        videoFrames: video.getVideoPlaybackQuality().totalVideoFrames, fragments: player.fragmentsLoaded, errors: player.errorRecords };
    });
    throw new Error(`Chrome did not advance visible audio and video ${JSON.stringify(details)}`, { cause: error });
  }
  return page;
}

async function suspendRtmp(relay, page, published, arm) {
  const currentPublication = async () => {
    const latest = (await published()).at(-1);
    assert.ok(latest, "The live playlist must retain a complete segment");
    return { observedEpochMs: epoch(), sequence: latest.sequence, discontinuity: latest.discontinuity };
  };
  const initial = await currentPublication();
  const advances = [initial];
  const timing = arm.suspension = { plannedPauseMs: senderOutageMs, advances, transport: "loopback-sender-to-receiver-rtmp" };
  timing.before = await page.evaluate(readPlayer);
  assert.equal(timing.before.targetSeconds, arm.targetSeconds, "Chrome did not use the assigned live target");
  const suspend = (async () => {
    timing.held = relay.hold();
    timing.pauseEpochMs = timing.held.heldAtEpochMs;
    try { await sleep(senderOutageMs, undefined, { signal: interruption.signal }); }
    finally {
      timing.resumed = relay.resume();
      timing.resumeEpochMs = timing.resumed.resumedAtEpochMs;
    }
  })();
  suspend.catch(() => {});
  try {
    timing.firstPostResume = await waitFor(async () => {
      const latest = await currentPublication();
      const previous = advances.at(-1);
      assert.equal(latest.discontinuity, initial.discontinuity, "Suspending the live producer must preserve the continuity");
      if (latest.sequence === previous.sequence) return false;
      assert.ok(latest.sequence > previous.sequence, "The publication sequence regressed");
      advances.push(latest);
      return timing.resumeEpochMs && latest.observedEpochMs > timing.resumeEpochMs && latest;
    }, "No advancing public playlist after producer resume");
  } finally { await suspend; }
  timing.pauseMs = timing.resumeEpochMs - timing.pauseEpochMs;
  assert.equal(timing.held.forwardedUpstreamBytes, timing.resumed.forwardedUpstreamBytes, "Upstream bytes crossed the active RTMP hold");
  timing.quietPublicationMs = timing.firstPostResume.observedEpochMs - advances.at(-2).observedEpochMs;
  assert.ok(timing.quietPublicationMs >= 3000, "The RTMP hold did not yield a comparable publication gap");
  try {
    await page.waitForFunction(({ sequence, discontinuity }) => window.relaySwarmDemo.report().player.fragments.some(fragment =>
      fragment.sequence >= sequence && fragment.discontinuity === discontinuity && fragment.source === "origin"), timing.firstPostResume, { timeout: 12_000 });
    timing.accepted = await page.evaluate(readPlayer);
    await page.waitForFunction(({ mediaTime, decodedAudioBytes }) => window.broadcastQualification.last?.mediaTime >= mediaTime + 2 &&
      document.querySelector("video").webkitAudioDecodedByteCount > decodedAudioBytes,
    { mediaTime: timing.accepted.last.mediaTime, decodedAudioBytes: timing.accepted.decodedAudioBytes }, { timeout: 10_000 });
  } finally {
    timing.after = await page.evaluate(readPlayer);
    timing.frames = await page.evaluate(bounds => window.broadcastQualification.snapshotRecovery(bounds),
      { pauseEpochMs: timing.pauseEpochMs, resumeEpochMs: timing.resumeEpochMs });
    timing.transportAfter = relay.snapshot();
  }
  assert.ok(timing.transportAfter.senderConnected && timing.transportAfter.receiverConnected &&
    timing.transportAfter.forwardedUpstreamBytes > timing.resumed.forwardedUpstreamBytes, "The held RTMP connection did not resume delivery");
  assertPlayback(timing.after);
  const { coverage } = timing.frames;
  assert.ok(timing.frames.continuouslyVisible && coverage.beforePause && coverage.afterResume && coverage.observedThroughCutoff &&
    !coverage.frameOverflow && !coverage.eventOverflow, "The visible frame record must cover the whole interruption and recovery");
}

const destination = resolve(values.receipt);
await mkdir(dirname(destination), { recursive: true });
const receiptFile = await open(destination, "wx", 0o600);
const receipt = { v: 1, kind: bufferTrial ? "relayswarm-broadcast-buffer-trial" : "relayswarm-paired-sapflow-broadcast", ok: false,
  scope: bufferTrial
    ? "loopback, fixed 720p pre-encoded AVC/AAC, same native RTMP sender and transport hold to each packager, fMP4 stream copy, same signed publisher and Chrome"
    : "loopback, fixed 720p pre-encoded AVC/AAC, native RTMP to Sapflow or paced file to stock FFmpeg, fMP4 stream copy, same signed publisher and Chrome",
  failures: [], arms: [] };
const cleanup = [];
const git = (...args) => execFileSync("git", args, { cwd: project, encoding: "utf8", timeout: 5000 }).trim();

try {
  receipt.source = { commit: git("rev-parse", "HEAD"), dirty: Boolean(git("status", "--porcelain")) };
  const input = await realpath(values.input);
  const inputStat = await stat(input);
  assert.ok(inputStat.isFile() && inputStat.size === fixtureBytes, "Expected the fixed-size reconstructed broadcast FLV");
  receipt.input = { bytes: inputStat.size, sha256: await digestFile(input) };
  assert.equal(receipt.input.sha256, fixtureSha256, "Expected the exact pinned pre-encoded FLV");
  const label = names.slice(0, 4).concat("chrome");
  const binary = Object.fromEntries(await Promise.all(label.map(async key => [key, await executable(values[key])])));
  receipt.binaries = Object.fromEntries(await Promise.all(label.map(async key => [key, { sha256: await digestFile(binary[key]) }])));
  for (const name of ["ffmpeg", "ffprobe"]) receipt.binaries[name].version = execFileSync(binary[name], ["-version"],
    { encoding: "utf8", timeout: 5000 }).split("\n", 1)[0];
  const source = packets(binary.ffprobe, input);
  receipt.input.videoPackets = source.video.length;
  receipt.input.audioPackets = source.audio.length;
  const directory = await realpath(await mkdtemp(join(tmpdir(), "relayswarm-sapflow-broadcast-")));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const { chromium } = await import("playwright-core");
  const { startDemoServer } = await import("../demo/server.mjs");
  const browser = await chromium.launch({ executablePath: binary.chrome, headless: true, timeout: 15_000 });
  cleanup.push(() => browser.close());
  receipt.binaries.chrome.version = browser.version();

  const cases = bufferTrial ? [["sapflow", 4], ["ffmpeg", 7], ["ffmpeg", 4], ["sapflow", 7]] : [["sapflow"], ["ffmpeg"]];
  for (const [engine, targetSeconds] of cases) {
    const arm = { engine, targetSeconds, ok: false, objects: [], failures: [] }, owned = [];
    receipt.arms.push(arm);
    try {
      interruption.signal.throwIfAborted();
      const cwd = join(directory, targetSeconds ? `${engine}-${targetSeconds}` : engine);
      await mkdir(cwd);
      const env = { PATH: process.env.PATH, TMPDIR: cwd };
      const launch = (...args) => {
        const process = child(...args);
        owned.push(() => process.close());
        return process;
      };
      const stream = "event-relayswarm-test";
      const launchRtmp = port => launch("RTMP sender", binary["rtmp-publish"], [`127.0.0.1:${port}`, "live", stream, input], cwd, env);
      let origin, sender, startSender, receiver, broadcast, relay;
      const relaySender = async receiverPort => {
        relay = await startBroadcastRtmpSuspension({ receiverPort });
        owned.push(() => relay.close());
        const source = launchRtmp(relay.port);
        await waitFor(() => {
          source.check();
          const status = relay.snapshot();
          if (status.failure) throw new Error(status.failure);
          return status.senderConnected && status.receiverConnected;
        }, "The RTMP relay did not connect the sender and receiver", 3500);
        return source;
      };
      if (engine === "sapflow") {
        const [httpPort, rtmpPort] = await localPorts();
        const upstream = `http://127.0.0.1:${httpPort}/live/${stream}/`;
        receiver = launch("Sapflow", binary.sapflow, [], cwd, { ...env,
          SAPFLOW_HTTP_ADDR: `127.0.0.1:${httpPort}`, SAPFLOW_RTMP_ADDR: `127.0.0.1:${rtmpPort}`, SAPFLOW_SRT_ADDR: "127.0.0.1:0",
          SAPFLOW_OPEN_PUBLISH: "1", SAPFLOW_HTTP_THREADS: "1", SAPFLOW_HLS_MODE: "whole", SAPFLOW_SEGMENT_COUNT: "24" });
        await waitFor(async () => {
          receiver.check();
          try {
            const response = await fetch(new URL("index.m3u8", upstream), { redirect: "error", signal: AbortSignal.timeout(300) });
            await response.body?.cancel();
            return [200, 404].includes(response.status);
          } catch (error) { if (!(error instanceof TypeError) && error.name !== "TimeoutError") throw error; }
        }, "Sapflow did not open its loopback HTTP listener", 5000);
        broadcast = child("RelaySwarm broadcaster", process.execPath, [join(project, "scripts/broadcast.mjs"), "--sapflow-origin", upstream,
          "--state-dir", join(cwd, "state"), "--port", "0"], cwd, env);
        owned.push(async () => assert.deepEqual(await broadcast.close(), { code: 0, signal: null }, "Broadcaster did not shut down cleanly"));
        const waiting = await waitFor(() => {
          broadcast.check();
          return /Broadcaster waiting page: (http:\/\/(?:localhost|127\.0\.0\.1):\d+\/?)\s/u.exec(broadcast.output())?.[1];
        }, "No broadcaster waiting-page listener");
        const waitingPage = await read(waiting, "/");
        assert.match(waitingPage.headers.get("content-type") ?? "", /^text\/html/u);
        assert.match(waitingPage.body.toString(), /Waiting for the broadcast/u);
        startSender = () => launchRtmp(rtmpPort);
        sender = bufferTrial ? await relaySender(rtmpPort) : startSender();
        origin = await waitFor(() => {
          receiver.check(); sender.check(); broadcast.check();
          return /RelaySwarm broadcaster player: (http:\/\/(?:localhost|127\.0\.0\.1):\d+\/?)\s/u.exec(broadcast.output())?.[1];
        }, "Broadcaster did not hand the listener to the publisher");
        assert.equal(new URL(origin).origin, new URL(waiting).origin, "The broadcaster moved to a different listener");
        arm.verifiedWaitingHandoff = true;
      } else {
        const [rtmpPort] = bufferTrial ? await localPorts() : [];
        const source = bufferTrial
          ? ["-rtmp_listen", "1", "-timeout", "12", "-rw_timeout", "12000000", "-copyts", "-i", `rtmp://127.0.0.1:${rtmpPort}/live/${stream}`]
          : ["-readrate", "1", "-copyts", "-i", input];
        const packager = launch("stock FFmpeg", binary.ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", ...source,
          "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "hls", "-hls_time", "1", "-hls_segment_type", "fmp4",
          "-hls_list_size", "24", "-start_number", "7", "-hls_fmp4_init_filename", "000000000000_init.mp4",
          "-hls_flags", "independent_segments+temp_file+omit_endlist", "-hls_segment_filename", join(cwd, "000000000000_seg%d.mp4"),
          join(cwd, "stream.m3u8")], cwd, env);
        if (bufferTrial) receiver = packager;
        sender = bufferTrial ? await relaySender(rtmpPort) : packager;
        await writeFile(join(cwd, "master.m3u8"), "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nstream.m3u8\n");
        await waitFor(async () => {
          receiver?.check(); sender.check();
          return Boolean(await stat(join(cwd, "stream.m3u8")).catch(error => { if (error.code !== "ENOENT") throw error; }));
        }, "FFmpeg did not publish a live playlist");
        const demo = await startDemoServer({ mediaDir: cwd, manifest: "master.m3u8", publisherState: join(cwd, "publisher.json"), iceServers: [] });
        owned.push(() => demo.close());
        origin = demo.base;
      }
      const session = await json(origin, "/session.json");
      assert.ok(session.manifest?.startsWith("/media/") && session.swarmId && session.streamEvent?.pubkey);
      arm.publisher = { eventId: session.streamEvent.id, author: session.streamEvent.pubkey };
      const published = () => presentation(origin, session.manifest);
      const early = await waitFor(async () => {
        receiver?.check(); sender.check(); broadcast?.check();
        const fragments = await published();
        return fragments.length >= 2 && fragments;
      }, "No complete priming fragments");
      await read(origin, "/media/absent-not-in-playlist.mp4", { status: 404 });
      for (const record of early.slice(0, 2)) arm.objects.push(await verifyObject(origin, session, record, binary.ffprobe, source));
      const context = await browser.newContext({ viewport: { width: 1280, height: 1440 }, serviceWorkers: "block" });
      owned.push(() => context.close());
      if (bufferTrial) await waitFor(async () => (await published()).length >= 14, "The live window did not reach the buffer trial's preroll", 16_000);
      const page = await play(context, origin, arm);
      arm.playback = await page.evaluate(readPlayer);
      assertPlayback(arm.playback);
      assert.equal(arm.playback.stalls, 0, "Unexpected stall during healthy playback");

      if (bufferTrial) await suspendRtmp(relay, page, published, arm);
      else if (startSender) {
        assert.equal((await sender.close("SIGKILL")).signal, "SIGKILL", "The owned RTMP sender must be interrupted");
        const stoppedAt = epoch();
        const before = (await published()).at(-1);
        await sleep(senderOutageMs, undefined, { signal: interruption.signal });
        const offline = await published();
        const old = offline.at(-1);
        assert.equal(old.discontinuity, before.discontinuity, "Playlist signalled a restart without a new sender");
        const retained = await verifyObject(origin, session, old, binary.ffprobe, source);
        const restartAt = epoch();
        sender = startSender();
        const post = await waitFor(async () => {
          receiver.check(); sender.check(); broadcast.check();
          return (await published()).find(record => record.discontinuity > old.discontinuity);
        }, "No new discontinuity after restarting the sender");
        assert.equal(post.discontinuity, old.discontinuity + 1);
        assert.equal(post.sequence, old.sequence + 1);
        assert.notEqual(post.path, old.path);
        const currentSession = await json(origin, "/session.json");
        assert.equal(currentSession.streamEvent.id, session.streamEvent.id, "Broadcaster changed publisher identity during sender reconnect");
        const restored = await verifyObject(origin, session, post, binary.ffprobe, source);
        assert.equal(restored.initSha256, retained.initSha256, "Codec initialisation changed for the same sender input");
        arm.reconnect = { outageMsBeforeSenderRestart: restartAt - stoppedAt, retained, restored, acceptedNewContext: false };
        await page.waitForFunction(({ sequence, discontinuity }) => window.relaySwarmDemo.report().player.fragments.some(fragment =>
          fragment.sequence === sequence && fragment.discontinuity === discontinuity && fragment.source === "origin"), post, { timeout: 12_000 });
        const accepted = await page.evaluate(readPlayer);
        arm.reconnect.acceptedNewContext = true;
        await page.waitForFunction(({ mediaTime, decodedAudioBytes }) => window.broadcastQualification.last?.mediaTime > mediaTime + 0.5 &&
          document.querySelector("video").webkitAudioDecodedByteCount > decodedAudioBytes,
        { mediaTime: accepted.last.mediaTime, decodedAudioBytes: accepted.decodedAudioBytes }, { timeout: 10_000 });
        arm.reconnect.playbackAfterAcceptance = await page.evaluate(readPlayer);
        arm.reconnect.frames = await page.evaluate(bounds => window.broadcastQualification.snapshotRecovery(bounds),
          { pauseEpochMs: stoppedAt, resumeEpochMs: restartAt });
        assertPlayback(arm.reconnect.playbackAfterAcceptance);
      }
      receiver?.check(); sender.check(); broadcast?.check();
    } catch (error) {
      arm.failures.push(error.message);
    } finally {
      for (const release of owned.reverse()) {
        try { await release(); } catch (error) { arm.failures.push(`Cleanup: ${error.message}`); }
      }
    }
    arm.ok = arm.failures.length === 0;
  }
  const fingerprints = arm => arm.objects.map(object => [object.firstVideoKeyPacketSha256, object.videoPacketSequenceSha256]);
  const [native] = receipt.arms;
  receipt.sharedOpeningVideoPackets = receipt.arms.every(arm => arm.objects.length === 2 &&
    JSON.stringify(fingerprints(arm)) === JSON.stringify(fingerprints(native)));
  assert.ok(receipt.sharedOpeningVideoPackets, "Both publisher paths must expose the same two opening AVC packet sequences");
  if (bufferTrial) {
    const expected = receipt.arms[0].clientBundle?.originalSha256;
    assert.ok(expected && receipt.arms.every(arm => arm.clientBundle?.originalSha256 === expected), "Use one shared base client bundle");
  }
  assert.equal(await digestFile(input), fixtureSha256, "Input changed during qualification");
} catch (error) {
  receipt.failures.push(error.message);
} finally {
  for (const release of cleanup.reverse()) {
    try { await release(); } catch (error) { receipt.failures.push(`Cleanup: ${error.message}`); }
  }
  receipt.ok = !interruption.signal.aborted && receipt.failures.length === 0 &&
    receipt.arms.length === (bufferTrial ? 4 : 2) && receipt.arms.every(arm => arm.ok);
  try { await receiptFile.writeFile(`${JSON.stringify(receipt, null, 2)}\n`); } finally { await receiptFile.close(); }
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
console.log(JSON.stringify({ ok: receipt.ok, receipt: destination, failures: receipt.failures,
  arms: receipt.arms.map(({ engine, targetSeconds, ok, failures }) => ({ engine, targetSeconds, ok, failures })) }));
if (!receipt.ok) process.exitCode = 1;
