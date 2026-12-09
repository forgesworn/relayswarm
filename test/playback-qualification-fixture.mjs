import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const segmentSeconds = 2;
const frameRate = 30;
export const SUSTAINED_FIXTURE_SECONDS = 320;
const renditions = [
  { name: "hd", width: 1280, height: 720, bitrate: 3000000 },
  { name: "uhd", width: 3840, height: 2160, bitrate: 25000000 },
];

function encode({ width, height, bitrate }, durationSeconds) {
  const keyInterval = String(frameRate * segmentSeconds);
  return ["-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=${frameRate}`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", String(durationSeconds), "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-b:v", String(bitrate), "-minrate", String(bitrate), "-maxrate", String(bitrate), "-bufsize", String(bitrate * 2),
    "-x264-params", "nal-hrd=cbr:force-cfr=1", "-g", keyInterval, "-sc_threshold", "0",
    "-c:a", "aac", "-b:a", "96000"];
}

function encodeHls(rendition, durationSeconds) {
  const { name } = rendition;
  return [...encode(rendition, durationSeconds), "-f", "hls", "-hls_time", String(segmentSeconds),
    "-hls_playlist_type", "vod", "-hls_flags", "independent_segments",
    "-hls_segment_filename", `${name}/segment-%05d.ts`, `${name}/index.m3u8`];
}

// A seekable intermediate supplies codec configuration before FLV media tags.
export function encodeUhdPlaybackQualificationMp4({ ffmpegPath, output, durationSeconds, maxBytes, signal, timeout = 180_000 }) {
  const uhd = renditions.find(({ name }) => name === "uhd");
  return run(ffmpegPath, [...encode(uhd, durationSeconds), "-nostdin", "-n",
    "-fs", String(maxBytes), "-f", "mp4", output], { signal, timeout });
}

export function fixturePlaylistSegments(playlist) {
  const lines = playlist.split(/\r?\n/u);
  const sequenceTags = lines.filter(line => line.startsWith("#EXT-X-MEDIA-SEQUENCE"));
  const first = sequenceTags.length === 0 ? 0 : Number(/^#EXT-X-MEDIA-SEQUENCE:(\d+)$/u.exec(sequenceTags[0])?.[1]);
  const paths = lines.filter(line => line && !line.startsWith("#"));
  if (!paths.length || sequenceTags.length > 1 || !Number.isSafeInteger(first) || !Number.isSafeInteger(first + paths.length - 1) ||
      new Set(paths).size !== paths.length || !paths.every(path => /^segment-\d{5}\.ts$/u.test(path))) {
    throw new Error("Invalid synthetic segment playlist.");
  }
  return paths.map((path, index) => ({ path, sequence: first + index }));
}

async function hashFile(hash, path, signal) {
  for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
}

export async function createPlaybackQualificationFixture({ durationSeconds = 48, ffmpegPath, signal } = {}) {
  if (durationSeconds !== SUSTAINED_FIXTURE_SECONDS &&
      (!Number.isSafeInteger(durationSeconds) || durationSeconds < 24 || durationSeconds > 120 || durationSeconds % segmentSeconds)) {
    throw new RangeError(`Playback fixture duration must be an even number of seconds from 24 to 120, or ${SUSTAINED_FIXTURE_SECONDS}.`);
  }
  if (ffmpegPath === "") throw new Error("An explicit FFmpeg path must name an executable.");
  const ffmpeg = ffmpegPath === undefined ? "ffmpeg" : await realpath(resolve(ffmpegPath));
  let encoderBinarySha256;
  if (ffmpegPath !== undefined) {
    const binary = createHash("sha256");
    await hashFile(binary, ffmpeg, signal);
    encoderBinarySha256 = binary.digest("hex");
  }
  const encodeTimeout = durationSeconds === SUSTAINED_FIXTURE_SECONDS ? 600_000 : 180_000;
  const directory = await mkdtemp(join(tmpdir(), "relayswarm-playback-qualification-"));
  const close = () => rm(directory, { recursive: true, force: true });
  const manifest = "master.m3u8";
  try {
    const { stdout } = await run(ffmpeg, ["-version"], { signal, timeout: 5000 });
    const encoder = stdout.split(/\r?\n/u, 1)[0];
    if (!encoder) throw new Error("FFmpeg did not report its version.");
    const sha256 = createHash("sha256");
    const encodedRenditions = [], objects = [], mediaPaths = [];
    const objectIdsByPath = new Map(), objectIdsByFragment = new Map();
    for (const [level, rendition] of renditions.entries()) {
      const { name } = rendition;
      await mkdir(join(directory, name));
      await run(ffmpeg, encodeHls(rendition, durationSeconds), { cwd: directory, signal, timeout: encodeTimeout });
      const playlistPath = join(directory, name, "index.m3u8");
      const playlist = await readFile(playlistPath, "utf8");
      const segments = fixturePlaylistSegments(playlist);
      if (segments.length !== durationSeconds / segmentSeconds) throw new Error(`Unexpected ${name} segment count ${segments.length}.`);
      const targetDuration = Number(/^#EXT-X-TARGETDURATION:(\d+)$/mu.exec(playlist)?.[1]);
      const segmentDurations = [...playlist.matchAll(/^#EXTINF:(\d+(?:\.\d+)?),[^\r\n]*\r?\n(segment-\d{5}\.ts)$/gmu)];
      if (targetDuration !== segmentSeconds || segmentDurations.length !== segments.length ||
          segmentDurations.some(([, duration, path], index) => Number(duration) !== segmentSeconds || path !== segments[index].path)) {
        throw new Error(`Unexpected ${name} segment durations.`);
      }
      mediaPaths.push(playlistPath);
      const sizes = [];
      for (const { path: segment, sequence } of segments) {
        const path = join(directory, name, segment);
        const { size } = await stat(path);
        if (!Number.isSafeInteger(size) || size <= 0) throw new Error("Invalid synthetic segment size.");
        const id = objects.length;
        objects.push([level, sequence, size]);
        objectIdsByPath.set("/media/" + name + "/" + segment, id);
        objectIdsByFragment.set(JSON.stringify(["/media/" + name + "/index.m3u8", level, sequence]), id);
        sizes.push(size);
        mediaPaths.push(path);
      }
      const maxSegmentBytes = Math.max(...sizes);
      // With fixed target-length segments, only one segment fits an HLS peak-rate window.
      const bandwidth = Math.ceil(maxSegmentBytes * 8 / segmentSeconds);
      encodedRenditions.push({ ...rendition, bandwidth, segments: segments.length, minSegmentBytes: Math.min(...sizes), maxSegmentBytes });
    }
    const master = ["#EXTM3U", "#EXT-X-INDEPENDENT-SEGMENTS", ...encodedRenditions.flatMap(({ name, width, height, bandwidth }) => [
      `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${width}x${height},FRAME-RATE=${frameRate}`,
      `${name}/index.m3u8`,
    ])].join("\n") + "\n";
    const masterPath = join(directory, manifest);
    await writeFile(masterPath, master);
    sha256.update(master);
    for (const path of mediaPaths) await hashFile(sha256, path, signal);
    const media = { kind: "vod", durationSeconds, segmentSeconds, frameRate, renditions: encodedRenditions,
      sha256: sha256.digest("hex"), encoder,
      ...(encoderBinarySha256 !== undefined && { encoderBinarySha256 }), objects };
    return { directory, manifest, media, objectIdsByPath, objectIdsByFragment, close };
  } catch (error) {
    await close();
    throw error;
  }
}
