import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readPackagedAacSamples, readPackagedAacTrack } from "./support/packaged-aac-fmp4.mjs";

const audioTrackId = 5;
const videoTrackId = 9;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function words(...values) {
  const result = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => result.writeUInt32BE(value, i * 4));
  return result;
}

function box(type, ...buffers) {
  const body = Buffer.concat(buffers);
  return Buffer.concat([words(body.length + 8), Buffer.from(type), body]);
}

function init({ audioId = audioTrackId, duration = 1024, size = 2, sampleType = "mp4a" } = {}) {
  const soundSampleEntry = Buffer.alloc(28);
  soundSampleEntry.writeUInt16BE(1, 6);
  soundSampleEntry.writeUInt32BE(48_000 * 65536, 24);
  const stsd = box("stsd", words(0, 1), box(sampleType, soundSampleEntry, box("esds", words(0), Buffer.from([3, 0]))));
  return box("moov",
    box("trak", box("tkhd", words(7, 0, 0, audioId)),
      box("mdia", box("hdlr", words(0, 0), Buffer.from("soun")), box("mdhd", words(0x01000000, 0, 0, 0, 0, 48_000)),
        box("minf", box("stbl", stsd)))),
    box("trak", box("tkhd", words(7, 0, 0, videoTrackId)), box("mdia", box("hdlr", words(0, 0), Buffer.from("vide")))),
    box("mvex", box("trex", words(0, audioId, 1, duration, size, 0)), box("trex", words(0, videoTrackId, 1, 0, 0, 0))));
}

function part({ samples = ["aa", "bcc"], durations = [1008, 1040], start = 0, variant = "sapflow", changeOffset = 0 } = {}) {
  const audio = samples.map(sample => Buffer.from(sample));
  const video = Buffer.from("video-payload");
  const trun = offset => {
    switch (variant) {
      case "sapflow":
        return box("trun", words(0x01000f01, audio.length, offset),
          ...audio.map((sample, i) => words(durations[i], sample.length, 0, 0)));
      case "ffmpeg":
        return box("trun", words(0x00000301, audio.length, offset),
          ...audio.map((sample, i) => words(durations[i], sample.length)));
      default:
        return box("trun", words(1, audio.length, offset));
    }
  };
  const makeMoof = offset => box("moof", box("mfhd", words(0, 1)),
    box("traf", box("tfhd", words(0x020000, videoTrackId))),
    box("traf", variant === "tfhd" || variant === "ffmpeg"
      ? box("tfhd", words(0x020038, audioTrackId, 1056, 3, 0x02000000))
      : box("tfhd", words(0x020000, audioTrackId)),
    box("tfdt", words(0x01000000, 0, start)), trun(offset)));
  const offset = makeMoof(0).length + 8 + video.length + changeOffset;
  return Buffer.concat([makeMoof(offset), box("mdat", video, ...audio)]);
}

test("reads declared AAC bytes and integer timing from stock FFmpeg and multipart Sapflow geometry", () => {
  const track = readPackagedAacTrack(init());
  assert.equal(track.trackId, audioTrackId);
  assert.equal(track.timeScale, 48_000);
  const stock = Buffer.concat([box("styp"), box("sidx"), part({ variant: "ffmpeg" })]);
  const native = Buffer.concat([
    part({ samples: ["aa"], durations: [1008] }),
    part({ samples: ["bcc"], durations: [1040], start: 1008 }),
  ]);
  for (const segment of [stock, native]) {
    const rows = readPackagedAacSamples(segment, track);
    assert.deepEqual(rows.map(({ index, dts, pts, duration, durationSource, size, sha256 }) =>
      [index, dts, pts, duration, durationSource, size, sha256]),
    [[0, 0, 0, 1008, "trun", 2, hash("aa")], [1, 1008, 1008, 1040, "trun", 3, hash("bcc")]]);
    assert.deepEqual(rows.map(({ offset, size }) => segment.toString("ascii", offset, offset + size)), ["aa", "bcc"]);
  }
});

test("uses tfhd and trex only when trun omits the respective field", () => {
  const track = readPackagedAacTrack(init());
  const single = (variant, sample) => readPackagedAacSamples(part({ variant, samples: [sample] }), track)[0];
  assert.deepEqual([single("tfhd", "abc").duration, single("tfhd", "abc").durationSource, single("tfhd", "abc").size],
    [1056, "tfhd", 3]);
  assert.deepEqual([single("trex", "ab").duration, single("trex", "ab").durationSource, single("trex", "ab").size],
    [1024, "trex", 2]);
});

test("rejects unsupported tracks and malformed extents, durations or discontinuous decode clock", () => {
  assert.throws(() => readPackagedAacTrack(init({ audioId: videoTrackId })), /Ambiguous fMP4 track IDs/u);
  assert.throws(() => readPackagedAacTrack(init({ sampleType: "enca" })), /mp4a box/u);
  const track = readPackagedAacTrack(init());
  assert.throws(() => readPackagedAacSamples(part().subarray(0, -1), track), /mdat box size/u);
  assert.throws(() => readPackagedAacSamples(part({ changeOffset: 1 }), track), /outside its mdat/u);
  assert.throws(() => readPackagedAacSamples(part({ durations: [0, 1024] }), track), /sample duration/u);
  assert.throws(() => readPackagedAacSamples(Buffer.concat([part(), part({ start: 2047 })]), track), /Discontinuous/u);
  const invalidTrun = part();
  invalidTrun.writeUInt32BE(257, invalidTrun.indexOf(Buffer.from("trun")) + 8);
  assert.throws(() => readPackagedAacSamples(invalidTrun, track), /sample count/u);
});
