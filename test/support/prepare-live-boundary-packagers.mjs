import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { parseHlsMaster, parseHlsMedia } from "../../src/hls-media-catalogue.mjs";

const run = promisify(execFile), hash = bytes => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 * 1024, inputSeconds = 22, segmentSeconds = 2, frameRate = 30;
const packagerFirstSequence = 7, framesPerSegment = frameRate * segmentSeconds;
const adaptiveSnapshot = { firstSequence: packagerFirstSequence, snapshotSegments: 8 };
// Open on the same source GOP as the donor in the hosted live UHD trials.
const uhdSnapshot = { firstSequence: 11, snapshotSegments: 12 };
const levels = [
  { name: "low", width: 640, height: 360, videoBitrate: 800_000 },
  { name: "high", width: 1280, height: 720, videoBitrate: 2_500_000 },
];
const filePattern = /^[a-f0-9]{12}_(?:init\d*|seg\d+)\.mp4$/u;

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
    check() { assert.equal(exit, undefined, `${program} exited (${exit}): ${stderr}`); },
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

async function localRead(path, limit) {
  const info = await stat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!info) return null;
  assert.ok(info.isFile() && info.size > 0 && info.size <= limit, "File is outside the publication bounds");
  const bytes = await readFile(path);
  assert.ok(bytes.length > 0 && bytes.length <= limit, "File is outside the publication bounds");
  return bytes;
}

async function httpRead(base, name, limit, signal) {
  const response = await fetch(new URL(name, base), { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]) })
    .catch(error => {
      // Before the first completed segment Sapflow may park a playlist read.
      if (name !== "stream.m3u8" || (error.cause?.code !== "ECONNREFUSED" && error.name !== "TimeoutError")) throw error;
    });
  if (!response || response.status === 404) { await response?.body?.cancel(); return null; }
  assert.equal(response.status, 200, `Unexpected upstream status for ${name}`);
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

async function captureRendition(read, level, expectedTarget, { firstSequence, snapshotSegments }, signal) {
  const text = (await read("stream.m3u8", 65_536))?.toString();
  if (!text) return null;
  assert.doesNotMatch(text, /#EXT-X-(?:ENDLIST|PART|SKIP|START|KEY|BYTERANGE|PRELOAD-HINT|RENDITION-REPORT|SERVER-CONTROL)\b/u);
  const playlistPath = `/media/${level.name}/index.m3u8`;
  const { records } = parseHlsMedia(text, playlistPath, 0);
  const durations = [...text.matchAll(/^#EXTINF:(\d+(?:\.\d+)?),[^\r\n]*\r?$/gmu)].map(match => Number(match[1]));
  assert.equal(records.length, durations.length, "Ambiguous segment duration geometry");
  const first = records.findIndex(record => record.sequence === firstSequence);
  if (first < 0 || records.length - first < snapshotSegments) return null;
  const sourceTargetDuration = Number(/^#EXT-X-TARGETDURATION:(\d+)\r?$/mu.exec(text)?.[1]);
  assert.equal(sourceTargetDuration, expectedTarget, "Unexpected packager target duration");
  const selected = records.slice(first, first + snapshotSegments);
  const asset = path => {
    const name = path.slice(playlistPath.length - "index.m3u8".length);
    assert.ok(path === `/media/${level.name}/${name}` && filePattern.test(name), "Unexpected publication asset path");
    return name;
  };
  const initFile = asset(selected[0].map?.path ?? "");
  assert.match(initFile, /_init\d*\.mp4$/u);
  const init = await read(initFile, MiB);
  assert.ok(init, "The rendition playlist references a missing initialisation");
  const segments = [];
  for (const [index, record] of selected.entries()) {
    signal.throwIfAborted();
    const duration = durations[first + index];
    assert.ok(record.sequence === firstSequence + index && record.discontinuity === 0 && record.part === null &&
      record.rangeStart === null && record.rangeEnd === null && !record.encryption && asset(record.map?.path ?? "") === initFile &&
      Math.abs(duration - segmentSeconds) < 0.08, "Unexpected fragment timeline or geometry");
    const name = asset(record.path);
    assert.match(name, /_seg\d+\.mp4$/u);
    const bytes = await read(name, level.width === 3840 ? 8 * MiB : 4 * MiB);
    assert.ok(bytes, "The rendition playlist references a missing fragment");
    segments.push({ name, bytes, duration, sequence: record.sequence });
  }
  assert.equal(new Set(segments.map(segment => segment.name)).size, segments.length);
  return { input: level, init, initFile, segments, sourceTargetDuration };
}

async function capture(packager, tools, inputs, scratch, snapshot, signal) {
  const processes = [], publication = new Map();
  const env = { PATH: process.env.PATH, TMPDIR: scratch };
  const start = (program, args, options) => processes.push(child(program, args, options));
  try {
    if (packager === "sapflow") {
      const [httpPort, rtmpPort] = await loopbackPorts();
      const address = `127.0.0.1:${rtmpPort}`;
      const options = { ...env, SAPFLOW_HTTP_ADDR: `127.0.0.1:${httpPort}`, SAPFLOW_RTMP_ADDR: address,
        SAPFLOW_SRT_ADDR: "127.0.0.1:0", SAPFLOW_OPEN_PUBLISH: "1", SAPFLOW_MAX_PUBLISHERS: "2",
        SAPFLOW_HTTP_THREADS: "1", SAPFLOW_HLS_MODE: "whole", SAPFLOW_SEGMENT_COUNT: "24" };
      start(tools.sapflow.path, [], options);
      await waitForSapflow(processes[0], [httpPort, rtmpPort], signal);
      for (const input of inputs) {
        const stream = `event-live-boundary-${input.name}`, upstream = new URL(`http://127.0.0.1:${httpPort}/live/${stream}/`);
        publication.set(input, (name, limit) => httpRead(upstream, name, limit, signal));
        start(tools["rtmp-publish"].path, [address, "live", stream, input.path], options);
      }
    } else {
      for (const input of inputs) {
        const directory = join(scratch, `ffmpeg-${input.name}`);
        await mkdir(directory);
        publication.set(input, (name, limit) => localRead(join(directory, name), limit));
        start(tools.ffmpeg.path, ["-nostdin", "-hide_banner", "-loglevel", "error", "-readrate", "1", "-copyts", "-i", input.path,
          "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "hls", "-hls_time", String(segmentSeconds),
          "-hls_segment_type", "fmp4", "-hls_list_size", "24", "-start_number", String(packagerFirstSequence),
          "-hls_fmp4_init_filename", "000000000000_init.mp4", "-hls_flags", "independent_segments+temp_file+omit_endlist",
          "-hls_segment_filename", join(directory, "000000000000_seg%d.mp4"), join(directory, "stream.m3u8")], env);
      }
    }
    const deadline = performance.now() + 10_000 +
      1000 * segmentSeconds * (snapshot.firstSequence - packagerFirstSequence + snapshot.snapshotSegments);
    const output = new Map();
    while (output.size < inputs.length) {
      signal.throwIfAborted();
      for (const process of processes) process.check();
      for (const [input, read] of publication) {
        if (output.has(input)) continue;
        // Sapflow adds one second of target duration headroom to the initial GOP.
        const rendition = await captureRendition(read, input, packager === "sapflow" ? 3 : 2, snapshot, signal);
        if (rendition) output.set(input, rendition);
      }
      assert.ok(performance.now() < deadline, `${packager} did not publish the bounded aligned window`);
      if (output.size < inputs.length) await pause(130, undefined, { signal });
    }
    return inputs.map(input => output.get(input));
  } finally {
    await Promise.all(processes.reverse().map(process => process.close()));
  }
}

function verifySegments(arm, probe, signal) {
  for (const { input, init, segments } of arm) {
    for (const segment of segments) {
      signal.throwIfAborted();
      const stdout = execFileSync(probe, ["-v", "error", "-select_streams", "v:0", "-show_packets", "-show_data_hash", "sha256",
        "-show_entries", "packet=flags,data_hash", "-of", "json", "pipe:0"],
      { input: Buffer.concat([init, segment.bytes]), encoding: "utf8", timeout: 5000, maxBuffer: MiB });
      const { packets } = JSON.parse(stdout), first = packets?.[0];
      assert.ok(first?.flags.includes("K"), "A packaged fragment must start on a video key packet");
      assert.equal(packets.length, framesPerSegment, "A packaged fragment must cover one complete source GOP");
      const keyframeSha256 = packetHash(first);
      assert.equal(keyframeSha256, input.keyframes[segment.sequence - packagerFirstSequence].sha256,
        `Packaged ${input.name} sequence ${segment.sequence} does not contain the expected source key packet`);
      segment.keyframeSha256 = keyframeSha256;
    }
  }
}

async function writeSnapshot(directory, arm, master, firstSequence) {
  await mkdir(directory);
  const result = [];
  for (const { input, init, initFile, segments, sourceTargetDuration } of arm) {
    const rendition = join(directory, input.name);
    await mkdir(rendition);
    await writeFile(join(rendition, initFile), init);
    for (const { name, bytes } of segments) await writeFile(join(rendition, name), bytes);
    // Canonical media tags preserve the real segment boundaries and init. Both
    // arms omit the producers' wall-clock dates and use the same snapshot rules.
    const playlist = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS",
      `#EXT-X-TARGETDURATION:${segmentSeconds}`, `#EXT-X-MEDIA-SEQUENCE:${firstSequence}`, "#EXT-X-DISCONTINUITY-SEQUENCE:0",
      `#EXT-X-MAP:URI="${initFile}"`, ...segments.flatMap(({ duration, name }) => [`#EXTINF:${duration.toFixed(6)},`, name]), ""].join("\n");
    await writeFile(join(rendition, "index.m3u8"), playlist);
    result.push({ name: input.name, sourceTargetDuration, playlistSha256: hash(playlist), initSha256: hash(init),
      ...(input.name === "uhd" && { initFile }),
      segments: segments.map(({ name, bytes, duration, sequence, keyframeSha256 }) =>
        ({ name, sequence, duration, bytes: bytes.length, sha256: hash(bytes), keyframeSha256 })) });
  }
  await writeFile(join(directory, "master.m3u8"), master);
  return result;
}

async function main(signal) {
  const names = ["ffmpeg", "ffprobe", "sapflow", "rtmp-publish"];
  const { values } = parseArgs({ options: Object.fromEntries([...names, "output", "uhd-input", "input-sha256"].map(name => [name, { type: "string" }])) });
  assert.ok(values.output, "--output must name a new directory");
  const uhdInput = values["uhd-input"];
  assert.equal(Boolean(uhdInput), Boolean(values["input-sha256"]), "Supply --uhd-input and --input-sha256 together");
  const snapshot = uhdInput ? uhdSnapshot : adaptiveSnapshot;
  const { firstSequence, snapshotSegments } = snapshot;
  const tools = Object.fromEntries(await Promise.all(names.map(async name => [name, await identify(name, values[name], signal)])));
  const output = resolve(values.output);
  await mkdir(output, { mode: 0o700 });
  let complete = false;
  try {
    const scratch = await mkdtemp(join(output, ".build-"));
    try {
      const inputs = uhdInput
        ? [await inspectUhdInput(resolve(uhdInput), values["input-sha256"], tools.ffprobe.path, signal)]
        : await encode(tools.ffmpeg.path, tools.ffprobe.path, scratch, signal);
      const arms = {};
      for (const packager of ["sapflow", "ffmpeg"]) {
        arms[packager] = await capture(packager, tools, inputs, scratch, snapshot, signal);
        verifySegments(arms[packager], tools.ffprobe.path, signal);
      }
      const master = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS", ...inputs.flatMap((input, index) => {
        const bandwidth = Math.ceil(Math.max(...Object.values(arms).flatMap(arm => arm[index].segments.map(
          segment => segment.bytes.length * 8 / segment.duration))));
        return [`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${input.width}x${input.height},FRAME-RATE=${frameRate}`,
          `${input.name}/index.m3u8`];
      }), ""].join("\n");
      const variants = parseHlsMaster(master, "/media/master.m3u8").variants;
      assert.deepEqual(variants.map(variant => variant.path), inputs.map(input => `/media/${input.name}/index.m3u8`));
      assert.ok(variants.length === 1 || variants[0].bandwidth < variants[1].bandwidth, "The master requires an ascending bitrate ladder");
      const publications = {};
      for (const [packager, arm] of Object.entries(arms)) publications[packager] = await writeSnapshot(join(output, packager), arm, master, firstSequence);
      for (const { path, sha256 } of Object.values(tools)) assert.equal(await fileHash(path, signal), sha256, "Media tool changed during preparation");
      const receipt = { version: 1,
        scope: uhdInput ? "frozen UHD published segments" : "fixed whole-segment live syntax for startup mechanics",
        sourceSeconds: uhdInput ? inputs[0].seconds : inputSeconds,
        segmentSeconds, frameRate, firstSequence, snapshotSegments, masterSha256: hash(master), tools,
        inputs: inputs.map(({ name, width, height, sha256, keyframes, audioSha256 }) => ({ name, width, height, sha256, keyframes, audioSha256 })),
        publications };
      await writeFile(join(output, "fixture.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    complete = true;
  } finally {
    if (!complete) await rm(output, { recursive: true, force: true });
  }
}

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
