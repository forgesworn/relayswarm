import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { parseHlsMaster, parseHlsMedia } from "../../src/hls-media-catalogue.mjs";
import { readPackagedAacSamples, readPackagedAacTrack } from "./packaged-aac-fmp4.mjs";

const run = promisify(execFile), hash = bytes => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 * 1024, inputSeconds = 22, segmentSeconds = 2, frameRate = 30;
const packagerFirstSequence = 7, framesPerSegment = frameRate * segmentSeconds;
const adaptiveSnapshot = { firstSequence: packagerFirstSequence, snapshotSegments: 8 };
// Open on the same source GOP as the donor in the hosted live UHD trials.
const uhdSnapshot = { firstSequence: 11, snapshotSegments: 12 };
const audienceSeconds = 64, sustainedAudienceSeconds = 320;
const movingWindowSegments = 12;
const audienceLevels = [
  { name: "hd", width: 1280, height: 720 },
  { name: "uhd", width: 3840, height: 2160 },
];
const levels = [
  { name: "low", width: 640, height: 360, videoBitrate: 800_000 },
  { name: "high", width: 1280, height: 720, videoBitrate: 2_500_000 },
];
const filePattern = /^[a-f0-9]{12}_(?:init\d*|seg\d+)\.mp4$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const packagers = ["sapflow", "ffmpeg"];
const masterName = "master.m3u8";
const audioPacketEntries = "dts,pts,duration";
const audioStreamEntries = "profile,channels,time_base,extradata_hash";
const audioSideDataEntries = ":packet_side_data=side_data_type,skip_samples,discard_padding";
// FLV timestamps are quantised to milliseconds. Leave one extra microsecond for the video anchor.
const audioClockToleranceSeconds = 0.001001;
const aacAccessUnitSeconds = 1024 / 48_000;

function audienceSnapshot(sourceSeconds) {
  assert.ok(sourceSeconds === audienceSeconds || sourceSeconds === sustainedAudienceSeconds, "Invalid live-audience source duration");
  // The final GOP publishes the preceding complete segment before the sender ends.
  return { firstSequence: packagerFirstSequence, snapshotSegments: sourceSeconds / segmentSeconds - 1 };
}

async function fileHash(path, signal) {
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(path, { signal })) digest.update(bytes);
  return digest.digest("hex");
}

async function identify(name, value, signal) {
  assert.ok(value && isAbsolute(value), `--${name} must name an absolute executable path`);
  const path = await realpath(value);
  assert.ok((await stat(path)).isFile(), `--${name} must name an executable file`);
  await access(path, constants.X_OK);
  const sha256 = await fileHash(path, signal);
  if (name !== "ffmpeg" && name !== "ffprobe") return { path, sha256 };
  const { stdout } = await run(path, ["-version"], { signal, timeout: 5000 });
  const version = stdout.split(/\r?\n/u, 1)[0];
  assert.ok(version.startsWith(`${name} version `), `Unexpected ${name} version line`);
  return { path, sha256, version };
}

async function encode(ffmpeg, ffprobe, scratch, signal) {
  const inputs = levels.map(level => ({ ...level, path: join(scratch, `${level.name}.flv`) }));
  // Encode each rung once from the same deterministic 720p picture and audio clock.
  await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-filter_threads", "1",
    "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    ...inputs.flatMap(({ width, height, videoBitrate, path }) => ["-t", String(inputSeconds), "-map", "0:v:0", "-map", "1:a:0",
      "-vf", `scale=${width}:${height}`, "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-tune", "zerolatency",
      "-pix_fmt", "yuv420p", "-b:v", String(videoBitrate), "-g", String(framesPerSegment), "-sc_threshold", "0", "-bf", "0",
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "96000", "-map_metadata", "-1",
      "-fs", String(24 * MiB), "-flvflags", "no_sequence_end", "-f", "flv", path]),
  ], { signal, timeout: 120_000 });

  for (const input of inputs) {
    input.sha256 = await fileHash(input.path, signal);
    const { stdout } = await run(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-show_packets", "-show_data_hash", "sha256",
      "-show_entries", "format=format_name,duration:stream=index,codec_type,codec_name,width,height,sample_rate,channels:packet=stream_index,flags,dts_time,pts_time,data_hash,size",
      "-of", "json", input.path], { signal, timeout: 10_000, maxBuffer: 2 * MiB });
    const { format, streams, packets } = JSON.parse(stdout);
    const video = streams.find(stream => stream.codec_type === "video"), audio = streams.find(stream => stream.codec_type === "audio");
    assert.ok(format.format_name === "flv" && Math.abs(Number(format.duration) - inputSeconds) < 0.2 &&
      streams.length === 2 && video?.codec_name === "h264" && video.width === input.width && video.height === input.height &&
      audio?.codec_name === "aac" && audio.sample_rate === "48000" && audio.channels === 2,
    `Unexpected ${input.name} FLV duration, codecs or geometry`);
    const videoPackets = packets.filter(packet => packet.stream_index === video.index);
    const audioPackets = packets.filter(packet => packet.stream_index === audio.index);
    assert.equal(videoPackets.length, inputSeconds * frameRate);
    assert.ok(Math.abs(audioPackets.length - inputSeconds * 48_000 / 1024) <= 3, "Unexpected AAC packet inventory");
    assert.ok(packets.every(packet => Number(packet.size) > 0 && Number(packet.size) < MiB), "Oversized FLV media tag");
    const epoch = Number(videoPackets[0].dts_time);
    assert.ok(epoch >= 0 && epoch < 0.1);
    input.keyframes = [];
    for (const [index, packet] of videoPackets.entries()) {
      const key = packet.flags.includes("K");
      assert.ok(key === (index % framesPerSegment === 0) && packet.pts_time === packet.dts_time &&
        Math.abs(Number(packet.dts_time) - (epoch + index / frameRate)) <= 0.001,
      `The ${input.name} input must use aligned, closed two-second GOPs`);
      if (key) input.keyframes.push({ dtsSeconds: Number(packet.dts_time), sha256: packetHash(packet) });
    }
    assert.equal(new Set(input.keyframes.map(row => row.sha256)).size, input.keyframes.length, "Ambiguous source key packets");
    input.audioTimeline = audioPackets.map(packet => packet.dts_time);
    input.audioSha256 = hash(audioPackets.map(packetHash).join("\n"));
  }
  assert.deepEqual(inputs[0].audioTimeline, inputs[1].audioTimeline, "The input rungs have different audio clocks");
  assert.equal(inputs[0].audioSha256, inputs[1].audioSha256, "The input rungs have different encoded audio");
  assert.deepEqual(inputs[0].keyframes.map(row => row.dtsSeconds), inputs[1].keyframes.map(row => row.dtsSeconds),
    "The input rungs have different keyframe clocks");
  return inputs;
}

async function inspectUhdInput(path, expectedHash, probe, signal) {
  const sha256 = await fileHash(path, signal);
  assert.match(expectedHash ?? "", /^[0-9a-f]{64}$/u, "Expected the prepared UHD source SHA-256");
  assert.equal(sha256, expectedHash, "The prepared UHD source changed");
  const { stdout } = await run(probe, ["-v", "error", "-select_streams", "v:0", "-show_packets", "-show_streams",
    "-show_data_hash", "sha256", "-show_entries", "stream=width,height,codec_name:packet=flags,dts_time,data_hash",
    "-of", "json", path], { signal, timeout: 15000, maxBuffer: 2 * MiB });
  const { streams, packets } = JSON.parse(stdout);
  const [video] = streams;
  assert.ok(video?.width === 3840 && video.height === 2160 && video.codec_name === "h264", "The input must be UHD H.264");
  const keyframes = packets.flatMap((packet, index) => {
    const key = index % framesPerSegment === 0;
    assert.equal(packet.flags.includes("K"), key, "The UHD source must have aligned two-second GOPs");
    return key ? [{ dtsSeconds: Number(packet.dts_time), sha256: packetHash(packet) }] : [];
  });
  assert.ok(packets.length >= (uhdSnapshot.firstSequence - packagerFirstSequence + uhdSnapshot.snapshotSegments + 1) * framesPerSegment,
    "The UHD source is too short for the frozen window");
  return { name: "uhd", path, sha256, width: video.width, height: video.height, keyframes, seconds: packets.length / frameRate };
}

async function inspectAudienceInput(level, path, ffprobe, sourceSeconds, signal, verifyAudio) {
  const { size } = await stat(path);
  const scale = sourceSeconds / audienceSeconds;
  assert.ok(size > 0 && size < scale * (level.name === "uhd" ? 240 : 32) * MiB, "Audience FLV is outside the fixture byte limit");
  const streamsFields = "index,codec_type,codec_name,width,height,sample_rate" + (verifyAudio ? "," + audioStreamEntries : "");
  const packetFields = "stream_index,flags,dts_time,pts_time,data_hash,size" + (verifyAudio ? ",pos," + audioPacketEntries + audioSideDataEntries : "");
  const { stdout } = await run(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-show_packets", "-show_data_hash", "sha256",
    "-show_entries", `format=format_name,duration:stream=${streamsFields}:packet=${packetFields}`,
    "-of", "json", path], { signal, timeout: 20_000 * scale, maxBuffer: 4 * MiB * scale });
  const { format, streams, packets } = JSON.parse(stdout);
  const video = streams.find(stream => stream.codec_type === "video");
  const audio = streams.find(stream => stream.codec_type === "audio");
  assert.ok(format.format_name === "flv" && Math.abs(Number(format.duration) - sourceSeconds) < 0.15 &&
    streams.length === 2 && video?.codec_name === "h264" && video.width === level.width && video.height === level.height &&
    audio?.codec_name === "aac" && audio.sample_rate === "48000", `Unexpected ${level.name} audience FLV`);
  const videoPackets = packets.filter(packet => packet.stream_index === video.index);
  const audioPackets = packets.filter(packet => packet.stream_index === audio.index);
  assert.equal(videoPackets.length, sourceSeconds * frameRate);
  assert.ok(Math.abs(audioPackets.length - sourceSeconds * 48_000 / 1024) <= 3, "Incomplete audience AAC packet inventory");
  assert.ok(packets.every(packet => Number(packet.size) > 0 && Number(packet.size) < 4 * MiB), "Oversized audience FLV packet");
  const epoch = Number(videoPackets[0].dts_time);
  assert.ok(epoch >= 0 && epoch < 0.1, "Unexpected source video epoch");
  const keyframes = [], videoHashes = [];
  for (const [index, packet] of videoPackets.entries()) {
    const key = index % framesPerSegment === 0;
    const dtsSeconds = Number(packet.dts_time);
    assert.ok(packet.flags.includes("K") === key && packet.pts_time === packet.dts_time &&
      Math.abs(dtsSeconds - (epoch + index / frameRate)) <= 0.001, `Unaligned ${level.name} source packet ${index}`);
    const sha256 = packetHash(packet);
    videoHashes.push(sha256);
    if (key) keyframes.push({ dtsSeconds, sha256 });
  }
  assert.equal(new Set(keyframes.map(frame => frame.sha256)).size, keyframes.length, "Ambiguous audience source key packets");
  return { ...level, path, sha256: await fileHash(path, signal), keyframes, videoHashes,
    audioSha256: hash(audioPackets.map(packetHash).join("\n")), audioTimeline: audioPackets.map(packet => packet.dts_time),
    ...(verifyAudio && { audio: { stream: audio, packets: audioPackets }, firstVideoPacketPosition: videoPackets[0].pos }) };
}

async function audienceInputs(path, expectedHash, tools, scratch, sourceSeconds, signal, verifyAudio) {
  assert.match(expectedHash, /^[a-f0-9]{64}$/u, "Expected the prepared UHD source SHA-256");
  const scale = sourceSeconds / audienceSeconds;
  const uhd = await inspectAudienceInput(audienceLevels[1], await realpath(path), tools.ffprobe.path, sourceSeconds, signal, verifyAudio);
  assert.equal(uhd.sha256, expectedHash, "The prepared UHD source changed");
  const hdPath = join(scratch, "hd.flv");
  await run(tools.ffmpeg.path, ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-copyts", "-i", uhd.path,
    "-map", "0:v:0", "-map", "0:a:0", "-vf", "scale=1280:720", "-fps_mode", "passthrough", "-enc_time_base", "1:1000",
    "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", "-tune", "zerolatency", "-pix_fmt", "yuv420p",
    "-b:v", "3000k", "-minrate", "3000k", "-maxrate", "3000k", "-bufsize", "6000k", "-x264-params", "nal-hrd=cbr",
    "-g", String(framesPerSegment), "-sc_threshold", "0", "-bf", "0", "-c:a", "copy", "-map_metadata", "-1",
    "-fs", String(32 * MiB * scale), "-flvflags", "no_sequence_end", "-f", "flv", hdPath], { signal, timeout: 120_000 * scale });
  const hd = await inspectAudienceInput(audienceLevels[0], hdPath, tools.ffprobe.path, sourceSeconds, signal, verifyAudio);
  assert.equal(hd.audioSha256, uhd.audioSha256, "The audience rungs need identical encoded AAC");
  assert.deepEqual(hd.audioTimeline, uhd.audioTimeline, "The audience rungs need the same AAC timeline");
  assert.deepEqual(hd.keyframes.map(frame => frame.dtsSeconds), uhd.keyframes.map(frame => frame.dtsSeconds),
    "The audience rungs need the same source GOP timeline");
  return [hd, uhd];
}

function packetHash(packet) {
  const digest = /^SHA256:([a-f0-9]{64})$/iu.exec(packet?.data_hash)?.[1];
  assert.ok(digest, "ffprobe did not return a packet SHA-256");
  return digest.toLowerCase();
}

function child(program, args, env) {
  const subprocess = spawn(program, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  let exit, stderr = "";
  subprocess.stderr.setEncoding("utf8").on("data", part => { stderr = (stderr + part).slice(-3000); });
  const closed = new Promise(done => {
    subprocess.once("error", error => { exit = error.message; });
    subprocess.once("close", (code, signal) => { exit ??= String(code ?? signal); done(); });
  });
  return {
    check(allowCleanExit = false) {
      if (!allowCleanExit || exit !== "0") assert.equal(exit, undefined, `${program} exited (${exit}): ${stderr}`);
    },
    async close() {
      if (subprocess.exitCode !== null || subprocess.signalCode !== null) return closed;
      subprocess.kill("SIGTERM");
      const kill = setTimeout(() => subprocess.kill("SIGKILL"), 2000);
      try { await closed; } finally { clearTimeout(kill); }
    },
  };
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

async function acceptsConnection(port, signal) {
  const attempt = AbortSignal.timeout(250);
  const socket = createConnection({ host: "127.0.0.1", port });
  try {
    await once(socket, "connect", { signal: AbortSignal.any([signal, attempt]) });
    return true;
  } catch (error) {
    signal.throwIfAborted();
    if (error.code !== "ECONNREFUSED" && !attempt.aborted) throw error;
    return false;
  } finally {
    socket.destroy();
  }
}

async function waitForSapflow(process, ports, signal) {
  const deadline = performance.now() + 5000;
  for (;;) {
    process.check();
    const listeners = await Promise.all(ports.map(port => acceptsConnection(port, signal)));
    if (listeners.every(Boolean)) return;
    assert.ok(performance.now() < deadline, "Sapflow did not open its loopback HTTP and RTMP listeners");
    await pause(50, undefined, { signal });
  }
}

export async function spoolAsset(source, path, limit, signal) {
  const digest = createHash("sha256");
  let size = 0;
  await pipeline(source, async function* (body) {
    for await (const bytes of body) {
      size += bytes.length;
      assert.ok(size <= limit, "Spooled asset exceeds the publication byte limit");
      digest.update(bytes);
      yield bytes;
    }
  }, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
  assert.ok(size > 0, "Empty publication asset");
  return { size, sha256: digest.digest("hex") };
}

async function localRead(path, limit, destination, signal) {
  const info = await stat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!info) return null;
  assert.ok(info.isFile() && info.size > 0 && info.size <= limit, "File is outside the publication bounds");
  if (destination) {
    const asset = await spoolAsset(createReadStream(path, { signal }), destination, limit, signal);
    assert.equal(asset.size, info.size, "Published file changed during capture");
    return asset;
  }
  const bytes = await readFile(path);
  assert.ok(bytes.length > 0 && bytes.length <= limit, "File is outside the publication bounds");
  return bytes;
}

async function httpRead(base, name, limit, signal, destination) {
  const response = await fetch(new URL(name, base), { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]) })
    .catch(error => {
      // Before the first completed segment Sapflow may park a playlist read.
      if (name !== "stream.m3u8" || (error.cause?.code !== "ECONNREFUSED" && error.name !== "TimeoutError")) throw error;
    });
  if (!response || response.status === 404) { await response?.body?.cancel(); return null; }
  assert.equal(response.status, 200, `Unexpected upstream status for ${name}`);
  if (destination) return spoolAsset(response.body, destination, limit, signal);
  const chunks = [];
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.length;
    assert.ok(size <= limit, `Oversized upstream ${name}`);
    chunks.push(bytes);
  }
  assert.ok(size > 0, `Empty upstream ${name}`);
  return Buffer.concat(chunks, size);
}

export async function captureRendition(read, level, expectedTarget, { firstSequence, snapshotSegments }, signal, spool) {
  const text = (await read("stream.m3u8", 65_536))?.toString();
  if (!text) return null;
  assert.doesNotMatch(text, /#EXT-X-(?:ENDLIST|PART|SKIP|START|KEY|BYTERANGE|PRELOAD-HINT|RENDITION-REPORT|SERVER-CONTROL)\b/u);
  const playlistPath = `/media/${level.name}/index.m3u8`;
  const { records } = parseHlsMedia(text, playlistPath, 0);
  const durations = [...text.matchAll(/^#EXTINF:(\d+(?:\.\d+)?),[^\r\n]*\r?$/gmu)].map(match => Number(match[1]));
  assert.equal(records.length, durations.length, "Ambiguous segment duration geometry");
  const captured = spool?.segments.length ?? 0, nextSequence = firstSequence + captured;
  const first = records.findIndex(record => record.sequence === nextSequence);
  if (first < 0 || (!spool && records.length - first < snapshotSegments)) {
    if (spool) assert.ok(nextSequence > records.at(-1).sequence, `The ${level.name} publication passed uncaptured sequence ${nextSequence}`);
    return null;
  }
  const sourceTargetDuration = Number(/^#EXT-X-TARGETDURATION:(\d+)\r?$/mu.exec(text)?.[1]);
  assert.equal(sourceTargetDuration, expectedTarget, "Unexpected packager target duration");
  const selected = records.slice(first, first + snapshotSegments - captured);
  const asset = path => {
    const name = path.slice(playlistPath.length - "index.m3u8".length);
    assert.ok(path === `/media/${level.name}/${name}` && filePattern.test(name), "Unexpected publication asset path");
    return name;
  };
  const initFile = asset(selected[0].map?.path ?? "");
  assert.match(initFile, /_init\d*\.mp4$/u);
  if (spool?.initFile !== undefined) assert.equal(initFile, spool.initFile, "The published initialisation changed during capture");
  const init = spool?.init ?? await read(initFile, MiB, spool && join(spool.directory, initFile));
  assert.ok(init, "The rendition playlist references a missing initialisation");
  if (spool) Object.assign(spool, { init, initFile });
  const segments = spool?.segments ?? [];
  for (const [index, record] of selected.entries()) {
    signal.throwIfAborted();
    const duration = durations[first + index];
    assert.ok(record.sequence === nextSequence + index && record.discontinuity === 0 && record.part === null &&
      record.rangeStart === null && record.rangeEnd === null && !record.encryption && asset(record.map?.path ?? "") === initFile &&
      Math.abs(duration - segmentSeconds) < 0.08, "Unexpected fragment timeline or geometry");
    const name = asset(record.path);
    assert.match(name, /_seg\d+\.mp4$/u);
    const data = await read(name, level.width === 3840 ? 8 * MiB : 4 * MiB, spool && join(spool.directory, name));
    assert.ok(data, "The rendition playlist references a missing fragment");
    segments.push({ name, ...(spool ? { file: data } : { bytes: data }), duration, sequence: record.sequence });
  }
  if (segments.length < snapshotSegments) return null;
  assert.equal(new Set(segments.map(segment => segment.name)).size, segments.length);
  return { input: level, init, initFile, segments, sourceTargetDuration, ...(spool && { directory: spool.directory }) };
}

async function capture(packager, tools, inputs, scratch, snapshot, signal, spoolDirectory, observePublication) {
  const processes = [], publication = new Map();
  const env = { PATH: process.env.PATH, TMPDIR: scratch };
  const retainedSegments = String(spoolDirectory ? movingWindowSegments : Math.max(24, snapshot.snapshotSegments + 1));
  const spools = new Map();
  if (spoolDirectory) {
    await mkdir(spoolDirectory);
    for (const input of inputs) {
      const directory = join(spoolDirectory, input.name);
      await mkdir(directory);
      spools.set(input, { directory, segments: [] });
    }
  }
  const start = (program, args, options) => processes.push(child(program, args, options));
  try {
    if (packager === "sapflow") {
      const [httpPort, rtmpPort] = await loopbackPorts();
      const address = `127.0.0.1:${rtmpPort}`;
      const options = { ...env, SAPFLOW_HTTP_ADDR: `127.0.0.1:${httpPort}`, SAPFLOW_RTMP_ADDR: address,
        SAPFLOW_SRT_ADDR: "127.0.0.1:0", SAPFLOW_OPEN_PUBLISH: "1", SAPFLOW_MAX_PUBLISHERS: "2",
        SAPFLOW_HTTP_THREADS: "1", SAPFLOW_HLS_MODE: "whole", SAPFLOW_SEGMENT_COUNT: retainedSegments };
      start(tools.sapflow.path, [], options);
      await waitForSapflow(processes[0], [httpPort, rtmpPort], signal);
      for (const input of inputs) {
        const stream = `event-live-boundary-${input.name}`, upstream = new URL(`http://127.0.0.1:${httpPort}/live/${stream}/`);
        publication.set(input, (name, limit, destination) => httpRead(upstream, name, limit, signal, destination));
        start(tools["rtmp-publish"].path, [address, "live", stream, input.path], options);
      }
    } else {
      for (const input of inputs) {
        const directory = join(scratch, `ffmpeg-${input.name}`);
        await mkdir(directory);
        publication.set(input, (name, limit, destination) => localRead(join(directory, name), limit, destination, signal));
        start(tools.ffmpeg.path, ["-nostdin", "-hide_banner", "-loglevel", "error", "-readrate", "1", "-copyts", "-i", input.path,
          "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "hls", "-hls_time", String(segmentSeconds),
          "-hls_segment_type", "fmp4", "-hls_list_size", retainedSegments, "-start_number", String(packagerFirstSequence),
          "-hls_fmp4_init_filename", "000000000000_init.mp4", "-hls_flags",
          "independent_segments+temp_file+omit_endlist" + (spoolDirectory ? "+delete_segments" : ""),
          "-hls_segment_filename", join(directory, "000000000000_seg%d.mp4"), join(directory, "stream.m3u8")], env);
      }
    }
    const deadline = performance.now() + 10_000 +
      1000 * segmentSeconds * (snapshot.firstSequence - packagerFirstSequence + snapshot.snapshotSegments);
    const output = new Map();
    while (output.size < inputs.length) {
      signal.throwIfAborted();
      for (const [index, process] of processes.entries()) process.check(Boolean(spoolDirectory) && (packager === "ffmpeg" || index > 0));
      for (const [input, read] of publication) {
        if (output.has(input)) continue;
        // Sapflow adds one second of target duration headroom to the initial GOP.
        const rendition = await captureRendition(read, input, packager === "sapflow" ? 3 : 2, snapshot, signal, spools.get(input));
        if (rendition) output.set(input, rendition);
      }
      await observePublication?.update(spools);
      assert.ok(performance.now() < deadline, `${packager} did not publish the bounded aligned window`);
      if (output.size < inputs.length) await pause(130, undefined, { signal });
    }
    return { renditions: inputs.map(input => output.get(input)), playback: await observePublication?.finish() };
  } finally {
    await Promise.all(processes.reverse().map(process => process.close()));
  }
}

async function readSpooledAsset(directory, name, { size, sha256 }, signal) {
  const path = join(directory, name);
  await checkedFile(path, size, { size });
  const bytes = await readFile(path, { signal });
  assert.ok(bytes.length === size && hash(bytes) === sha256, "Spooled publication asset changed after capture");
  return bytes;
}

function aacStreamMetadata(stream) {
  return { index: stream?.index ?? null, id: stream?.id ?? null, codec: stream?.codec_name ?? null,
    profile: stream?.profile ?? null, sampleRate: stream?.sample_rate ?? null, channels: stream?.channels ?? null,
    timeBase: stream?.time_base ?? null, extradataSha256: stream?.extradata_hash ?? null };
}

function aacPacketMetadata(packet, index) {
  return { index, dts: packet?.dts ?? null, pts: packet?.pts ?? null, duration: packet?.duration ?? null,
    position: packet?.pos ?? null, flags: packet?.flags ?? null, sha256: packet?.data_hash ?? null };
}

function aacTimeBase(stream) {
  return Number(/^1\/(\d{1,7})$/u.exec(stream?.time_base)?.[1]);
}

function rawAacMatches(packet, sample) {
  return packet.dts === sample.dts && packet.pts === sample.pts &&
    Number(packet.size) === sample.size && packet.data_hash === `SHA256:${sample.sha256}`;
}

function aacTrack({ stream, packets, raw }, sequence, location) {
  Object.assign(location, { sequence, packetIndex: null, sourceIndex: null });
  assert.ok(stream?.codec_name === "aac" && stream.profile === "LC" && stream.sample_rate === "48000" &&
    (stream.channels === 1 || stream.channels === 2), "Expected one 48 kHz AAC-LC track");
  const timeBase = aacTimeBase(stream);
  assert.ok(timeBase > 0, "Invalid AAC time base");
  if (raw) {
    assert.ok(!raw.error, raw.error);
    assert.ok(raw.trackId === Number(stream.id) && raw.timeScale === timeBase,
      "The AAC track identifier or timescale differs from the fMP4 sample table");
    assert.equal(packets.length, raw.samples.length, "AAC access-unit count differs between the fMP4 sample table and the demuxer");
  }
  const extradataSha256 = packetHash({ data_hash: stream.extradata_hash });
  return {
    config: { profile: stream.profile, sampleRate: Number(stream.sample_rate), channels: stream.channels,
      timeBase: stream.time_base, extradataSha256 },
    packets: packets.map((packet, packetIndex) => {
      location.packetIndex = packetIndex;
      const { dts, pts } = packet;
      const sample = raw?.samples[packetIndex];
      if (sample) assert.ok(rawAacMatches(packet, sample), "Demuxed AAC payload or timestamps differ from the fMP4 sample");
      const duration = sample?.duration ?? packet.duration;
      assert.ok(Number.isSafeInteger(dts) && Number.isSafeInteger(pts) && Number.isSafeInteger(duration) &&
        duration > 0 && typeof packet.flags === "string",
        "Invalid AAC packet timestamps or duration");
      const skip = (packet.side_data_list ?? []).filter(row => row.side_data_type === "Skip Samples");
      assert.ok(skip.length <= 1 && skip.every(row => [row.skip_samples, row.discard_padding]
        .every(count => Number.isSafeInteger(count) && count >= 0)), "Invalid AAC trim metadata");
      return { sequence, packetIndex, dtsSeconds: dts / timeBase, ptsSeconds: pts / timeBase, durationSeconds: duration / timeBase,
        sha256: packetHash(packet), discard: packet.flags.includes("D"),
        skipSamples: skip[0]?.skip_samples ?? 0, discardPadding: skip[0]?.discard_padding ?? 0 };
    }),
  };
}

function aacWindow(input, segments) {
  const firstGop = segments[0].sequence - packagerFirstSequence;
  const finalGop = segments.at(-1).sequence - packagerFirstSequence;
  const windowStart = input.keyframes[firstGop].dtsSeconds;
  const windowEnd = input.keyframes[finalGop + 1].dtsSeconds;
  return { windowStart, windowEnd, videoOffsetSeconds: segments[0].videoDtsSeconds - windowStart };
}

export function verifyPackagedAudio(input, segments, location = {}) {
  const source = aacTrack(input.audio, null, location);
  const { windowStart, windowEnd, videoOffsetSeconds } = aacWindow(input, segments);
  const media = segments.map(({ sequence, audio }) => ({ sequence, ...aacTrack(audio, sequence, location) }));
  const config = media[0].config;
  Object.assign(location, { sequence: media[0].sequence, packetIndex: null, sourceIndex: null });
  assert.ok(config.channels === source.config.channels, "Packaged AAC channel count differs from the shared input");
  const packets = media.flatMap(segment => {
    location.sequence = segment.sequence;
    assert.deepEqual(segment.config, config, `AAC configuration changed at sequence ${segment.sequence}`);
    assert.ok(segment.packets.length > 0, `No AAC in sequence ${segment.sequence}`);
    return segment.packets;
  });
  Object.assign(location, { sequence: null, packetIndex: null });
  const invalidSourceIndex = source.packets.findIndex((row, index, all) => row.ptsSeconds !== row.dtsSeconds || (index !== 0 &&
    Math.abs(row.dtsSeconds - all[index - 1].dtsSeconds - aacAccessUnitSeconds) > audioClockToleranceSeconds));
  location.packetIndex = invalidSourceIndex < 0 ? null : invalidSourceIndex;
  assert.equal(invalidSourceIndex, -1,
  "The source AAC access units must form a regular, unambiguous clock");
  const interiorStart = source.packets.findIndex(row => row.dtsSeconds >= windowStart);
  const afterWindow = source.packets.findIndex(row => row.dtsSeconds >= windowEnd);
  assert.ok(interiorStart >= 0 && afterWindow > interiorStart, "Source AAC does not cover the video window");
  // One access unit can straddle the terminal keyframe when packaging stops with a new live GOP.
  // Its successor's FLV timestamp identifies the edge independently of demuxed AAC duration metadata.
  const interiorEnd = afterWindow - Number(source.packets[afterWindow].dtsSeconds > windowEnd);
  const first = packets[0];
  const firstSourceIndex = source.packets.findIndex(row => row.sha256 === first.sha256 &&
    Math.abs(first.dtsSeconds - videoOffsetSeconds - row.dtsSeconds) <= audioClockToleranceSeconds);
  const endSourceIndex = firstSourceIndex + packets.length;
  Object.assign(location, { sequence: first.sequence, packetIndex: first.packetIndex, sourceIndex: firstSourceIndex });
  assert.ok(firstSourceIndex >= 0 && firstSourceIndex <= interiorStart && endSourceIndex >= interiorEnd &&
    endSourceIndex <= afterWindow, "Packaged AAC is missing interior access units or extends beyond the capture boundary");

  let maxClockErrorSeconds = 0, maxAdjacentDurationErrorSeconds = 0;
  const trim = [];
  for (const [index, packet] of packets.entries()) {
    const sourceIndex = firstSourceIndex + index;
    Object.assign(location, { sequence: packet.sequence, packetIndex: packet.packetIndex, sourceIndex });
    const expected = source.packets[sourceIndex];
    assert.equal(packet.sha256, expected.sha256, `Changed, missing or reordered AAC access unit at source index ${sourceIndex}`);
    const error = Math.max(Math.abs(packet.dtsSeconds - videoOffsetSeconds - expected.dtsSeconds),
      Math.abs(packet.ptsSeconds - videoOffsetSeconds - expected.ptsSeconds));
    assert.ok(error <= audioClockToleranceSeconds, `Packaged AAC clock differs at source index ${sourceIndex} by ${error}s`);
    maxClockErrorSeconds = Math.max(maxClockErrorSeconds, error);
    const next = packets[index + 1];
    if (next) {
      const gap = Math.abs(next.dtsSeconds - packet.dtsSeconds - packet.durationSeconds);
      assert.ok(gap <= audioClockToleranceSeconds, `Packaged AAC gap or overlap at source index ${sourceIndex} is ${gap}s`);
      maxAdjacentDurationErrorSeconds = Math.max(maxAdjacentDurationErrorSeconds, gap);
    }
    if (packet.discard || packet.skipSamples || packet.discardPadding) {
      assert.ok(sourceIndex < interiorStart || sourceIndex >= interiorEnd, `Packaged AAC trim affects interior source index ${sourceIndex}`);
      trim.push({ sourceIndex, discard: packet.discard, skipSamples: packet.skipSamples, discardPadding: packet.discardPadding });
    }
  }
  const last = packets.at(-1);
  const expectedLastStart = source.packets[endSourceIndex - 1].dtsSeconds;
  const expectedLastEnd = source.packets[endSourceIndex].dtsSeconds;
  assert.ok(last.durationSeconds >= Math.min(expectedLastEnd, windowEnd) - expectedLastStart - audioClockToleranceSeconds &&
    last.durationSeconds <= expectedLastEnd - expectedLastStart + audioClockToleranceSeconds,
  "Packaged AAC last access unit does not cover its expected in-window duration");
  let nextSourceIndex = firstSourceIndex;
  const splits = media.map(({ sequence, packets }) => {
    const row = { sequence, firstSourceIndex: nextSourceIndex, accessUnits: packets.length };
    nextSourceIndex += packets.length;
    return row;
  });
  const common = source.packets.slice(interiorStart, interiorEnd);
  return { ok: true, config, sourceConfig: source.config, sourceAccessUnits: source.packets.length, videoOffsetSeconds,
    firstSourceIndex, endSourceIndex, accessUnits: packets.length,
    interior: { firstSourceIndex: interiorStart, endSourceIndex: interiorEnd, accessUnits: common.length,
      sha256: hash(common.map(row => row.sha256).join("\n")) },
    edges: {
      preKeyAccessUnits: interiorStart, omittedPreKeyAccessUnits: firstSourceIndex,
      terminalStraddlingAccessUnits: afterWindow - interiorEnd, omittedTerminalStraddlingAccessUnits: afterWindow - endSourceIndex,
      afterWindowAccessUnits: source.packets.length - afterWindow, lastSampleDurationSeconds: last.durationSeconds,
      trim,
    },
    maxClockErrorSeconds, maxAdjacentDurationErrorSeconds, splits,
  };
}

function inspectAacFailure(input, segments, location) {
  const { windowStart, windowEnd, videoOffsetSeconds } = aacWindow(input, segments);
  const sourceTimeBase = aacTimeBase(input.audio.stream);
  const sourcePackets = input.audio.packets;
  const indexByHash = new Map();
  for (const [index, packet] of sourcePackets.entries()) {
    const matches = indexByHash.get(packet.data_hash) ?? [];
    matches.push(index);
    indexByHash.set(packet.data_hash, matches);
  }
  const firstAtOrAfter = at => sourcePackets.findIndex(row => Number.isSafeInteger(row.dts) && row.dts / sourceTimeBase >= at);
  const interiorStart = firstAtOrAfter(windowStart), afterWindow = firstAtOrAfter(windowEnd);
  const interiorEnd = afterWindow < 0 ? null : afterWindow - Number(sourcePackets[afterWindow].dts / sourceTimeBase > windowEnd);
  const intro = Array.from(new Set([0, interiorStart - 1, interiorStart, interiorStart + 1, afterWindow - 2, afterWindow - 1, afterWindow]))
    .filter(index => index >= 0 && index < sourcePackets.length);
  let first, last, firstMatch, lastMatch, matchedAccessUnits = 0;
  const durations = { reportedPositive: 0, missing: 0, zero: 0, invalid: 0, nextDtsInferenceAvailable: 0 };
  const durationExamples = {};
  const streams = new Map();
  for (const [segmentIndex, { sequence, audio }] of segments.entries()) {
    const stream = aacStreamMetadata(audio.stream);
    const key = JSON.stringify(stream);
    const summary = streams.get(key) ?? { stream, firstSequence: sequence, fragments: 0 };
    summary.fragments++;
    streams.set(key, summary);
    const timeBase = aacTimeBase(audio.stream);
    for (const [packetIndex, packet] of audio.packets.entries()) {
      const summary = { sequence, ...aacPacketMetadata(packet, packetIndex) };
      first ??= summary;
      last = summary;
      const duration = packet.duration;
      const kind = duration == null ? "missing" : duration === 0 ? "zero" :
        Number.isSafeInteger(duration) && duration > 0 ? "reportedPositive" : "invalid";
      durations[kind]++;
      if (kind !== "reportedPositive") {
        const nextSegment = segments[segmentIndex + 1];
        const next = audio.packets[packetIndex + 1] ?? (aacTimeBase(nextSegment?.audio.stream) === timeBase
          ? nextSegment.audio.packets[0] : undefined);
        const nextDtsDeltaSeconds = Number.isSafeInteger(packet.dts) && Number.isSafeInteger(next?.dts) && timeBase > 0
          ? (next.dts - packet.dts) / timeBase : null;
        if (nextDtsDeltaSeconds !== null) durations.nextDtsInferenceAvailable++;
        durationExamples[kind] ??= { ...summary, nextDtsDeltaSeconds };
      }
      const matches = indexByHash.get(packet.data_hash);
      const sourceIndex = matches?.find(index => {
        const source = sourcePackets[index];
        return [source.dts, source.pts, packet.dts, packet.pts].every(Number.isSafeInteger) &&
          Math.abs(source.dts / sourceTimeBase + videoOffsetSeconds - packet.dts / timeBase) <= audioClockToleranceSeconds &&
          Math.abs(source.pts / sourceTimeBase + videoOffsetSeconds - packet.pts / timeBase) <= audioClockToleranceSeconds;
      });
      if (sourceIndex !== undefined) {
        const match = { ...summary, sourceIndex };
        firstMatch ??= match;
        lastMatch = match;
        matchedAccessUnits++;
      }
    }
  }
  const failedSegment = segments.find(segment => segment.sequence === location.sequence);
  const failedTrack = location.sequence === null ? input.audio : failedSegment?.audio;
  return { windowStartSeconds: windowStart, windowEndSeconds: windowEnd, videoOffsetSeconds, sourceAccessUnits: sourcePackets.length,
    interiorStart, interiorEnd, afterWindow, firstVideoPacketPosition: input.firstVideoPacketPosition ?? null,
    sourceStream: aacStreamMetadata(input.audio.stream),
    sourceEdges: intro.map(index => aacPacketMetadata(sourcePackets[index], index)),
    streams: [...streams.values()].slice(0, 4), streamVariants: streams.size,
    first: first ?? null, last: last ?? null, firstMatch: firstMatch ?? null, lastMatch: lastMatch ?? null,
    matchedAccessUnits, durations, durationExamples,
    failure: { ...location, stream: aacStreamMetadata(failedTrack?.stream),
      audioTrackCandidates: failedTrack?.tracks?.map(aacStreamMetadata),
      expectedSourcePacket: Number.isSafeInteger(location.sourceIndex) && location.sourceIndex >= 0 && location.sourceIndex < sourcePackets.length
        ? aacPacketMetadata(sourcePackets[location.sourceIndex], location.sourceIndex) : null,
      packet: failedTrack && location.packetIndex !== null
        ? aacPacketMetadata(failedTrack.packets[location.packetIndex], location.packetIndex) : null },
  };
}

function summariseAacSampleTable(segments) {
  const measured = segments.filter(segment => segment.audio.raw);
  if (measured.length === 0) return undefined;
  let first, last, rawAccessUnits = 0, matchingDemuxAccessUnits = 0, missingDemuxDurations = 0, differentDemuxDurations = 0;
  const errors = [];
  for (const { sequence, audio: { raw, packets } } of measured) {
    if (raw.error) {
      if (errors.length < 4) errors.push({ sequence, error: raw.error });
      continue;
    }
    first ??= { sequence, trackId: raw.trackId, timeScale: raw.timeScale, ...raw.samples[0] };
    last = { sequence, trackId: raw.trackId, timeScale: raw.timeScale, ...raw.samples.at(-1) };
    rawAccessUnits += raw.samples.length;
    for (const [index, sample] of raw.samples.entries()) {
      const packet = packets[index];
      if (!packet || !rawAacMatches(packet, sample)) continue;
      matchingDemuxAccessUnits++;
      if (packet.duration == null) missingDemuxDurations++;
      else if (packet.duration !== sample.duration) differentDemuxDurations++;
    }
  }
  return { fragments: measured.length, rawAccessUnits, matchingDemuxAccessUnits, missingDemuxDurations,
    differentDemuxDurations, first, last, errors };
}

export function packagedAudioResult(input, segments) {
  const location = {};
  const sampleTable = summariseAacSampleTable(segments);
  try {
    return { ...verifyPackagedAudio(input, segments, location), ...(sampleTable && { sampleTable }) };
  } catch (error) {
    if (error.code !== "ERR_ASSERTION") throw error;
    return { ok: false, error: error.message, evidence: inspectAacFailure(input, segments, location),
      ...(sampleTable && { sampleTable }) };
  }
}

function readAacTable(read) {
  try {
    return read();
  } catch (error) {
    if (error.code !== "ERR_ASSERTION") throw error;
    return { error: error.message };
  }
}

function probeSegment(probe, initialisation, bytes, verifyAudio) {
  const fields = "packet=flags,dts_time,pts_time,data_hash" + (verifyAudio
    ? `,stream_index,size,${audioPacketEntries}${audioSideDataEntries}:stream=index,id,codec_type,codec_name,sample_rate,${audioStreamEntries}` : "");
  const stdout = execFileSync(probe, ["-v", "error", ...(verifyAudio ? ["-probesize", String(9 * MiB), "-show_streams"] : ["-select_streams", "v:0"]),
    "-show_packets", "-show_data_hash", "sha256", "-show_entries", fields, "-of", "json", "pipe:0"],
  { input: Buffer.concat([initialisation, bytes]), encoding: "utf8", timeout: 5000, maxBuffer: MiB });
  return JSON.parse(stdout);
}

function verifyVideoSegment(input, segment, packets, epoch, elapsed) {
  const first = packets?.[0];
  assert.ok(first?.flags.includes("K"), "A packaged fragment must start on a video key packet");
  assert.equal(packets.length, framesPerSegment, "A packaged fragment must cover one complete source GOP");
  const keyframeSha256 = packetHash(first);
  const gop = segment.sequence - packagerFirstSequence;
  assert.equal(keyframeSha256, input.keyframes[gop].sha256,
    `Packaged ${input.name} sequence ${segment.sequence} does not contain the expected source key packet`);
  segment.keyframeSha256 = keyframeSha256;
  const at = Number(first.dts_time);
  if (input.videoHashes) {
    epoch ??= at;
    assert.deepEqual(packets.map(packetHash), input.videoHashes.slice(gop * framesPerSegment, (gop + 1) * framesPerSegment),
      `Changed video payload in ${input.name} sequence ${segment.sequence}`);
    assert.ok(Math.abs(at - epoch - gop * segmentSeconds) <= 0.002 &&
      (elapsed === undefined || Math.abs(at - epoch - elapsed) <= 1 / frameRate) &&
      packets.every((packet, index) => packet.pts_time === packet.dts_time &&
        Math.abs(Number(packet.dts_time) - at - index / frameRate) <= 0.002), "Packaged video clock differs from the shared input");
    segment.firstVideoDtsSeconds = at;
  }
  return at;
}

async function verifyLiveVideo(probe, { input, directory, init, initFile, segment, epoch, signal }) {
  const [initialisation, bytes] = await Promise.all([
    readSpooledAsset(directory, initFile, init, signal),
    readSpooledAsset(directory, segment.name, segment.file, signal),
  ]);
  return verifyVideoSegment(input, segment, probeSegment(probe, initialisation, bytes, false).packets, epoch);
}

async function verifySegments(arm, probe, signal, verifyAudio) {
  const audioResults = [];
  for (const { input, init, initFile, segments, directory } of arm) {
    const initialisation = directory ? await readSpooledAsset(directory, initFile, init, signal) : init;
    const audioSegments = verifyAudio ? [] : null;
    const rawTrack = verifyAudio ? readAacTable(() => readPackagedAacTrack(initialisation)) : null;
    let elapsed = 0, epoch;
    for (const segment of segments) {
      signal.throwIfAborted();
      const bytes = directory ? await readSpooledAsset(directory, segment.name, segment.file, signal) : segment.bytes;
      const result = probeSegment(probe, initialisation, bytes, verifyAudio);
      const video = verifyAudio ? result.streams?.filter(stream => stream.codec_type === "video") : null;
      const packets = video ? result.packets.filter(packet => packet.stream_index === video[0]?.index) : result.packets;
      const videoDtsSeconds = verifyVideoSegment(input, segment, packets, epoch, elapsed);
      epoch ??= videoDtsSeconds;
      elapsed += segment.duration;
      if (audioSegments) {
        const tracks = result.streams?.filter(stream => stream.codec_type === "audio");
        const stream = tracks?.length === 1 ? tracks[0] : null;
        const raw = rawTrack.error ? rawTrack : readAacTable(() => ({
          trackId: rawTrack.trackId, timeScale: rawTrack.timeScale, samples: readPackagedAacSamples(bytes, rawTrack),
        }));
        audioSegments.push({ sequence: segment.sequence, videoDtsSeconds,
          audio: { stream, tracks, raw, packets: result.packets.filter(packet => packet.stream_index === stream?.index) } });
      }
    }
    if (audioSegments) {
      audioResults.push({ name: input.name, ...packagedAudioResult(input, audioSegments) });
    }
  }
  return audioResults;
}

function pairedPackagedAudio(inputs, arms, tools, snapshot) {
  const byRendition = inputs.map(({ name, audioSha256, sha256 }, index) => {
    const sapflow = arms.sapflow[index], ffmpeg = arms.ffmpeg[index];
    const ok = sapflow.ok && ffmpeg.ok && JSON.stringify(sapflow.interior) === JSON.stringify(ffmpeg.interior);
    return { name, ok, sourceSha256: sha256, sourceAudioSha256: audioSha256,
      ...(ok && {
        commonInterior: sapflow.interior,
        differentInteriorSegmentStarts: sapflow.splits.slice(1).flatMap(({ sequence, firstSourceIndex }, i) => {
          const stock = ffmpeg.splits[i + 1].firstSourceIndex;
          return firstSourceIndex === stock ? [] : [{ sequence, sapflowFirstSourceIndex: firstSourceIndex, ffmpegFirstSourceIndex: stock }];
        }),
      }),
    };
  });
  return { version: 1, ok: byRendition.every(row => row.ok), ...snapshot,
    scope: "Complete captured fMP4 fragments on a shared video epoch. Each AAC sample table supplies raw duration and agrees with the demuxed payloads and clocks. FLV cannot identify encoder priming.",
    audioClockToleranceSeconds, tools: Object.fromEntries(Object.entries(tools).map(([name, { path: _path, ...identity }]) => [name, identity])),
    byRendition, arms,
  };
}

// Preserve the complete segment boundaries, with no origin wall clock or end tag.
function mediaPlaylist(initFile, segments, firstSequence) {
  return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-TARGETDURATION:${segmentSeconds}`, `#EXT-X-MEDIA-SEQUENCE:${firstSequence}`, "#EXT-X-DISCONTINUITY-SEQUENCE:0",
    `#EXT-X-MAP:URI="${initFile}"`, ...segments.flatMap(({ duration, name }) => [`#EXTINF:${duration.toFixed(6)},`, name]), ""].join("\n");
}

async function writeSnapshot(directory, arm, firstSequence, liveAudience) {
  if (!arm[0].directory) await mkdir(directory);
  const result = [];
  for (const { input, init, initFile, segments, sourceTargetDuration, directory: spooledDirectory } of arm) {
    const rendition = join(directory, input.name);
    if (spooledDirectory) assert.equal(spooledDirectory, rendition);
    else {
      await mkdir(rendition);
      await writeFile(join(rendition, initFile), init);
      for (const { name, bytes } of segments) await writeFile(join(rendition, name), bytes);
    }
    const playlist = mediaPlaylist(initFile, segments, firstSequence);
    await writeFile(join(rendition, "index.m3u8"), playlist);
    result.push({ name: input.name, sourceTargetDuration, playlistSha256: hash(playlist), initSha256: spooledDirectory ? init.sha256 : hash(init),
      ...((liveAudience || input.name === "uhd") && { initFile }),
      ...(liveAudience && { initBytes: spooledDirectory ? init.size : init.length }),
      segments: segments.map(({ name, bytes, file, duration, sequence, keyframeSha256, firstVideoDtsSeconds }) =>
        ({ name, sequence, duration, bytes: file?.size ?? bytes.length, sha256: file?.sha256 ?? hash(bytes), keyframeSha256,
          ...(liveAudience && { firstVideoDtsSeconds }) })) });
  }
  return result;
}

function masterPlaylist(inputs, publications) {
  return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS", ...inputs.flatMap((input, index) => {
    const bandwidth = Math.ceil(Math.max(...packagers.flatMap(packager => publications[packager][index].segments.map(
      segment => segment.bytes * 8 / segment.duration))));
    return [`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${input.width}x${input.height},FRAME-RATE=${frameRate}`,
      `${input.name}/index.m3u8`];
  }), ""].join("\n");
}

export function fixtureDigest(masterSha256, renditions) {
  return hash(JSON.stringify([[masterName, masterSha256], ...renditions.flatMap(({ name, playlistSha256, initFile, initSha256, segments }) => [
    [`${name}/index.m3u8`, playlistSha256], [`${name}/${initFile}`, initSha256],
    ...segments.map(segment => [`${name}/${segment.name}`, segment.sha256]),
  ])]));
}

function verifyAudiencePublication({ inputs, publications, sourceSeconds, firstSequence, snapshotSegments }) {
  assert.deepEqual({ firstSequence, snapshotSegments }, audienceSnapshot(sourceSeconds), "Invalid live-audience capture window");
  for (const [level, expected] of audienceLevels.entries()) {
    const input = inputs[level];
    assert.ok(input?.name === expected.name && input.width === expected.width && input.height === expected.height &&
      sha256Pattern.test(input.sha256) && sha256Pattern.test(input.audioSha256) && input.keyframes?.length === sourceSeconds / segmentSeconds,
    "The audience fixture requires the shared 720p/2160p inputs");
    for (const [index, frame] of input.keyframes.entries()) {
      assert.ok(sha256Pattern.test(frame.sha256) &&
        Math.abs(frame.dtsSeconds - input.keyframes[0].dtsSeconds - index * segmentSeconds) <= 0.001, "Invalid source GOP evidence");
    }
  }
  assert.equal(inputs[0].audioSha256, inputs[1].audioSha256, "The audience inputs have different encoded AAC");
  assert.deepEqual(inputs[0].keyframes.map(frame => frame.dtsSeconds), inputs[1].keyframes.map(frame => frame.dtsSeconds));
  const epochs = [];
  for (const packager of packagers) {
    const renditions = publications[packager];
    assert.equal(renditions?.length, audienceLevels.length, "The packager requires two renditions");
    for (const [level, { name, width }] of audienceLevels.entries()) {
      const row = renditions[level];
      assert.ok(row?.name === name && row.sourceTargetDuration === (packager === "sapflow" ? 3 : 2) &&
        filePattern.test(row.initFile) && /_init\d*\.mp4$/u.test(row.initFile) &&
        Number.isSafeInteger(row.initBytes) && row.initBytes > 0 && row.initBytes <= MiB &&
        sha256Pattern.test(row.initSha256) && sha256Pattern.test(row.playlistSha256) && row.segments?.length === snapshotSegments,
      `Invalid ${packager} ${name} rendition ledger`);
      assert.equal(new Set(row.segments.map(segment => segment.name)).size, row.segments.length, "Ambiguous fragment names");
      const epoch = row.segments[0].firstVideoDtsSeconds;
      assert.ok(Number.isFinite(epoch) && epoch >= 0 && epoch < 0.1, "Invalid first packaged video clock");
      epochs.push(epoch);
      let elapsed = 0;
      for (const [index, segment] of row.segments.entries()) {
        assert.ok(segment.sequence === firstSequence + index && filePattern.test(segment.name) && /_seg\d+\.mp4$/u.test(segment.name) &&
          Number.isSafeInteger(segment.bytes) && segment.bytes > 0 && segment.bytes <= (width === 3840 ? 8 : 4) * MiB &&
          sha256Pattern.test(segment.sha256) && segment.keyframeSha256 === inputs[level].keyframes[index].sha256 &&
          Math.abs(segment.duration - segmentSeconds) < 0.08 && Math.abs(segment.firstVideoDtsSeconds - epoch - index * segmentSeconds) <= 0.002 &&
          Math.abs(segment.firstVideoDtsSeconds - epoch - elapsed) <= 1 / frameRate, `Invalid ${packager} ${name} sequence ${index}`);
        elapsed += segment.duration;
      }
    }
  }
  assert.ok(Math.max(...epochs) - Math.min(...epochs) <= 1 / frameRate, "The packagers start on different media clocks");
}

async function checkedFile(path, limit, { size, digest, signal } = {}) {
  const info = await lstat(path);
  assert.ok(info.isFile() && info.size > 0 && info.size <= limit && (size === undefined || info.size === size),
    "The fixture file is missing or outside its declared byte bounds");
  if (digest !== undefined) assert.equal(await fileHash(path, signal), digest, "The fixture file SHA-256 changed");
}

export async function loadLiveAudiencePackagerFixture(fixtureJsonPath, packager, { signal } = {}) {
  assert.ok(packagers.includes(packager), "Unknown live-audience packager");
  signal?.throwIfAborted();
  const file = resolve(fixtureJsonPath);
  await checkedFile(file, MiB);
  const publication = JSON.parse(await readFile(file, { encoding: "utf8", signal }));
  const { inputs, publications, tools, masterSha256, fixtureSha256ByPackager } = publication;
  assert.ok(publication.version === 1 && publication.profile === "adaptive-audience" &&
    publication.segmentSeconds === segmentSeconds && publication.frameRate === frameRate &&
    inputs?.length === audienceLevels.length && ["sapflow", "rtmp-publish", "ffmpeg", "ffprobe"].every(name => sha256Pattern.test(tools?.[name]?.sha256)) &&
    typeof tools?.ffmpeg?.version === "string" && tools.ffmpeg.version.startsWith("ffmpeg version "), "Invalid live-audience fixture manifest");
  verifyAudiencePublication(publication);
  const master = masterPlaylist(inputs, publications);
  assert.equal(hash(master), masterSha256, "The ladder differs from the published master");
  const variants = parseHlsMaster(master, "/media/" + masterName).variants;
  assert.ok(variants[0].bandwidth < variants[1].bandwidth, "The master requires an ascending bitrate ladder");
  const sha256 = fixtureDigest(masterSha256, publications[packager]);
  assert.equal(sha256, fixtureSha256ByPackager?.[packager], "The declared packager fixture SHA-256 does not match its ledger");
  const directory = join(dirname(file), packager);
  assert.ok((await lstat(directory)).isDirectory(), "Invalid packager fixture directory");
  await checkedFile(join(directory, masterName), 65_536, { digest: masterSha256, signal });
  const objectIdsByPath = new Map(), objectIdsByFragment = new Map();
  const renditionPlaylists = [], renditions = [], objects = [];
  for (const [level, row] of publications[packager].entries()) {
    const { name, initFile, initBytes, initSha256, segments, playlistSha256 } = row;
    const levelDir = join(directory, name);
    assert.ok((await lstat(levelDir)).isDirectory(), "Invalid rendition fixture directory");
    assert.equal(hash(mediaPlaylist(initFile, segments, publication.firstSequence)), playlistSha256,
      "The live playlist digest differs from the segment ledger");
    await checkedFile(join(levelDir, "index.m3u8"), 65_536, { digest: playlistSha256, signal });
    await checkedFile(join(levelDir, initFile), MiB, { size: initBytes, digest: initSha256, signal });
    objectIdsByPath.set(`/media/${name}/${initFile}`, objects.length);
    objects.push([level, null, initBytes]);
    for (const segment of segments) {
      signal?.throwIfAborted();
      const { name: path, sequence, bytes, sha256: digest } = segment;
      await checkedFile(join(levelDir, path), (level === 1 ? 8 : 4) * MiB, { size: bytes, digest, signal });
      const id = objects.length;
      objectIdsByPath.set(`/media/${name}/${path}`, id);
      objectIdsByFragment.set(JSON.stringify([`/media/${name}/index.m3u8`, level, sequence]), id);
      objects.push([level, sequence, bytes]);
    }
    const sizes = segments.map(segment => segment.bytes);
    renditions.push({ ...audienceLevels[level], bandwidth: variants[level].bandwidth, segments: segments.length,
      minSegmentBytes: Math.min(...sizes), maxSegmentBytes: Math.max(...sizes) });
    renditionPlaylists.push({ name, init: initFile, segments: segments.map(({ name: path, sequence, duration }) => ({ path, sequence, duration })) });
  }
  const media = { kind: "live", container: "fmp4", durationSeconds: publication.snapshotSegments * segmentSeconds,
    segmentSeconds, frameRate, renditions, objects, sha256, encoder: tools.ffmpeg.version, encoderBinarySha256: tools.ffmpeg.sha256,
    packager, packagerBinarySha256: tools[packager].sha256 };
  return { directory, manifest: masterName, media, objectIdsByPath, objectIdsByFragment, renditionPlaylists,
    // The caller owns the prepared asset, which is reused across rooms.
    close: async () => {} };
}

async function main(signal) {
  const names = ["ffmpeg", "ffprobe", "sapflow", "rtmp-publish"];
  const { values } = parseArgs({ options: { ...Object.fromEntries([
    ...names, "output", "uhd-input", "input-sha256", "duration-seconds", "live-playback-chrome",
  ].map(name => [name, { type: "string" }])), "live-audience": { type: "boolean" }, "verify-packaged-audio": { type: "boolean" } } });
  assert.ok(values.output, "--output must name a new directory");
  const uhdInput = values["uhd-input"], liveAudience = values["live-audience"];
  const verifyAudio = values["verify-packaged-audio"];
  assert.ok(!verifyAudio || liveAudience, "--verify-packaged-audio requires --live-audience");
  assert.equal(Boolean(uhdInput), Boolean(values["input-sha256"]), "Supply --uhd-input and --input-sha256 together");
  assert.ok(!liveAudience || uhdInput, "--live-audience requires --uhd-input and --input-sha256");
  const duration = values["duration-seconds"];
  assert.ok(duration === undefined || liveAudience && (duration === "64" || duration === "320"),
    "--duration-seconds expects 64 or 320 with --live-audience");
  const sourceSeconds = duration === undefined ? audienceSeconds : Number(duration);
  const sustainedAudience = liveAudience && sourceSeconds === sustainedAudienceSeconds;
  const observeLive = values["live-playback-chrome"] !== undefined;
  assert.ok(!observeLive || liveAudience && !sustainedAudience, "--live-playback-chrome requires the 64-second live-audience fixture");
  const snapshot = liveAudience ? audienceSnapshot(sourceSeconds) : uhdInput ? uhdSnapshot : adaptiveSnapshot;
  const { firstSequence, snapshotSegments } = snapshot;
  if (observeLive) names.push("live-playback-chrome");
  const tools = Object.fromEntries(await Promise.all(names.map(async name => [name, await identify(name, values[name], signal)])));
  const output = resolve(values.output);
  await mkdir(output, { mode: 0o700 });
  let retainOutput = false;
  try {
    const scratch = await mkdtemp(join(output, ".build-"));
    try {
      const inputs = liveAudience
        ? await audienceInputs(resolve(uhdInput), values["input-sha256"], tools, scratch, sourceSeconds, signal, verifyAudio)
        : uhdInput
        ? [await inspectUhdInput(resolve(uhdInput), values["input-sha256"], tools.ffprobe.path, signal)]
        : await encode(tools.ffmpeg.path, tools.ffprobe.path, scratch, signal);
      const publications = {}, audioArms = {}, playbackArms = {};
      const createObservation = observeLive ? (await import("./live-adaptive-ingest-publication.mjs")).createLiveAdaptiveIngestPublication : null;
      for (const packager of packagers) {
        const directory = join(output, packager);
        const observer = await createObservation?.({
          scratch, inputs, chrome: tools["live-playback-chrome"].path, signal, writeMediaPlaylist: mediaPlaylist,
          verifyVideo: fragment => verifyLiveVideo(tools.ffprobe.path, fragment),
        });
        try {
          const { renditions, playback } = await capture(packager, tools, inputs, scratch, snapshot, signal,
            sustainedAudience || observeLive ? directory : undefined, observer);
          if (observer) playbackArms[packager] = playback;
          const result = await verifySegments(renditions, tools.ffprobe.path, signal, verifyAudio);
          if (verifyAudio) audioArms[packager] = result;
          publications[packager] = await writeSnapshot(directory, renditions, firstSequence, liveAudience);
          if (liveAudience) for (const { path, sha256 } of inputs) {
            assert.equal(await fileHash(path, signal), sha256, "Encoded input changed during preparation");
          }
        } catch (error) {
          if (!observer || signal.aborted) throw error;
          playbackArms[packager] = { ...playbackArms[packager], ok: false, error: error.message };
        } finally {
          await observer?.close();
        }
      }
      for (const { path, sha256 } of Object.values(tools)) assert.equal(await fileHash(path, signal), sha256, "Media tool changed during preparation");
      const packagedAudio = verifyAudio && packagers.every(packager => audioArms[packager])
        ? pairedPackagedAudio(inputs, audioArms, tools, snapshot) : undefined;
      if (packagedAudio && (observeLive || !packagedAudio.ok)) {
        await writeFile(join(output, "packaged-audio.json"), JSON.stringify(packagedAudio, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      }
      if (observeLive) {
        const livePlayback = { version: 1, ok: packagers.every(packager => playbackArms[packager]?.ok),
          scope: "Origin-only 720p to 2160p playback from complete fragments published during each active ingest",
          sourceSeconds, tools, inputs: inputs.map(({ name, sha256, audioSha256 }) => ({ name, sha256, audioSha256 })),
          arms: playbackArms };
        await writeFile(join(output, "live-adaptive-playback.json"), JSON.stringify(livePlayback, null, 2) + "\n",
          { flag: "wx", mode: 0o600 });
        if (!livePlayback.ok || !packagers.every(packager => publications[packager])) {
          for (const packager of packagers) await rm(join(output, packager), { recursive: true, force: true });
          retainOutput = true;
          throw new Error("Live adaptive playback failed. See live-adaptive-playback.json in the output directory.");
        }
      }
      const master = masterPlaylist(inputs, publications);
      const variants = parseHlsMaster(master, "/media/" + masterName).variants;
      assert.deepEqual(variants.map(variant => variant.path), inputs.map(input => `/media/${input.name}/index.m3u8`));
      assert.ok(variants.length === 1 || variants[0].bandwidth < variants[1].bandwidth, "The master requires an ascending bitrate ladder");
      for (const packager of packagers) await writeFile(join(output, packager, masterName), master);
      if (packagedAudio && !packagedAudio.ok) {
        for (const packager of packagers) await rm(join(output, packager), { recursive: true, force: true });
        retainOutput = true;
        throw new Error("Packaged AAC failed verification. See packaged-audio.json in the output directory.");
      }
      const masterSha256 = hash(master);
      const receipt = { version: 1,
        scope: liveAudience ? "shared encoded 720p/UHD input packaged separately for paced loopback HLS" :
          uhdInput ? "frozen UHD published segments" : "fixed whole-segment live syntax for startup mechanics",
        sourceSeconds: liveAudience ? sourceSeconds : uhdInput ? inputs[0].seconds : inputSeconds,
        segmentSeconds, frameRate, firstSequence, snapshotSegments, masterSha256, tools,
        inputs: inputs.map(({ name, width, height, sha256, keyframes, audioSha256 }) => ({ name, width, height, sha256, keyframes, audioSha256 })),
        publications, ...(packagedAudio && { packagedAudio }),
        ...(liveAudience && { profile: "adaptive-audience", fixtureSha256ByPackager: Object.fromEntries(
          packagers.map(packager => [packager, fixtureDigest(masterSha256, publications[packager])])) }) };
      if (liveAudience) verifyAudiencePublication(receipt);
      await writeFile(join(output, "fixture.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    retainOutput = true;
  } finally {
    if (!retainOutput) await rm(output, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const interruption = new AbortController();
  const cancel = () => interruption.abort(new Error("Fixture preparation interrupted"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    await main(interruption.signal);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
