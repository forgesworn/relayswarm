#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, chmod, link, lstat, mkdtemp, open, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { encodeUhdPlaybackQualificationMp4, SUSTAINED_FIXTURE_SECONDS } from "../playback-qualification-fixture.mjs";

const run = promisify(execFile);
const MiB = 1024 * 1024;
const shortDurationSeconds = 64;
const maxTagBytes = 4 * MiB;

async function sha256(path, signal) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
  return hash.digest("hex");
}

async function checkTags(path, { durationSeconds, maxFileBytes, maxTags, signal }) {
  const file = await open(path, "r");
  const header = Buffer.alloc(13);
  const payload = Buffer.alloc(5);
  const trailer = Buffer.alloc(4);
  const firstDtsMs = new Map(), lastDtsMs = new Map(), packets = new Map(), configured = new Set();
  const keyframesMs = [];
  let offset = header.length, tags = 0, previousDtsMs = 0, largestTagBytes = 0;
  try {
    const { size } = await file.stat();
    assert.ok(size > 0 && size < maxFileBytes, "FLV is outside the input byte limit");
    async function read(buffer, length, position) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, length, position);
      assert.equal(bytesRead, length, "Incomplete FLV record");
    }
    await read(header, header.length, 0);
    assert.equal(header.toString("hex"), "464c5601050000000900000000", "Expected FLV v1 with AVC and AAC");
    while (offset < size) {
      assert.ok(++tags <= maxTags, "Too many FLV tags");
      await read(header, 11, offset);
      const kind = header[0];
      const dataBytes = header.readUIntBE(1, 3);
      const dtsMs = header.readUIntBE(4, 3) + header[7] * 0x1000000;
      assert.ok([8, 9, 18].includes(kind) && header.readUIntBE(8, 3) === 0, "Unexpected FLV tag type or stream");
      assert.ok(dataBytes > 0 && dataBytes <= maxTagBytes, "FLV tag exceeds the payload bounds");
      assert.ok(dtsMs >= previousDtsMs && dtsMs <= durationSeconds * 1000 + 150, "FLV timestamps regress or exceed the clip");
      largestTagBytes = Math.max(largestTagBytes, dataBytes);
      previousDtsMs = dtsMs;
      offset += 11;
      if (kind !== 18) {
        const prefixSize = kind === 9 ? 5 : 2;
        assert.ok(dataBytes > prefixSize, "Empty FLV media payload");
        await read(payload, prefixSize, offset);
        assert.equal(kind === 9 ? payload[0] & 15 : payload[0] >> 4, kind === 9 ? 7 : 10, "Expected AVC and AAC tags");
        if (kind === 9) assert.equal(payload.readUIntBE(2, 3), 0, "Expected zero AVC composition offset");
        if (payload[1] === 0) {
          assert.ok(!configured.has(kind), "Duplicate codec configuration");
          configured.add(kind);
        } else {
          assert.equal(payload[1], 1, "Unexpected FLV packet type");
          assert.ok(configured.has(kind), "Media precedes codec configuration");
          if (!firstDtsMs.has(kind)) firstDtsMs.set(kind, dtsMs);
          const previous = lastDtsMs.get(kind);
          assert.ok(previous === undefined || dtsMs > previous, "Media DTS must advance on each track");
          lastDtsMs.set(kind, dtsMs);
          packets.set(kind, (packets.get(kind) ?? 0) + 1);
          if (kind === 9 && payload[0] >> 4 === 1) keyframesMs.push(dtsMs);
        }
      }
      offset += dataBytes;
      await read(trailer, trailer.length, offset);
      assert.equal(trailer.readUInt32BE(0), 11 + dataBytes, "Incorrect FLV PreviousTagSize");
      offset += trailer.length;
    }
    assert.equal(offset, size, "FLV ended outside a complete tag");
    assert.equal(packets.get(9), durationSeconds * 30, "Unexpected AVC frame count");
    assert.ok(Math.abs(packets.get(8) - durationSeconds * 48_000 / 1024) <= 3, "Unexpected AAC frame count");
    for (const kind of [8, 9]) {
      assert.ok(firstDtsMs.get(kind) <= 100 && lastDtsMs.get(kind) >= durationSeconds * 1000 - 150, "Incomplete media timeline");
    }
    assert.deepEqual(keyframesMs.map(at => at - firstDtsMs.get(9)), Array.from({ length: durationSeconds / 2 }, (_, i) => i * 2000),
      "AVC must start on a keyframe and use a two-second GOP");
    return { bytes: size, tags, largestTagBytes, lastTagDtsMs: previousDtsMs,
      videoFrames: packets.get(9), audioPackets: packets.get(8), keyframesMs, firstVideoDtsMs: firstDtsMs.get(9), firstAudioDtsMs: firstDtsMs.get(8) };
  } finally {
    await file.close();
  }
}

async function inspectMedia(ffprobe, path, { durationSeconds, timeout, signal }) {
  const { stdout } = await run(ffprobe, ["-v", "error", "-show_entries",
    "format=duration,format_name,bit_rate:stream=codec_type,codec_name,width,height,avg_frame_rate,sample_rate",
    "-of", "json", path], { signal, timeout });
  const { streams, format } = JSON.parse(stdout);
  assert.equal(streams?.length, 2, "Expected two streams");
  const video = streams.find(({ codec_type }) => codec_type === "video");
  const audio = streams.find(({ codec_type }) => codec_type === "audio");
  assert.deepEqual(video, { codec_name: "h264", codec_type: "video", width: 3840, height: 2160, avg_frame_rate: "30/1" });
  assert.equal(audio?.codec_name, "aac");
  assert.equal(audio?.sample_rate, "48000");
  const duration = Number(format?.duration);
  const bitRate = Number(format?.bit_rate);
  assert.ok(format?.format_name === "flv" && Math.abs(duration - durationSeconds) <= 0.15, "Unexpected FLV duration");
  assert.ok(bitRate >= 23_000_000 && bitRate <= 28_000_000, "FLV bitrate is outside the synthetic UHD profile");
  return { durationSeconds: duration, bitRate, video, audio };
}

async function toolIdentity(name, path, signal) {
  const { stdout } = await run(path, ["-version"], { signal, timeout: 5000 });
  const version = stdout.split(/\r?\n/u, 1)[0];
  assert.ok(version.startsWith(name + " version "), "Unexpected media tool version");
  return { path, version, sha256: await sha256(path, signal) };
}

async function requireNew(path) {
  try { await lstat(path); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  throw new Error("Output already exists: " + path);
}

async function main(signal) {
  const { values } = parseArgs({ options: Object.fromEntries(["ffmpeg", "ffprobe", "output", "receipt", "duration-seconds"].map(name => [name, { type: "string" }])) });
  const requestedDuration = values["duration-seconds"] ?? String(shortDurationSeconds);
  assert.ok([shortDurationSeconds, SUSTAINED_FIXTURE_SECONDS].map(String).includes(requestedDuration),
    `--duration-seconds must be ${shortDurationSeconds} or ${SUSTAINED_FIXTURE_SECONDS}`);
  const durationSeconds = Number(requestedDuration);
  const durationScale = durationSeconds / shortDurationSeconds;
  const maxFileMiB = 240 * durationScale;
  const maxFileBytes = maxFileMiB * MiB;
  const maxTags = 6_000 * durationScale;
  for (const name of ["ffmpeg", "ffprobe", "output"]) assert.ok(values[name], `--${name} is required`);
  const output = resolve(values.output);
  const receipt = values.receipt === undefined ? undefined : resolve(values.receipt);
  assert.ok(receipt !== output && values.receipt !== "", "Use a separate receipt path");
  await requireNew(output);
  if (receipt) {
    await requireNew(receipt);
    await access(dirname(receipt), constants.W_OK);
  }
  const { bsize, bavail } = await statfs(dirname(output));
  assert.ok(bsize * bavail >= 3 * maxFileBytes, `UHD fixture needs at least ${3 * maxFileMiB} MiB free`);

  const [ffmpeg, ffprobe] = await Promise.all([values.ffmpeg, values.ffprobe].map(async value => {
    const path = await realpath(resolve(value));
    await access(path, constants.X_OK);
    return path;
  }));
  const ffmpegIdentity = await toolIdentity("ffmpeg", ffmpeg, signal);
  const ffprobeIdentity = await toolIdentity("ffprobe", ffprobe, signal);

  const scratch = await mkdtemp(join(dirname(output), ".sapflow-uhd-"));
  const compressed = join(scratch, "encoded.mp4");
  const staged = join(scratch, "input.flv");
  try {
    await encodeUhdPlaybackQualificationMp4({ durationSeconds, ffmpegPath: ffmpeg, output: compressed,
      maxBytes: maxFileBytes, signal, ...(durationSeconds === SUSTAINED_FIXTURE_SECONDS && { timeout: 600_000 }) });
    await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-i", compressed,
      "-map", "0:v:0", "-map", "0:a:0", "-map_metadata", "-1", "-c", "copy",
      "-fs", String(maxFileBytes), "-flvflags", "no_sequence_end", "-f", "flv", staged], { signal, timeout: 30_000 * durationScale });
    const tags = await checkTags(staged, { durationSeconds, maxFileBytes, maxTags, signal });
    const media = await inspectMedia(ffprobe, staged, { durationSeconds, timeout: 20_000 * durationScale, signal });
    const digest = await sha256(staged, signal);
    const sourceSha256 = await sha256(compressed, signal);
    const result = { ok: true, input: output, sha256: digest, ...tags, media,
      source: { fixture: "playback-qualification UHD encoded MP4", sha256: sourceSha256 },
      tools: { ffmpeg: ffmpegIdentity, ffprobe: ffprobeIdentity } };
    const json = JSON.stringify(result, null, 2) + "\n";
    await chmod(staged, 0o600);
    await link(staged, output);
    try {
      if (receipt) await writeFile(receipt, json, { flag: "wx", mode: 0o600 });
      else process.stdout.write(json);
    } catch (error) {
      await rm(output);
      throw error;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const interruption = new AbortController();
const interrupt = () => interruption.abort(new Error("UHD fixture preparation interrupted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
try {
  await main(interruption.signal);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
