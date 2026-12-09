#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { startDemoServer } from "../demo/server.mjs";
import { parseHlsMaster, parseHlsMedia } from "../src/hls-media-catalogue.mjs";
import { compareMatchedMedia, projectAcceptedMedia } from "./playback-qualification-media.mjs";
import { installPlaybackFrameDrops } from "./support/playback-frame-drops.mjs";
import { measureHttp } from "./support/playback-http-body.mjs";
import { playbackNativeTraceMarker, startPlaybackNativeMediaTrace } from "./support/playback-native-media-trace.mjs";

const senderOutageMs = 3900;
const donorUploadLimit = 1_250_000;
const MiB = 1024 * 1024;
const maxSegmentBytes = 8 * MiB;
const hash = value => createHash("sha256").update(value).digest("hex");
const epoch = () => performance.timeOrigin + performance.now();
const { values } = parseArgs({ options: {
  sapflow: { type: "string" }, "rtmp-publish": { type: "string" }, input: { type: "string" },
  "reference-ffmpeg": { type: "string" }, "packet-probe": { type: "string" },
  chrome: { type: "string", default: process.env.CHROME_PATH },
  receipt: { type: "string", default: `artifacts/sapflow-playback/${Date.now()}-${process.pid}.json` },
  "restart-sender": { type: "boolean" }, "receiver-live-sync": { type: "string" }, "origin-startup-pages": { type: "string" },
  sustained: { type: "boolean" }, "transmux-worker": { type: "string" },
  "browser-processes": { type: "string" }, "uhd-measured-probe": { type: "string" }, "input-sha256": { type: "string" },
  "uhd-start-boundary": { type: "string" }, "uhd-native-trace": { type: "boolean" },
  "uhd-audience-standby": { type: "string" },
} });
const startBoundary = values["uhd-start-boundary"];
const nativeTrace = values["uhd-native-trace"];
const browserProcesses = values["browser-processes"];
const uhdProcessComparison = startBoundary === "on" && nativeTrace && browserProcesses !== undefined;
const audienceStandby = values["uhd-audience-standby"];
assert.ok(audienceStandby === undefined || (uhdProcessComparison && browserProcesses === "shared" &&
  ["idle", "fetch"].includes(audienceStandby)), "Use --uhd-audience-standby idle or fetch with shared, traced boundary-on playback");
assert.ok(!nativeTrace || startBoundary !== undefined, "--uhd-native-trace requires --uhd-start-boundary");
assert.ok(startBoundary === undefined || values["uhd-measured-probe"] === undefined,
  "Compare the UHD start boundary and the measured probe in separate trials");
assert.ok(startBoundary === undefined || ["off", "on"].includes(startBoundary), "--uhd-start-boundary must be off or on");
const measuredProbe = startBoundary === undefined ? values["uhd-measured-probe"] : "off";
const uhd = measuredProbe === undefined ? null : {
  setting: measuredProbe, resolution: "3840x2160", segmentSeconds: 2, inputSeconds: 64, prerollSegments: 8,
  ...(startBoundary !== undefined && { startBoundary }),
  ...(uhdProcessComparison && { browserProcesses }),
  ...(audienceStandby && { audienceStandby }),
  targetSeconds: { donor: 8, audience: 11 }, forwardBufferSeconds: { donor: [20, 30], audience: [6, 6] },
  audienceOriginPacing: { path: "/media/*.mp4", latencyMs: 10, downloadBytesPerSecond: 3_700_000 },
  minSegmentBytes: 1.5 * MiB, maxSegmentBytes, traceCapacity: 32768, donorUploadLimit,
};
const sustained = values.sustained === true;
const observationMs = sustained ? 300_000 : 30_000;
const fixtureSha = uhd ? values["input-sha256"] : sustained ? "fb1a427a95400ddb0ec0efa0d68de0325c4cec253fdcc368c72388da2f650842" :
  "016bc4e0e819cdb94a032f12c45485f56524189ffdd5855280fc4e5f34549a6b";
const segmentSeconds = uhd?.segmentSeconds ?? 1;
const referenceFfmpeg = values["reference-ffmpeg"];
const required = referenceFfmpeg === undefined ? ["sapflow", "rtmp-publish", "input", "chrome"] : ["reference-ffmpeg", "input", "chrome"];
for (const flag of required) assert.ok(values[flag], `--${flag} is required`);
const receiverLiveSync = values["receiver-live-sync"];
const startupPages = values["origin-startup-pages"];
const packetProbe = values["packet-probe"];
const transmuxWorker = values["transmux-worker"];
const measureStartup = startupPages !== undefined || sustained || Boolean(uhd);
assert.ok(!uhd || ["off", "on"].includes(measuredProbe), "--uhd-measured-probe must be off or on");
assert.ok(uhd ? /^[a-f0-9]{64}$/u.test(fixtureSha) && packetProbe : values["input-sha256"] === undefined,
  "The measured UHD profile requires --input-sha256 and --packet-probe");
assert.ok(!uhd || (!sustained && startupPages === undefined && receiverLiveSync === undefined && !values["restart-sender"]),
  "The measured UHD profile fixes the steady-playback window and viewer targets");
assert.ok(receiverLiveSync === undefined || ["8", "11"].includes(receiverLiveSync), "--receiver-live-sync must be 8 or 11");
assert.ok(receiverLiveSync === undefined || !values["restart-sender"], "Compare audience lag in steady playback");
assert.ok(startupPages === undefined || ["1", "4"].includes(startupPages), "--origin-startup-pages must be 1 or 4");
assert.ok(startupPages === undefined || (receiverLiveSync === undefined && !values["restart-sender"]),
  "Compare origin-only startup separately from receiver lag and sender restart");
assert.ok(transmuxWorker === undefined || (startupPages === "4" && ["on", "off"].includes(transmuxWorker)),
  "Use --transmux-worker on or off with four origin-only viewers");
assert.ok(browserProcesses === undefined || (["shared", "separate"].includes(browserProcesses) &&
  (uhdProcessComparison || (startupPages === "4" && transmuxWorker === "on" && packetProbe))),
  "Use --browser-processes shared or separate with traced UHD boundary-on playback or four origin-only viewers with worker and packet probing");
assert.ok(!sustained || (startupPages === undefined && receiverLiveSync === undefined && !values["restart-sender"]),
  "The sustained test compares steady peer-first and origin-only playback at the same receiver target");
assert.ok(referenceFfmpeg === undefined || ((startupPages !== undefined || sustained || uhd) && !values.sapflow && !values["rtmp-publish"]),
  "Use --reference-ffmpeg for origin-only startup, sustained playback, or measured UHD with a single packager");
assert.ok(packetProbe === undefined || (packetProbe && measureStartup),
  "Packet probing requires --origin-startup-pages, --sustained, or --uhd-measured-probe");
await mkdir(dirname(values.receipt), { recursive: true });
const receiptFile = await open(values.receipt, "wx", 0o600);
const interruption = new AbortController();
const interrupt = () => interruption.abort(new Error("Sapflow playback interrupted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
const pause = ms => sleep(ms, undefined, { signal: interruption.signal });

async function inspectUhdInput(input, probe, profile, evidence) {
  const limit = profile.inputSeconds / profile.segmentSeconds * profile.maxSegmentBytes;
  const digest = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(input, { signal: interruption.signal })) {
    bytes += chunk.length;
    assert.ok(bytes <= limit, "The shared UHD FLV exceeded its input bound");
    digest.update(chunk);
  }
  evidence.fixtureSha256 = digest.digest("hex");
  assert.equal(evidence.fixtureSha256, fixtureSha, "The shared UHD FLV did not match --input-sha256");
  const output = execFileSync(resolve(probe), ["-v", "error", "-show_packets", "-show_data_hash", "sha256", "-show_streams", "-show_format",
    "-show_entries", "format=format_name,duration:stream=index,codec_type,codec_name,width,height:packet=stream_index,dts_time,flags,data_hash,size",
    "-of", "json", resolve(input)], { encoding: "utf8", timeout: 20_000, maxBuffer: 4 * MiB });
  const { format, streams, packets } = JSON.parse(output);
  const durationSeconds = Number(format?.duration);
  const video = streams.find(stream => stream.codec_type === "video"), audio = streams.find(stream => stream.codec_type === "audio");
  assert.ok(format?.format_name === "flv" && Math.abs(durationSeconds - profile.inputSeconds) <= 0.25 &&
    streams.length === 2 && video?.codec_name === "h264" && `${video.width}x${video.height}` === profile.resolution && audio?.codec_name === "aac",
  "Expected the fixed-duration UHD H.264/AAC FLV");
  const keyframes = new Map(), lastDts = new Map();
  let videoPackets = 0, audioPackets = 0, previousKeyframe, peakMediaTagBytes = 0;
  for (const packet of packets) {
    const isVideo = packet.stream_index === video.index, dtsSeconds = Number(packet.dts_time);
    const tagBytes = Number(packet.size) + (isVideo ? 5 : 2);
    assert.ok(Number.isFinite(dtsSeconds) && dtsSeconds >= (lastDts.get(packet.stream_index) ?? 0) &&
      Number.isSafeInteger(tagBytes) && tagBytes > (isVideo ? 5 : 2) && tagBytes <= 4 * MiB,
    "UHD input has invalid DTS or an oversized RTMP media tag");
    lastDts.set(packet.stream_index, dtsSeconds);
    peakMediaTagBytes = Math.max(peakMediaTagBytes, tagBytes);
    if (!isVideo) { audioPackets++; continue; }
    const index = videoPackets++;
    if (!packet.flags?.includes("K")) continue;
    const sha256 = /^SHA256:([a-f0-9]{64})$/iu.exec(packet.data_hash)?.[1].toLowerCase();
    assert.ok(sha256 && !keyframes.has(sha256) && (previousKeyframe === undefined ? index === 0 && dtsSeconds <= 0.25 :
      Math.abs(dtsSeconds - previousKeyframe - profile.segmentSeconds) <= 0.01), "UHD input needs distinct key packets on the two-second cadence");
    keyframes.set(sha256, { index, dtsSeconds, sha256 });
    previousKeyframe = dtsSeconds;
  }
  assert.ok(audioPackets > 0 && keyframes.size === profile.inputSeconds / profile.segmentSeconds, "Unexpected UHD source packet inventory");
  evidence.uhdMeasuredProbe.source = { bytes, durationSeconds, videoPackets, audioPackets, keyframes: keyframes.size, peakMediaTagBytes };
  return keyframes;
}

async function loopbackPorts() {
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

function child(file, args, env, cwd) {
  const subprocess = spawn(resolve(file), args, { env, cwd, stdio: ["ignore", "ignore", "pipe"] });
  let exit, errors = "";
  subprocess.stderr.setEncoding("utf8").on("data", chunk => { errors = (errors + chunk).slice(-4000); });
  const closed = new Promise(done => {
    subprocess.once("error", error => { exit = error.message; });
    subprocess.once("close", (code, signal) => { exit ??= `${code ?? signal}`; done(); });
  });
  return {
    check() { assert.equal(exit, undefined, `${file} exited (${exit}): ${errors}`); },
    async close(signal = "SIGTERM") {
      if (subprocess.exitCode === null && subprocess.signalCode === null) {
        subprocess.kill(signal);
        const kill = setTimeout(() => subprocess.kill("SIGKILL"), 2000);
        try { await closed; } finally { clearTimeout(kill); }
      } else await closed;
      return subprocess.signalCode;
    },
  };
}

async function readOrigin(origin, name, maxBytes, { optional = false } = {}) {
  const signal = AbortSignal.any([interruption.signal, AbortSignal.timeout(1800)]);
  const response = await fetch(new URL(name, origin), { redirect: "error", signal });
  if (optional && response.status === 404) { await response.body.cancel(); return null; }
  assert.equal(response.status, 200, name);
  const chunks = [];
  let length = 0;
  for await (const bytes of response.body) {
    length += bytes.length;
    assert.ok(length <= maxBytes, `Oversized Sapflow object ${name}`);
    chunks.push(bytes);
  }
  assert.ok(length, `Empty Sapflow object ${name}`);
  return Buffer.concat(chunks, length);
}

function referenceReader(directory) {
  const bandwidth = uhd ? Math.ceil(uhd.maxSegmentBytes * 8 / uhd.segmentSeconds) : 2_500_000;
  const master = Buffer.from(`#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${uhd?.resolution ?? "1280x720"}\nstream.m3u8\n`);
  return async (name, maxBytes, { optional = false } = {}) => {
    const bytes = await readFile(join(directory, name === "index.m3u8" ? "stream.m3u8" : name)).catch(error => {
      if (optional && error.code === "ENOENT") return null;
      throw error;
    });
    if (!bytes) return null;
    assert.ok(bytes.length && bytes.length <= maxBytes, `Unexpected reference publication size for ${name}`);
    if (name === "index.m3u8") return master;
    if (name !== "stream.m3u8") return bytes;
    const playlist = bytes.toString();
    const sequenceTag = /^#EXT-X-MEDIA-SEQUENCE:(\d+)$/mu;
    const sequence = Number(sequenceTag.exec(playlist)?.[1]);
    const count = [...playlist.matchAll(/^#EXTINF:/gmu)].length;
    assert.ok(Number.isSafeInteger(sequence) && sequence >= 7 && count > 0 && count <= 24, "Invalid reference playlist window");
    // Apply Sapflow's seven initial gaps until real segments fill its 24-entry window.
    const gaps = sequence === 7 ? Math.min(7, 24 - count) : 0;
    if (!gaps) return bytes;
    const mapTag = /^#EXT-X-MAP:[^\n]+\n/mu;
    assert.match(playlist, mapTag);
    return Buffer.from(playlist.replace(sequenceTag, `#EXT-X-MEDIA-SEQUENCE:${7 - gaps}`)
      .replace(mapTag, tag => tag + `#EXT-X-GAP\n#EXTINF:${segmentSeconds.toFixed(6)},\ngap.mp4\n`.repeat(gaps)));
  };
}

async function bindFirstVideoPackets(receipt, directory, probe, sourceKeyframes) {
  const initialisations = receipt.media.objects.filter(object => object[1] === null);
  assert.equal(initialisations.length, 1, "The startup media must have one initialisation");
  const init = await readFile(join(directory, initialisations[0][4].slice(7)));
  receipt.packetProbeSha256 = hash(await readFile(probe));
  const packets = new Map();
  const viewers = receipt.rooms.flatMap(room => room.viewers);
  const fragments = viewers.flatMap(viewer => sourceKeyframes ? [viewer.firstAcceptedFragment, viewer.firstRenderedFragment] : [viewer.firstRenderedFragment]);
  for (const fragment of fragments) {
    if (!fragment?.sha256) continue;
    if (!packets.has(fragment.path)) {
      const media = await readFile(join(directory, fragment.path.slice(7)));
      assert.equal(hash(media), fragment.sha256, "Rendered startup media changed before packet probing");
      const output = execFileSync(resolve(probe), ["-v", "error", "-select_streams", "v:0", "-show_packets", "-show_data_hash", "sha256",
        "-show_entries", "packet=flags,data_hash", "-of", "json", "pipe:0"], { input: Buffer.concat([init, media]), encoding: "utf8", timeout: 5000 });
      const first = JSON.parse(output).packets?.[0];
      assert.ok(first?.flags?.includes("K") && /^SHA256:[0-9a-f]{64}$/iu.test(first.data_hash), "Expected a keyed first video packet");
      packets.set(fragment.path, first.data_hash.slice(7).toLowerCase());
    }
    fragment.firstVideoPacketSha256 = packets.get(fragment.path);
    if (sourceKeyframes) {
      fragment.sourcePacket = sourceKeyframes.get(fragment.firstVideoPacketSha256) ?? null;
    }
  }
}

function mirror(readPublication, directory, checkProcesses) {
  const init = /^[a-f0-9]{12}_init[0-9]*\.mp4$/u, segment = /^[a-f0-9]{12}_seg[0-9]+\.mp4$/u;
  const objectIdsByPath = new Map(), objectIdsByFragment = new Map(), media = { objects: [] };
  const publications = [];
  const maxObjects = uhd ? uhd.inputSeconds / uhd.segmentSeconds + 1 : sustained ? 360 : 100;
  const maxBytes = uhd ? (maxObjects - 1) * maxSegmentBytes + MiB : 64 * MiB;
  const digest = path => media.objects[objectIdsByPath.get(path)]?.[3] ?? null;
  let lastSequence = -1, discontinuity = 0, lastAsset, segments = 0, playlistPolls = 0, totalBytes = 0, masterBytes, failure, stopped = false;
  async function publish(name, bytes) {
    await writeFile(join(directory, `${name}.tmp`), bytes);
    await rename(join(directory, `${name}.tmp`), join(directory, name));
  }
  const settled = (async () => {
    while (!stopped) {
      checkProcesses();
      const master = await readPublication("index.m3u8", 65_536, { optional: !masterBytes });
      if (master) {
        const presentation = parseHlsMaster(master.toString(), "/media/index.m3u8");
        assert.deepEqual(presentation.variants.map(item => item.path), ["/media/stream.m3u8"]);
        assert.equal(presentation.audio.length, 0);
        const playlist = await readPublication("stream.m3u8", 65_536);
        const text = playlist.toString();
        assert.doesNotMatch(text, /#EXT-X-(?:ENDLIST|PART:|SKIP:)/u);
        const { records, assets } = parseHlsMedia(text, "/media/stream.m3u8", 0);
        const completed = records.filter(item => item.part === null && segment.test(item.path.slice(7)));
        const last = completed.at(-1), nextSequence = last?.sequence ?? -1;
        playlistPolls++;
        assert.ok(nextSequence >= lastSequence, "Live publication sequence regressed");
        if (nextSequence > lastSequence) {
          const recordsByPath = new Map(completed.map(record => [record.path, record]));
          const newPublications = [];
          const durations = uhd && [...text.matchAll(/^#EXTINF:(\d+(?:\.\d+)?),/gmu)].map(match => Number(match[1]));
          assert.ok(!uhd || durations.length === records.length, "UHD playlist durations lost their media identities");
          for (const path of assets) {
            const name = path.slice(7);
            if (name === "gap.mp4" || objectIdsByPath.has(path)) continue;
            assert.ok(init.test(name) || segment.test(name), `Unexpected live media object ${name}`);
            const record = recordsByPath.get(path);
            const bytes = await readPublication(name, uhd && !record ? MiB : maxSegmentBytes);
            totalBytes += bytes.length;
            assert.ok(media.objects.length < maxObjects && totalBytes <= maxBytes, "Live test media exceeded its bounds");
            await publish(name, bytes);
            const id = media.objects.length;
            media.objects.push([record?.level ?? null, record?.sequence ?? null, bytes.length, hash(bytes), path, record?.discontinuity ?? null]);
            objectIdsByPath.set(path, id);
            if (record) objectIdsByFragment.set(JSON.stringify([record.playlist, record.level, record.sequence, record.discontinuity]), id);
            if (uhd && record) {
              const durationSeconds = durations[records.indexOf(record)];
              assert.ok(record.rangeStart === null && record.rangeEnd === null && !record.encryption && record.map &&
                bytes.length >= uhd.minSegmentBytes && Math.abs(durationSeconds - uhd.segmentSeconds) <= 0.1,
              `Expected a whole two-second UHD fMP4 object at sequence ${record.sequence}`);
              newPublications.push({ id, sequence: record.sequence, durationSeconds });
            }
          }
          await publish("stream.m3u8", playlist);
          if (!masterBytes?.equals(master)) await publish("index.m3u8", master);
          const publishedEpochMs = epoch();
          for (const object of newPublications) publications.push({ ...object, publishedEpochMs });
          masterBytes = master;
          lastSequence = nextSequence;
          discontinuity = last.discontinuity;
          const initPath = last.map?.path ?? null;
          lastAsset = { path: last.path, sha256: digest(last.path), init: initPath, initSha256: initPath && digest(initPath) };
          segments = completed.length;
        }
      }
      await pause(130);
    }
  })().catch(error => { failure = error; });
  return {
    state() { assert.ifError(failure); return { lastSequence, discontinuity, lastAsset, segments, playlistPolls }; },
    digest, media, publications, objectIdsByPath, objectIdsByFragment,
    async close() { stopped = true; await settled; },
  };
}

function probeFrames({ measureLiveLag, measureStartup, transmuxWorker, forwardBuffer, observeStartBoundary, nativeTraceMarker, observeViewport }) {
  let activeFragment;
  const bufferedEnd = new Map();
  const bufferedVideo = new Map();
  const appendedVideo = new Map();
  const startBoundaryWitness = observeStartBoundary ? {
    urlOption: new URLSearchParams(location.search).get("segmentBoundaryStart"), firstLoading: null, firstBuffered: null,
  } : null;
  function boundaryFragment(hls, frag, part) {
    if (frag?.type !== "main" || frag.gap || part || !Number.isSafeInteger(frag.sn) || !Number.isSafeInteger(frag.cc) ||
      !Number.isSafeInteger(frag.level)) return null;
    return { atEpochMs: performance.timeOrigin + performance.now(), level: frag.level, sequence: frag.sn, cc: frag.cc,
      path: new URL(frag.url).pathname, active: hls.config.startOnSegmentBoundary };
  }
  if (startBoundaryWitness) {
    let insideStartSubmit = false;
    window.addEventListener("submit", event => {
      const probe = window.sapflowFrameProbe;
      if (!probe || probe.startSubmit || event.target.id !== "settings" || event.submitter?.id !== "start") return;
      probe.startSubmit = { trusted: event.isTrusted, atEpochMs: performance.timeOrigin + performance.now() };
      // Mark the app's submit listener. A microtask queued during capture can run between trusted event listeners.
      event.preventDefault = new Proxy(event.preventDefault, {
        apply(preventDefault, submit, args) {
          insideStartSubmit = true;
          queueMicrotask(() => { insideStartSubmit = false; });
          return Reflect.apply(preventDefault, submit, args);
        },
      });
    }, { capture: true });
    HTMLMediaElement.prototype.play = new Proxy(HTMLMediaElement.prototype.play, {
      apply(play, media, args) {
        const probe = window.sapflowFrameProbe;
        if (probe?.startSubmit && !probe.startPlay && media === document.querySelector("video")) {
          probe.startPlay = { insideStartSubmit, activated: navigator.userActivation?.isActive === true,
            atEpochMs: performance.timeOrigin + performance.now() };
        }
        return Reflect.apply(play, media, args);
      },
    });
  }
  function rememberStartupVideo(frag, part, target, witness, ranges) {
    if (frag.type !== "main" || frag.gap || part || !Number.isSafeInteger(frag.sn) || !Number.isSafeInteger(frag.cc)) return;
    const timing = frag.elementaryStreams.video ?? frag.elementaryStreams.audiovideo;
    if (!Number.isFinite(timing?.startPTS) || !Number.isFinite(timing.endPTS) || timing.startPTS >= timing.endPTS) return;
    const path = new URL(frag.url).pathname;
    if (!target.has(path) && target.size >= 64) return;
    const { startPTS: start, endPTS: end } = timing;
    const sample = { cc: frag.cc, sequence: frag.sn, path, start, end, witness,
      bufferedAtEpochMs: performance.timeOrigin + performance.now() };
    if (ranges) sample.sourceBufferRanges = Array.from({ length: ranges.length }, (_, index) => [ranges.start(index), ranges.end(index)]);
    target.set(path, sample);
  }
  window.observeQualificationStartup = (hls, events) => {
    if (forwardBuffer) {
      [hls.config.maxBufferLength, hls.config.maxMaxBufferLength] = forwardBuffer;
      window.sapflowUhdGeometry = () => ({ liveSyncDuration: hls.config.liveSyncDuration,
        maxBufferLength: hls.config.maxBufferLength, maxMaxBufferLength: hls.config.maxMaxBufferLength,
        workerEnabled: hls.config.enableWorker === true, autoLevel: hls.autoLevelEnabled, levels: hls.levels.length,
        ...(observeStartBoundary && { startOnSegmentBoundary: hls.config.startOnSegmentBoundary }) });
    }
    if (transmuxWorker !== undefined) {
      hls.config.enableWorker = transmuxWorker === "on";
      window.sapflowTransmuxWorkerEnabled = () => hls.config.enableWorker === true;
    }
    activeFragment = undefined;
    bufferedEnd.clear();
    bufferedVideo.clear();
    appendedVideo.clear();
    if (startBoundaryWitness) hls.on(events.FRAG_LOADING, (_event, { frag, part }) => {
      startBoundaryWitness.firstLoading ??= boundaryFragment(hls, frag, part);
    });
    if (measureStartup) {
      hls.on(events.BUFFER_APPENDED, (_event, { type, frag, part, timeRanges }) => {
        if ((type === "video" || type === "audiovideo") && timeRanges[type]?.length) {
          rememberStartupVideo(frag, part, appendedVideo, "video-buffer-appended", timeRanges[type]);
        }
      });
    }
    hls.on(events.FRAG_BUFFERED, (_event, { frag, part }) => {
      if (frag.type !== "main" || frag.gap || part || !Number.isSafeInteger(frag.sn)) return;
      const { audio, video, audiovideo } = frag.elementaryStreams;
      if (startBoundaryWitness && hls.hasEnoughToStart === true) startBoundaryWitness.firstBuffered ??= boundaryFragment(hls, frag, part);
      const end = audiovideo?.endPTS ?? Math.max(audio?.endPTS ?? -Infinity, video?.endPTS ?? -Infinity);
      if (Number.isFinite(end)) bufferedEnd.set(frag.cc, Math.max(end, bufferedEnd.get(frag.cc) ?? -Infinity));
      if (measureStartup) rememberStartupVideo(frag, part, bufferedVideo, "fragment-buffered");
    });
    hls.on(events.FRAG_CHANGED, (_event, { frag }) => {
      if (frag.type !== "main" || frag.gap || !Number.isSafeInteger(frag.sn) || !Number.isSafeInteger(frag.cc)) {
        activeFragment = undefined;
        return;
      }
      const { audio, video, audiovideo } = frag.elementaryStreams;
      const start = audiovideo?.startPTS ?? Math.max(audio?.startPTS ?? Infinity, video?.startPTS ?? Infinity);
      const end = audiovideo?.endPTS ?? Math.min(audio?.endPTS ?? -Infinity, video?.endPTS ?? -Infinity);
      activeFragment = start < end ? { cc: frag.cc, sequence: frag.sn, path: new URL(frag.url).pathname, start, end } : undefined;
    });
  };
  window.addEventListener("click", event => {
    if (!event.target.closest("#start")) return;
    const video = document.querySelector("video");
    const start = nativeTraceMarker ? performance.mark(nativeTraceMarker).startTime : performance.now();
    const probe = { start: performance.timeOrigin + start, firstFrameMs: null, firstMediaTime: null, lastFrameAt: null, lastMediaTime: null,
      presented: 0, maxFrameGapMs: 0, resolutions: [], discontinuities: {}, irregularFrames: [], omittedIrregularFrames: 0,
      ...(startBoundaryWitness && { startTrusted: event.isTrusted, startBoundaryWitness }) };
    const dropWitness = window.createPlaybackFrameDrops(video, probe.start);
    let nextLagSampleMs = 5000;
    if (measureLiveLag) {
      probe.liveLagSamples = [];
      probe.renderedSegments = [];
    }
    if (measureStartup) {
      probe.hiddenDuringObservation = document.visibilityState !== "visible";
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible" &&
            performance.timeOrigin + performance.now() <= window.sapflowPlaybackCutoffEpochMs) probe.hiddenDuringObservation = true;
      });
    }
    const longTasks = [], supportsLongTasks = PerformanceObserver.supportedEntryTypes.includes("longtask");
    let omittedLongTasks = 0, previousFragment = null;
    function addLongTasks(entries) {
      for (const entry of entries) {
        if (longTasks.length < 32) longTasks.push({ startEpochMs: performance.timeOrigin + entry.startTime, durationMs: entry.duration });
        else omittedLongTasks++;
      }
    }
    const observer = supportsLongTasks && new PerformanceObserver(list => addLongTasks(list.getEntries()));
    if (observer) observer.observe({ type: "longtask" });
    function videoVisibility() {
      const rect = video.getBoundingClientRect();
      const width = Math.max(0, Math.min(rect.right, document.documentElement.clientWidth) - Math.max(0, rect.left));
      const height = Math.max(0, Math.min(rect.bottom, document.documentElement.clientHeight) - Math.max(0, rect.top));
      return { state: document.visibilityState, focused: document.hasFocus(), intersection: rect.width && rect.height
        ? width * height / (rect.width * rect.height) : 0 };
    }
    let viewportObserved = false, leftViewport = false;
    const recordIntersection = entries => {
      for (const entry of entries) {
        if (performance.timeOrigin + entry.time > window.sapflowPlaybackCutoffEpochMs) continue;
        viewportObserved = true;
        leftViewport ||= entry.intersectionRect.width === 0 || entry.intersectionRect.height === 0;
      }
    };
    const intersection = observeViewport ? new IntersectionObserver(recordIntersection, { threshold: [0, 0.01] }) : null;
    intersection?.observe(video);
    window.sapflowFrameProbe = probe;
    window.sapflowFrameDiagnostics = terminalDrops => {
      if (intersection) { recordIntersection(intersection.takeRecords()); intersection.disconnect(); }
      if (observer) { addLongTasks(observer.takeRecords()); observer.disconnect(); }
      return { frameDrops: dropWitness.snapshot(terminalDrops), longTasks: { supported: supportsLongTasks, entries: longTasks, omitted: omittedLongTasks },
        terminalVisibility: videoVisibility(), ...(intersection && { viewportObserved, leftViewport }) };
    };
    function frame(now, metadata) {
      const atEpochMs = performance.timeOrigin + now;
      const elapsedMs = now - start;
      if (measureLiveLag && elapsedMs >= nextLagSampleMs && atEpochMs <= window.sapflowPlaybackCutoffEpochMs) {
        nextLagSampleMs = (Math.floor(elapsedMs / 1000) + 1) * 1000;
        const timing = window.relaySwarmDemo.liveQualificationTiming();
        if (timing.isLive && !timing.paused && document.visibilityState === "visible" && videoVisibility().intersection > 0 &&
            Number.isFinite(timing.latencySeconds) && timing.latencySeconds > 0) {
          probe.liveLagSamples.push([atEpochMs, timing.latencySeconds, timing.targetSeconds]);
        }
      }
      const fragment = activeFragment ?? null;
      const bracket = dropWitness.observe(now, metadata);
      if (bracket) {
        bracket.before.fragment = previousFragment;
        bracket.after.fragment = fragment;
      }
      if (probe.lastFrameAt !== null) {
        const wallGapMs = now - probe.lastFrameAt, mediaGapMs = (metadata.mediaTime - probe.lastMediaTime) * 1000;
        const presentedDelta = metadata.presentedFrames - probe.presented;
        probe.maxFrameGapMs = Math.max(probe.maxFrameGapMs, wallGapMs);
        if (wallGapMs >= 75 || mediaGapMs >= 75 || presentedDelta > 1) {
          if (probe.irregularFrames.length < 32) probe.irregularFrames.push({ atEpochMs,
            mediaTime: metadata.mediaTime, wallGapMs, mediaGapMs, presentedDelta, fragment });
          else probe.omittedIrregularFrames++;
        }
      }
      previousFragment = fragment;
      if (probe.firstFrameMs === null) {
        probe.firstFrameMs = now - start;
        probe.firstMediaTime = metadata.mediaTime;
        probe.firstFrameVisibility = videoVisibility();
        if (observeStartBoundary) {
          const current = video.currentTime, buffered = video.buffered;
          probe.firstFrameBufferAheadSeconds = null;
          for (let index = 0; index < buffered.length; index++) {
            if (buffered.start(index) <= current && current < buffered.end(index)) {
              probe.firstFrameBufferAheadSeconds = buffered.end(index) - current;
              break;
            }
          }
        }
        if (measureStartup) {
          const coversFrame = fragment => fragment.bufferedAtEpochMs <= atEpochMs &&
            fragment.start <= metadata.mediaTime && metadata.mediaTime < fragment.end;
          let firstFragments = [...bufferedVideo.values()].filter(coversFrame);
          // Video can render while hls.js is still waiting for the whole fragment to buffer.
          if (!firstFragments.length) firstFragments = [...appendedVideo.values()].filter(fragment => coversFrame(fragment) &&
            fragment.sourceBufferRanges.some(([start, end]) => start <= metadata.mediaTime && metadata.mediaTime < end));
          probe.firstRenderedFragment = firstFragments.length === 1 ? { ...firstFragments[0], atEpochMs, mediaTime: metadata.mediaTime } : null;
          probe.firstRenderedCandidates = firstFragments.length;
        }
      }
      probe.lastFrameAt = now;
      probe.lastMediaTime = metadata.mediaTime;
      probe.presented = metadata.presentedFrames;
      const resolution = `${metadata.width}x${metadata.height}`;
      if (!probe.resolutions.includes(resolution)) probe.resolutions.push(resolution);
      const previousEnd = fragment && bufferedEnd.get(fragment.cc - 1);
      if (fragment && metadata.mediaTime >= fragment.start && metadata.mediaTime < fragment.end &&
          (previousEnd === undefined || metadata.mediaTime > previousEnd)) {
        if (measureLiveLag && atEpochMs <= window.sapflowPlaybackCutoffEpochMs && probe.renderedSegments.length < 40 &&
            probe.renderedSegments.at(-1)?.path !== fragment.path) {
          probe.renderedSegments.push({ ...fragment, atEpochMs, mediaTime: metadata.mediaTime });
        }
        const entry = probe.discontinuities[fragment.cc] ??= { firstFrameEpochMs: performance.timeOrigin + now,
          firstSequence: fragment.sequence, firstMediaTime: metadata.mediaTime, previousBufferedEnd: previousEnd ?? null,
          decodedAudioAtFirstFrame: video.webkitAudioDecodedByteCount, frames: 0 };
        entry.frames++;
        entry.lastMediaTime = metadata.mediaTime;
        entry.lastFrameEpochMs = performance.timeOrigin + now;
      }
      video.requestVideoFrameCallback(frame);
    }
    video.requestVideoFrameCallback(frame);
  }, { capture: true });
}

function measuredActivation(trace, accepted, publication) {
  const byLoad = new Map();
  for (const row of trace?.rows ?? []) {
    if (!Number.isSafeInteger(row.load)) continue;
    const load = byLoad.get(row.load) ?? {};
    if (row.k === "load") load.entry = row;
    if (row.k === "xfer" && row.op === "start" && row.exclusiveOrigin === true) load.start = row;
    if (row.k === "request" && Array.isArray(row.range)) load.request ??= row;
    if (row.k === "mixedScope" && row.reason === "origin-invoked") load.origin ??= row;
    if (row.k === "xferFinish") load.finish = row;
    byLoad.set(row.load, load);
  }
  const acceptedIds = new Set((accepted ?? []).map(([id]) => id)), starts = [];
  for (const [load, { entry, start, request, origin, finish }] of byLoad) {
    if (!start) continue;
    const range = start.out?.c?.find(command => command.t === "request")?.p ?? null;
    const objectId = entry && publication.objectIdsByFragment.get(JSON.stringify(["/media/stream.m3u8", entry.level, entry.sn, entry.cc]));
    const selectedPieces = range && range[1] - range[0];
    const requestWitness = Boolean(range && request?.range[0] === range[0] && request.range[1] === range[1]);
    starts.push({ load, objectId: objectId ?? null, sequence: entry?.sn ?? null, pieceSize: start.pieceSize,
      proposedPieces: start.initialProbePieces ?? null, selectedPieces, range, requestWitness,
      originInvocationMs: origin?.ms ?? null, requestOutcome: requestWitness ? request.outcome : null,
      receivedBytes: requestWitness ? request.receivedBytes : null, delivered: finish?.delivered ?? null,
      acceptedByCutoff: acceptedIds.has(objectId) });
  }
  return { starts, count: starts.filter(row => row.proposedPieces >= 2 && row.selectedPieces >= 2 && row.requestWitness).length,
    acceptedCount: starts.filter(row => row.proposedPieces >= 2 && row.selectedPieces >= 2 && row.requestWitness &&
      row.delivered && row.acceptedByCutoff).length };
}

async function viewer({ browser, processId }, demo, mode, role, publication, windowEnd) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1440 }, permissions: ["microphone"] });
  const page = await context.newPage();
  const transmuxWorkers = [];
  if (transmuxWorker !== undefined || uhd) page.on("worker", worker => {
    const { origin, pathname } = new URL(worker.url());
    if ((!uhd || origin === new URL(demo.base).origin) && /^\/hls-transmuxer-[^/]+\.js$/u.test(pathname)) transmuxWorkers.push(pathname);
  });
  await page.addInitScript(installPlaybackFrameDrops);
  await page.addInitScript(probeFrames, { measureLiveLag: receiverLiveSync !== undefined || sustained || Boolean(uhd), measureStartup,
    transmuxWorker, forwardBuffer: uhd?.forwardBufferSeconds[role], observeStartBoundary: startBoundary !== undefined,
    nativeTraceMarker: nativeTrace ? playbackNativeTraceMarker(role) : undefined, observeViewport: uhdProcessComparison });
  const url = new URL(demo.base), responses = {}, errors = [];
  const standby = audienceStandby && role === "audience";
  const pacing = uhd && role === "audience" ? uhd.audienceOriginPacing : null;
  const standbyPlayers = new Set();
  if (standby) {
    const session = await context.newCDPSession(page);
    session.on("Media.playersCreated", ({ players }) => players.forEach(id => standbyPlayers.add(id)));
    await session.send("Media.enable");
  }
  const observeHttp = await measureHttp(context, page, url.origin, pacing, () => null, publication.objectIdsByPath, windowEnd);
  url.searchParams.set("qualificationLiveSync", uhd ? String(uhd.targetSeconds[role]) : role === "receiver" ? receiverLiveSync ?? "8" : "8");
  url.searchParams.set("qualificationWarmAhead", "0");
  url.searchParams.set("steadyPeerWindow", "0");
  const boundaryAudience = startBoundary !== undefined && role === "audience";
  if (boundaryAudience && startBoundary === "on") url.searchParams.set("segmentBoundaryStart", "1");
  if (uhd) {
    url.searchParams.set("qualificationMeasuredProbe", uhd.setting);
    url.searchParams.set("trace", String(uhd.traceCapacity));
  }
  const completedOrigin = new Map();
  if (boundaryAudience) page.on("requestfinished", request => {
    const { origin, pathname, search, hash } = new URL(request.url());
    if (origin === url.origin && !search && !hash && /^\/media\/[^/]+_seg\d+\.mp4$/u.test(pathname) &&
      (completedOrigin.has(pathname) || completedOrigin.size < 64)) {
      completedOrigin.set(pathname, completedOrigin.has(pathname) ? null : request);
    }
  });
  page.on("pageerror", error => { if (errors.length < 16) errors.push(error.message); });
  page.on("response", response => {
    const location = new URL(response.url());
    if (location.origin !== url.origin || !location.pathname.startsWith("/media/")) return;
    const key = `${location.pathname.endsWith(".m3u8") ? "playlist" : "object"}/${response.status()}`;
    responses[key] = (responses[key] ?? 0) + 1;
  });
  await page.goto(url.href);
  await page.waitForFunction(() => window.relaySwarmDemo?.ready());
  // Only synthetic devices are available in the automation browser.
  await page.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
  });
  await page.locator("#mode").selectOption(mode);
  assert.equal(await page.locator("#upload").isChecked(), false);
  if (mode === "peer-first" && role === "donor") {
    await page.locator("#allowance").selectOption("1000000000");
    await page.locator("#limit").selectOption(String(donorUploadLimit));
    await page.locator("#upload").check();
  }
  if (standby) return {
    page, role, browserPid: processId,
    async arm({ start, object }) {
      await page.evaluate(({ target, path, marker }) => {
        const remaining = target - performance.timeOrigin - performance.now();
        if (remaining <= 0) throw new Error("The second tab missed its scheduled time");
        const observation = window.sapflowStandby = { hidden: document.visibilityState !== "visible", tick: null };
        document.addEventListener("visibilitychange", () => { observation.hidden ||= document.visibilityState !== "visible"; });
        setTimeout(() => {
          observation.tick = performance.timeOrigin + performance.mark(marker).startTime;
          if (!path) return;
          const request = new XMLHttpRequest();
          request.open("GET", path);
          request.responseType = "arraybuffer";
          request.timeout = 5000;
          request.onload = () => {
            observation.status = request.status;
            observation.url = request.responseURL;
            observation.body = request.response;
          };
          request.onerror = request.ontimeout = () => { observation.failed = true; };
          request.send();
        }, remaining);
      }, { target: start + 190, path: audienceStandby === "fetch" ? object[4] : null,
        marker: playbackNativeTraceMarker("standby") });
    },
    async sample(donorStart, object) {
      const http = observeHttp(donorStart, true);
      const request = completedOrigin.get(object[4]), response = request && await request.response();
      const fullGet = response?.status() === 200 && !response.fromServiceWorker() && request.method() === "GET" &&
        !request.redirectedFrom() && !request.headers().range;
      const pageState = await page.evaluate(async () => {
        const { hidden, tick, status, url, body, failed } = window.sapflowStandby;
        const video = document.querySelector("video");
        const untouched = video.paused && !video.currentSrc && video.readyState === 0 && video.played.length === 0 &&
          video.webkitAudioDecodedByteCount === 0 && video.getVideoPlaybackQuality().totalVideoFrames === 0;
        const sha256 = body ? new Uint8Array(await crypto.subtle.digest("SHA-256", body)).toHex() : null;
        return { hidden, tick, status, path: url ? new URL(url).pathname : null, bytes: body?.byteLength ?? 0, sha256, failed, untouched };
      });
      return { ...pageState, ...http, fullGet, browserPid: processId, mediaPlayers: standbyPlayers.size, transmuxWorkers, errors };
    },
  };
  return { page, role, async sample() {
    const { acceptance, ...decoded } = await page.evaluate(captureUhd => {
      const { player, current, totals } = window.relaySwarmDemo.report();
      const video = document.querySelector("video"), { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality();
      const qualitySampleEpochMs = performance.timeOrigin + performance.now();
      const probe = window.sapflowFrameProbe;
      return { ...probe, qualitySampleEpochMs, ...window.sapflowFrameDiagnostics?.(droppedVideoFrames), lastFrameAgeMs: probe?.lastFrameAt == null ? null : performance.now() - probe.lastFrameAt,
        transmuxWorkerEnabled: window.sapflowTransmuxWorkerEnabled?.(),
        totalVideoFrames, droppedVideoFrames, decodedAudioBytes: video.webkitAudioDecodedByteCount, nativeError: video.error?.code ?? null,
        acceptance: { count: player.fragmentsLoaded, fragments: player.fragments, timeOrigin: performance.timeOrigin,
          capturedEpochMs: performance.timeOrigin + performance.now() },
        stallEvents: player.stalls, stallMs: player.stallMs + player.activeStallMs, fatalErrors: player.fatalErrors,
        isLive: player.isLive, paused: player.paused, visible: document.visibilityState === "visible",
        mode: current?.mode, effectiveMode: current?.metrics.mode, serving: current?.metrics.serving,
        peerBytes: totals.peerFirstBytes, uploadedBytes: current?.metrics.bytes.uploaded, uploadLimit: current?.uploadLimit,
        ...(captureUhd && { measuredProbe: {
          configuration: { ...window.sapflowUhdGeometry?.(), enabled: current?.metrics.config.measuredBufferedProbe,
            warmAhead: current?.warmAhead, steadyPeerWindow: current?.steadyPeerWindow,
            bufferedMixedRanges: current?.metrics.config.bufferedMixedRanges, coreState: current?.metrics.core.state,
            wasmLinks: current?.metrics.core.links.wasm }, trace: current?.trace ?? null,
          traceCapturedEpochMs: qualitySampleEpochMs, peerEligibility: current?.metrics.peerEligibilityDiagnostics,
        } }),
        peers: current?.metrics.peers.connected };
    }, Boolean(uhd));
    const http = observeHttp(undefined, true);
    const after = await page.evaluate(() => ({ count: window.relaySwarmDemo.report().player.fragmentsLoaded,
      timeOrigin: performance.timeOrigin, capturedEpochMs: performance.timeOrigin + performance.now() }));
    const accepted = projectAcceptedMedia(acceptance, after, publication, { cutoffEpochMs: windowEnd(), matchDiscontinuities: true });
    if (measureStartup) {
      const firstOnly = acceptance.count === acceptance.fragments.length ? acceptance.fragments.slice(0, 1) : [];
      const firstAccepted = projectAcceptedMedia({ ...acceptance, count: firstOnly.length, fragments: firstOnly }, after, publication,
        { cutoffEpochMs: windowEnd(), matchDiscontinuities: true });
      const first = publication.media.objects[firstAccepted?.[0]?.[0]];
      decoded.firstAcceptedFragment = first ? { level: first[0], sequence: first[1], bytes: first[2], sha256: first[3],
        ...(uhd && { path: first[4] }), discontinuity: first[5], atEpochMs: acceptance.fragments[0].acceptedEpochMs } : null;
      if (decoded.firstRenderedFragment) decoded.firstRenderedFragment.sha256 = publication.digest(decoded.firstRenderedFragment.path);
      if (boundaryAudience) {
        const objectId = firstAccepted?.[0]?.[0];
        const request = first && completedOrigin.get(first[4]);
        const timing = request?.timing();
        const response = request && await request.response();
        const exactBody = http.matchedMedia?.http?.find(([id]) => id === objectId);
        const completeMs = timing?.responseEnd, startedEpochMs = timing?.startTime;
        const completedEpochMs = startedEpochMs + completeMs;
        if (response?.status() === 200 && !response.fromServiceWorker() && request.method() === "GET" &&
          !request.redirectedFrom() && !request.headers().range && exactBody?.[1] === first[2] && exactBody[2] === 1 &&
          Number.isFinite(startedEpochMs) && startedEpochMs >= decoded.start && Number.isFinite(completeMs) &&
          completeMs > 0 && completedEpochMs <= windowEnd()) {
          decoded.firstOriginObject = { objectId, path: first[4], bodyBytes: first[2], startedEpochMs, completeMs };
        }
      }
    }
    if (uhd) decoded.measuredProbe.activation = measuredActivation(decoded.measuredProbe.trace, accepted, publication);
    return { role, ...decoded, ...http, ...((transmuxWorker !== undefined || uhd) && { transmuxWorkers }),
      ...(processId !== undefined && { browserPid: processId }),
      matchedMedia: { ...http.matchedMedia, accepted, acceptedBefore: accepted?.length, acceptedAfter: accepted?.length },
      responses: { ...responses }, errors: [...errors] };
  } };
}

const receipt = { version: 2, kind: "relayswarm-sapflow-playback", network: "loopback", observationMs,
  scenario: startBoundary !== undefined ? "uhd-start-boundary" : uhd ? "uhd-measured-probe" :
    startupPages !== undefined ? "origin-startup" : values["restart-sender"] ? "sender-reconnect" : "steady", ok: false };
if (referenceFfmpeg !== undefined) receipt.kind = "relayswarm-ffmpeg-reference-playback";
if (uhd) receipt.uhdMeasuredProbe = { ...uhd, packager: referenceFfmpeg === undefined ? "sapflow" : "ffmpeg" };
if (startupPages !== undefined) receipt.startup = { concurrentPages: Number(startupPages), targetSeconds: 8,
  ...(transmuxWorker !== undefined && { transmuxWorker }), ...(browserProcesses !== undefined && { browserProcesses }) };
const cleanup = [];
try {
  const git = (...args) => execFileSync("git", args, { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000 }).trim();
  receipt.relaySwarm = { gitCommit: git("rev-parse", "HEAD"), dirty: Boolean(git("status", "--porcelain")) };
  receipt.platform = { os: process.platform, arch: process.arch, node: process.version };
  let sourceKeyframes;
  if (uhd) {
    receipt.uhdMeasuredProbe.wasmSha256 = hash(await readFile(new URL("../src/browser/relayswarm-core.wasm", import.meta.url)));
    sourceKeyframes = await inspectUhdInput(values.input, packetProbe, uhd, receipt);
  } else {
    receipt.fixtureSha256 = hash(await readFile(values.input));
    assert.equal(receipt.fixtureSha256, fixtureSha, "Expected the pinned continuity-checked Sapflow fixture");
  }
  if (uhdProcessComparison) {
    const chromeHash = createHash("sha256");
    for await (const chunk of createReadStream(values.chrome)) chromeHash.update(chunk);
    receipt.chromeSha256 = chromeHash.digest("hex");
  }
  const directory = await mkdtemp(join(tmpdir(), "relayswarm-sapflow-playback-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, TMPDIR: directory };
  let sender, startSender, receiver, readPublication;
  if (referenceFfmpeg !== undefined) {
    const encoder = resolve(referenceFfmpeg);
    receipt.binaries = { ffmpegSha256: hash(await readFile(encoder)),
      ffmpegVersion: execFileSync(encoder, ["-version"], { encoding: "utf8", timeout: 5000 }).split("\n", 1)[0] };
    const source = join(directory, "reference");
    await mkdir(source);
    readPublication = referenceReader(source);
    sender = child(encoder, ["-nostdin", "-hide_banner", "-loglevel", "error", "-readrate", "1", "-copyts", "-i", resolve(values.input),
      "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "hls", "-hls_time", String(segmentSeconds), "-hls_segment_type", "fmp4",
      "-hls_list_size", "24", "-start_number", "7", "-hls_fmp4_init_filename", "000000000000_init.mp4",
      "-hls_flags", "independent_segments+temp_file+omit_endlist", "-hls_segment_filename", join(source, "000000000000_seg%d.mp4"),
      join(source, "stream.m3u8")], env, directory);
  } else {
    receipt.binaries = { sapflowSha256: hash(await readFile(values.sapflow)), rtmpPublisherSha256: hash(await readFile(values["rtmp-publish"])) };
    const [httpPort, rtmpPort] = await loopbackPorts(), stream = "event-relayswarm-test";
    const upstream = new URL(`http://127.0.0.1:${httpPort}/live/${stream}/`);
    readPublication = (name, maxBytes, opts) => readOrigin(upstream, name, maxBytes, opts);
    // Keep external auth, recording, callbacks and non-loopback listeners out of the test environment.
    const nativeEnv = { ...env, SAPFLOW_HTTP_ADDR: `127.0.0.1:${httpPort}`, SAPFLOW_RTMP_ADDR: `127.0.0.1:${rtmpPort}`,
      SAPFLOW_SRT_ADDR: "127.0.0.1:0", SAPFLOW_OPEN_PUBLISH: "1", SAPFLOW_HTTP_THREADS: "1", SAPFLOW_HLS_MODE: "whole", SAPFLOW_SEGMENT_COUNT: "24" };
    receiver = child(values.sapflow, [], nativeEnv, directory);
    cleanup.push(() => receiver.close());
    const readyBy = performance.now() + 5000;
    for (;;) {
      receiver.check();
      try { await readPublication("index.m3u8", 65_536, { optional: true }); break; }
      catch (error) { if (performance.now() >= readyBy) throw error; }
      await pause(100);
    }
    startSender = () => child(values["rtmp-publish"], [`127.0.0.1:${rtmpPort}`, "live", stream, resolve(values.input)], nativeEnv, directory);
    sender = startSender();
  }
  cleanup.push(() => sender?.close());
  const publication = mirror(readPublication, directory, () => { receiver?.check(); sender?.check(); });
  cleanup.push(() => publication.close());
  async function waitForPublication(ready, message, timeout = 20_000) {
    const deadline = performance.now() + timeout;
    let published = publication.state();
    while (!ready(published)) {
      assert.ok(performance.now() < deadline, message);
      await pause(100);
      published = publication.state();
    }
    return published;
  }
  const waitForSegments = count => waitForPublication(published => published.segments >= count, `The origin did not publish ${count} completed segments`);
  await waitForSegments(2);
  const chromeOptions = { executablePath: values.chrome, headless: true, args: [
    ...(startBoundary === undefined ? ["--autoplay-policy=no-user-gesture-required"] : []),
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
    "--disable-features=WebRtcHideLocalIpsWithMdns", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
  ] };
  const browsers = [];
  if (browserProcesses === undefined) {
    const browser = await chromium.launch(chromeOptions);
    cleanup.push(() => browser.close());
    browsers.push({ browser });
  } else {
    const count = browserProcesses === "shared" ? 1 : uhd ? 2 : Number(startupPages);
    for (let index = 0; index < count; index++) {
      const server = await chromium.launchServer({ ...chromeOptions, host: "127.0.0.1", timeout: 15_000 });
      cleanup.push(() => server.close());
      const browser = await chromium.connect(server.wsEndpoint(), { timeout: 5000 });
      browsers.push({ browser, processId: server.process().pid });
    }
  }
  receipt.chrome = browsers[0].browser.version();
  assert.ok(browsers.every(({ browser }) => browser.version() === receipt.chrome), "Browser versions must match");
  let cutoffEpochMs;
  const windowEnd = () => cutoffEpochMs ?? Infinity;
  const rooms = [];
  for (const mode of uhd ? ["peer-first"] : startupPages === undefined ? ["peer-first", "off"] : ["off"]) {
    const demo = await startDemoServer({ mediaDir: directory, manifest: "index.m3u8", iceServers: [], playbackQualification: true, pieceCommitments: true });
    cleanup.push(() => demo.close());
    const roles = uhd ? ["donor", "audience"] : startupPages === undefined ? ["donor", "receiver"] :
      Array.from({ length: Number(startupPages) }, (_, index) => `viewer-${index + 1}`);
    rooms.push({ mode, demo, viewers: await Promise.all(roles.map((role, index) =>
      viewer(browsers[index % browsers.length], demo, mode, role, publication, windowEnd))) });
  }
  const armed = await waitForSegments(uhd?.prerollSegments ?? 17);
  if (uhd) assert.equal(armed.segments, uhd.prerollSegments, "The room missed its fixed publication preroll");
  const finishNativeTraces = nativeTrace ? await Promise.all(browsers.map(({ browser }) => startPlaybackNativeMediaTrace(browser))) : [];
  const start = epoch() + 1500;
  cutoffEpochMs = start + observationMs;
  if (uhd) Object.assign(receipt.uhdMeasuredProbe, { startEpochMs: start, cutoffEpochMs, armedSequence: armed.lastSequence });
  if (sustained) receipt.sustained = { startEpochMs: start, cutoffEpochMs, receiverTargetSeconds: 8 };
  if (receiverLiveSync !== undefined) receipt.delay = { receiverTargetSeconds: Number(receiverLiveSync), startEpochMs: start, cutoffEpochMs };
  if (receipt.startup) Object.assign(receipt.startup, { startEpochMs: start, cutoffEpochMs, armedSequence: armed.lastSequence });
  const standby = audienceStandby && rooms[0].viewers.pop();
  const viewers = rooms.flatMap(room => room.viewers);
  const trustedStart = startBoundary !== undefined;
  await Promise.all(viewers.map(({ page }) => page.evaluate(({ startEpochMs, cutoffEpochMs, trustedStart }) => {
    window.sapflowPlaybackCutoffEpochMs = cutoffEpochMs;
    const button = document.getElementById("start"), remaining = startEpochMs - performance.timeOrigin - performance.now();
    if (button.disabled || remaining < 150) throw new Error("Playback was not armed before the common start");
    if (!trustedStart) setTimeout(() => button.click(), remaining);
  }, { startEpochMs: start, cutoffEpochMs, trustedStart })));
  let standbyObject;
  if (standby) {
    const opening = publication.publications.find(({ sequence }) => sequence === 9);
    assert.equal(armed.lastSequence, 14, "The standby control must use the original eight-segment opening window");
    assert.ok(opening && opening.publishedEpochMs < start, "The original audience object must already be published");
    standbyObject = publication.media.objects[opening.id];
    await standby.arm({ start, object: standbyObject });
  }
  await pause(Math.max(0, start - epoch()));
  receipt.liveSequenceStart = publication.state().lastSequence;
  if (trustedStart) await Promise.all(viewers.map(({ page }) => page.locator("#start").click({ timeout: 1000 })));
  if (values["restart-sender"]) {
    await pause(Math.max(0, start + 8000 - epoch()));
    const previousSender = sender;
    const beforeKill = publication.state();
    sender = null;
    assert.equal(await previousSender.close("SIGKILL"), "SIGKILL", "The first sender must be killed during playback");
    const stoppedAt = epoch();
    await pause(senderOutageMs);
    const beforeReconnect = publication.state();
    const restartedAt = epoch();
    sender = startSender();
    const afterReconnect = await waitForPublication(published => published.discontinuity > beforeReconnect.discontinuity,
      "Sapflow did not publish a discontinuity after the sender reconnect", 5000);
    receipt.restart = { stoppedAt, restartedAt, gapMs: restartedAt - stoppedAt, publishedAfterMs: epoch() - restartedAt,
      beforeKill, beforeReconnect, afterReconnect };
    assert.ok(beforeReconnect.playlistPolls - beforeKill.playlistPolls >= 5, "Both Sapflow playlists must stay readable through the sender outage");
    assert.equal(beforeReconnect.discontinuity, beforeKill.discontinuity);
    assert.equal(afterReconnect.discontinuity, beforeReconnect.discontinuity + 1);
    assert.equal(afterReconnect.lastSequence, beforeReconnect.lastSequence + 1);
    assert.notEqual(afterReconnect.lastAsset.path, beforeReconnect.lastAsset.path);
    assert.ok(afterReconnect.lastAsset.initSha256);
    assert.equal(afterReconnect.lastAsset.init, beforeReconnect.lastAsset.init);
    assert.equal(afterReconnect.lastAsset.initSha256, beforeReconnect.lastAsset.initSha256);
  }
  while (epoch() < cutoffEpochMs) await pause(Math.ceil(cutoffEpochMs - epoch()));
  receipt.liveSequenceEnd = publication.state().lastSequence;
  receipt.rooms = await Promise.all(rooms.map(async room => ({ mode: room.mode, publisher: room.demo.publisher.getMetrics(),
    viewers: await Promise.all(room.viewers.map(entry => uhd ? entry.sample().catch(error => ({ role: entry.role, sampleFailure: error.message })) : entry.sample())) })));
  if (standby) {
    const [{ start: donorStart }] = receipt.rooms[0].viewers;
    receipt.standby = { expectedObject: standbyObject, ...await standby.sample(donorStart, standbyObject) };
  }
  if (uhdProcessComparison) {
    receipt.nativeBrowserTraces = await Promise.all(finishNativeTraces.map(async (finish, index) =>
      ({ browserPid: browsers[index].processId, ...await finish() })));
  } else if (nativeTrace) receipt.nativeMediaTrace = await finishNativeTraces[0]();
  receipt.media = { columns: ["level", "sequence", "bytes", "sha256", "path", "discontinuity"], objects: publication.media.objects.slice() };
  if (uhd) receipt.media.publications = publication.publications.filter(row => row.publishedEpochMs <= cutoffEpochMs);
  if (packetProbe) await bindFirstVideoPackets(receipt, directory, packetProbe, sourceKeyframes);
  if (!receipt.startup && !uhd) {
    const [peerRoom, originRoom] = receipt.rooms;
    receipt.matchedMedia = compareMatchedMedia(originRoom, peerRoom, ["donor", "receiver"], receipt.media.objects.map(object => object[2]));
  }
  const observations = receipt.rooms.flatMap(room => room.viewers.map(result => ({ ...result, expectedMode: room.mode })));
  for (const { frameDrops, irregularFrames, renderedSegments } of observations) {
    const frames = [...(irregularFrames ?? []), ...(frameDrops?.brackets ?? []).flatMap(bracket => [bracket.before, bracket.after])];
    for (const { fragment } of frames) if (fragment) fragment.sha256 = publication.digest(fragment.path);
    for (const fragment of renderedSegments ?? []) fragment.sha256 = publication.digest(fragment.path);
  }
  const minimumAdvance = receipt.restart ? 23 : (observationMs / 1000 - 2) / segmentSeconds;
  assert.ok(receipt.liveSequenceEnd - receipt.liveSequenceStart >= minimumAdvance, "Live publication stalled");
  const starts = observations.map(item => item.start);
  assert.ok(Math.max(...starts) - Math.min(...starts) <= 250, "Chrome viewer starts were too far apart");
  if (trustedStart) for (const result of observations) {
    const active = startBoundary === "on" && result.role === "audience";
    const { urlOption, firstLoading, firstBuffered } = result.startBoundaryWitness ?? {};
    const { startSubmit, startPlay, firstAcceptedFragment: accepted } = result;
    assert.ok(result.startTrusted === true && Math.abs(result.start - start) <= 250 &&
      startSubmit?.trusted === true && startPlay?.insideStartSubmit === true && startPlay.activated === true &&
      result.start <= startSubmit.atEpochMs && startSubmit.atEpochMs <= startPlay.atEpochMs,
      "Expected trusted Chrome Start and synchronous, activated media play at the common epoch");
    assert.equal(urlOption, active ? "1" : null, "The page URL did not match the start-boundary arm");
    assert.equal(firstLoading?.active, active, "The first main fragment did not observe the planned start-boundary setting");
    assert.equal(firstBuffered?.active, false, "The start-boundary setting remained active after the player was ready");
    assert.equal(result.measuredProbe?.configuration.startOnSegmentBoundary, false, "The start-boundary setting remained active after startup");
    assert.ok(accepted && [firstLoading, firstBuffered].every(row => row.level === accepted.level && row.sequence === accepted.sequence &&
      row.cc === accepted.discontinuity && row.path === accepted.path) && startPlay.atEpochMs <= firstLoading.atEpochMs &&
      firstLoading.atEpochMs <= firstBuffered.atEpochMs && firstBuffered.atEpochMs <= cutoffEpochMs,
      "Expected the first loaded and buffered main fragment to match the accepted startup object");
    if (result.role === "audience") assert.ok(result.firstOriginObject, "Expected a complete paced HTTP body for the exact startup object");
  }
  if (browserProcesses !== undefined) {
    assert.ok(observations.every(({ browserPid }) => Number.isSafeInteger(browserPid) && browserPid > 0) &&
      new Set(observations.map(({ browserPid }) => browserPid)).size === browsers.length, "Viewer browser processes did not match the trial");
  }
  for (const result of observations) {
    assert.ok(!result.sampleFailure, result.sampleFailure);
    assert.equal(result.mode, result.expectedMode);
    assert.equal(result.effectiveMode, result.expectedMode);
    assert.ok(Number.isFinite(result.firstFrameMs) && result.firstFrameMs < 3000, "First decoded frame missed the 3s limit");
    if (measureStartup) {
      assert.ok(!result.hiddenDuringObservation && [result.firstFrameVisibility, result.terminalVisibility].every(sample =>
        sample?.state === "visible" && sample.intersection > 0), "Expected visible video at startup and through the observation");
      assert.ok(result.firstAcceptedFragment?.sha256 && result.firstRenderedFragment?.sha256, "First accepted and rendered media must be attributable");
    }
    if (transmuxWorker !== undefined) {
      const enabled = transmuxWorker === "on";
      assert.ok(result.transmuxWorkerEnabled === enabled && (result.transmuxWorkers.length > 0) === enabled,
        "Observed Chrome transmux worker differed from the trial configuration");
    }
    assert.deepEqual(result.resolutions, [uhd?.resolution ?? "1280x720"]);
    assert.ok(result.isLive && !result.paused && result.visible, "Expected visible, active live playback");
    assert.ok(result.presented >= 500 * (observationMs / 30_000) && result.decodedAudioBytes > 0 &&
      result.lastMediaTime - result.firstMediaTime >= observationMs / 1000 - 4 &&
      Number.isFinite(result.lastFrameAgeMs) && result.lastFrameAgeMs < 1000, "Continuous video and decoded audio are required");
    assert.equal(result.droppedVideoFrames, 0, `Chrome dropped video frames in ${result.expectedMode}/${result.role}`);
    assert.equal(result.stallEvents, 0);
    assert.equal(result.stallMs, 0);
    assert.equal(result.fatalErrors, 0);
    assert.equal(result.nativeError, null);
    assert.deepEqual(result.errors, []);
    if (receipt.restart) {
      const { beforeKill, afterReconnect, stoppedAt, restartedAt } = receipt.restart;
      const earlier = result.discontinuities[beforeKill.discontinuity];
      const resumed = result.discontinuities[afterReconnect.discontinuity];
      assert.ok(result.maxFrameGapMs < 500, "The sender restart interrupted frame presentation");
      assert.ok(earlier?.frames > 0 && earlier.firstFrameEpochMs < stoppedAt, "Viewer must render the first sender's video before it is killed");
      assert.ok(resumed?.firstSequence >= afterReconnect.lastSequence && resumed.firstFrameEpochMs >= restartedAt &&
        Number.isFinite(resumed.previousBufferedEnd) && resumed.firstMediaTime > resumed.previousBufferedEnd &&
        resumed.frames >= 100 && resumed.lastMediaTime - resumed.firstMediaTime >= 5 &&
        result.decodedAudioBytes > resumed.decodedAudioAtFirstFrame, "Viewer did not sustain decoded audio and video after the discontinuity");
    }
    assert.ok(result.responses["playlist/200"] >= 2);
    assert.ok(Object.keys(result.responses).every(key => /\/(200|206)$/u.test(key)), "A media response failed");
    assert.equal(result.serving, result.mode === "peer-first" && result.role === "donor");
    if (result.serving) {
      assert.equal(result.uploadLimit, donorUploadLimit);
      if (!uhd) assert.ok(result.uploadedBytes > 0, "Peer donor did not upload media");
    } else assert.equal(result.uploadedBytes, 0);
    if (result.mode === "peer-first" && result.role === "receiver") assert.ok(result.peerBytes > 0, "Receiver obtained no verified peer media");
    if (result.mode === "off") { assert.equal(result.peerBytes, 0); assert.equal(result.peers, 0); }
    if (uhd) {
      const { configuration, trace, activation } = result.measuredProbe;
      const [maxBufferLength, maxMaxBufferLength] = uhd.forwardBufferSeconds[result.role];
      assert.deepEqual(configuration, { liveSyncDuration: uhd.targetSeconds[result.role], maxBufferLength, maxMaxBufferLength,
        workerEnabled: true, autoLevel: true, levels: 1, enabled: measuredProbe === "on", warmAhead: false,
        steadyPeerWindow: false, bufferedMixedRanges: true, coreState: "ready", wasmLinks: configuration.wasmLinks,
        ...(trustedStart && { startOnSegmentBoundary: false }) });
      assert.ok(result.transmuxWorkers.length > 0, "Expected the actual hls.js transmux worker");
      if (standby) {
        assert.ok(result.peers === 0 && configuration.wasmLinks === 0 && result.peerBytes === 0 && result.uploadedBytes === 0,
          "The standby tab must leave the donor without a peer link");
      } else {
        assert.ok(result.peers === 1 && configuration.wasmLinks > 0, "Expected the native pair and a WASM link");
      }
      assert.ok(trace?.capacity === uhd.traceCapacity && trace.dropped === 0 && trace.rows.some(row => row.k === "load"),
        "The complete measured-probe trace was unavailable");
      assert.ok(measuredProbe === "on" || activation.starts.every(row => row.proposedPieces === null), "The off room proposed a measured probe");
      assert.ok(result.firstAcceptedFragment.sourcePacket && result.firstRenderedFragment.sourcePacket,
        "The first accepted and first native rendered key packets must match the shared FLV");
      assert.ok(result.liveLagSamples.length >= 15 && result.liveLagSamples.every(sample => sample[2] === uhd.targetSeconds[result.role]),
        "Expected steady visible live-lag samples at the configured target");
      assert.ok(result.matchedMedia.accepted?.length && Array.isArray(result.matchedMedia.http) && result.originUnlocatedBodyBytes === 0,
        "Expected cutoff-aligned accepted objects and attributable physical HTTP bytes");
      if (result.role === "audience") {
        const pacing = result.originMediaPacing;
        assert.ok(pacing?.witness && pacing.pacedBodyRequests > 0 && pacing.missingRuleRequests === 0 && pacing.otherRuleRequests === 0,
          "Expected Chrome to pace only the audience's origin media requests");
      }
    }
  }
  if (!receipt.startup && !uhd) {
    assert.equal(receipt.matchedMedia.status, "complete", "HTTP accounting requires attributable bytes and common accepted media in both rooms");
  }
  interruption.signal.throwIfAborted();
  receipt.ok = true;
} catch (error) {
  receipt.failure = error.stack;
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const close of cleanup.reverse()) {
    try { await close(); }
    catch (error) { (receipt.cleanupErrors ??= []).push(error.message); receipt.ok = false; process.exitCode = 1; }
  }
  if (interruption.signal.aborted) {
    receipt.failure ??= interruption.signal.reason.message;
    receipt.ok = false;
    process.exitCode = 1;
  }
  try { await receiptFile.writeFile(JSON.stringify(receipt, null, 2) + "\n"); }
  finally { await receiptFile.close(); }
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  console.log(`${referenceFfmpeg === undefined ? "Sapflow" : "FFmpeg reference"} playback ${receipt.ok ? "passed" : "failed"} (${values.receipt})`);
}
