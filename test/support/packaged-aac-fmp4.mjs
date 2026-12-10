import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const MiB = 1024 * 1024;
const maxBoxes = 256;
const maxAudioSamples = 256;

function boxes(bytes, from = 0, to = bytes.length) {
  const result = [];
  for (let start = from; start < to;) {
    assert.ok(to - start >= 8 && result.length < maxBoxes, "Invalid fMP4 box header or count");
    const size = bytes.readUInt32BE(start);
    const type = bytes.toString("ascii", start + 4, start + 8);
    assert.ok(size >= 8 && size <= to - start, `Invalid or unsupported fMP4 ${type} box size`);
    const end = start + size;
    result.push({ type, start, end, body: bytes.subarray(start + 8, end) });
    start = end;
  }
  return result;
}

function children(bytes, box, skip = 0) {
  assert.ok(skip <= box.body.length, `Truncated fMP4 ${box.type} fields`);
  return boxes(bytes, box.start + 8 + skip, box.end);
}

function one(boxes, type) {
  const matches = boxes.filter(box => box.type === type);
  assert.equal(matches.length, 1, `Expected exactly one fMP4 ${type} box`);
  return matches[0];
}

function clockField(box) {
  const { body, type } = box;
  assert.ok(body[0] === 0 || body[0] === 1, `Unsupported fMP4 ${type} version`);
  const cursor = body[0] === 0 ? 12 : 20;
  assert.ok(body.length >= cursor + 4, `Truncated fMP4 ${type} field`);
  return body.readUInt32BE(cursor);
}

export function readPackagedAacTrack(init) {
  assert.ok(Buffer.isBuffer(init) && init.length <= MiB, "Invalid fMP4 init bytes");
  const movie = children(init, one(boxes(init), "moov"));
  const tracks = movie.filter(box => box.type === "trak").map(box => {
    const fields = children(init, box);
    const trackId = clockField(one(fields, "tkhd"));
    const media = children(init, one(fields, "mdia"));
    const handler = one(media, "hdlr").body;
    assert.ok(handler.length >= 12 && handler.readUInt32BE(0) === 0 && trackId > 0, "Invalid fMP4 track");
    return { trackId, handler: handler.toString("ascii", 8, 12), media };
  });
  assert.deepEqual(tracks.map(track => track.handler).sort(), ["soun", "vide"], "Expected a video and an audio track");
  const trackIds = tracks.map(track => track.trackId);
  assert.notEqual(trackIds[0], trackIds[1], "Ambiguous fMP4 track IDs");
  const { trackId, media } = tracks.find(track => track.handler === "soun");
  const timeScale = clockField(one(media, "mdhd"));
  assert.equal(timeScale, 48_000, "Unexpected fMP4 AAC media clock");
  const info = children(init, one(media, "minf"));
  const descriptions = one(children(init, one(info, "stbl")), "stsd");
  assert.ok(descriptions.body.length >= 8 && descriptions.body.readUInt32BE(0) === 0 &&
    descriptions.body.readUInt32BE(4) === 1, "Expected one fMP4 audio sample description");
  const sampleEntries = children(init, descriptions, 8);
  assert.equal(sampleEntries.length, 1, "Unexpected fMP4 audio sample entries");
  const sampleEntry = one(sampleEntries, "mp4a");
  assert.ok(sampleEntry.body.length >= 28 && sampleEntry.body.readUInt16BE(6) === 1 &&
    sampleEntry.body.readUInt16BE(8) === 0 && sampleEntry.body.readUInt32BE(24) === timeScale * 65536,
  "Unsupported fMP4 AAC sample entry");
  const decoderConfig = one(children(init, sampleEntry, 28), "esds");
  assert.ok(decoderConfig.body.length > 4 && decoderConfig.body.readUInt32BE(0) === 0, "Invalid fMP4 AAC decoder descriptor");
  const defaults = children(init, one(movie, "mvex")).filter(box => box.type === "trex").map(({ body }) => {
    assert.ok(body.length === 24 && body.readUInt32BE(0) === 0, "Invalid fMP4 trex");
    return body;
  });
  const entries = defaults.filter(body => body.readUInt32BE(4) === trackId);
  assert.equal(entries.length, 1, "Expected one fMP4 AAC trex");
  const [entry] = entries;
  assert.equal(entry.readUInt32BE(8), 1, "Unexpected fMP4 AAC sample description index");
  return Object.freeze({ trackId, timeScale, trackIds: Object.freeze(trackIds),
    defaultDuration: entry.readUInt32BE(12), defaultSize: entry.readUInt32BE(16) });
}

function runDefaults(tfhd, track) {
  const { body } = tfhd;
  assert.ok(body.length >= 8, "Truncated fMP4 AAC tfhd");
  const flags = body.readUInt32BE(0);
  assert.ok((flags & ~0x02003a) === 0 && (flags & 0x020000), "Expected fMP4 AAC data offsets relative to moof");
  const fieldCount = [0x02, 0x08, 0x10, 0x20].filter(bit => flags & bit).length;
  assert.equal(body.length, 8 + 4 * fieldCount, "Invalid fMP4 AAC tfhd fields");
  let cursor = 8;
  if (flags & 0x02) {
    assert.equal(body.readUInt32BE(cursor), 1, "Unexpected fMP4 AAC sample description index");
    cursor += 4;
  }
  const duration = flags & 0x08 ? body.readUInt32BE(cursor) : track.defaultDuration;
  cursor += flags & 0x08 ? 4 : 0;
  const size = flags & 0x10 ? body.readUInt32BE(cursor) : track.defaultSize;
  return { duration, size, durationSource: flags & 0x08 ? "tfhd" : "trex" };
}

function decodeOrigin({ body }) {
  assert.ok(body.length >= 4, "Truncated fMP4 AAC tfdt");
  const version = body.readUInt32BE(0);
  assert.ok(version === 0 && body.length === 8 || version === 0x01000000 && body.length === 12,
    "Invalid fMP4 AAC tfdt fields");
  const ticks = version === 0 ? body.readUInt32BE(4) : Number(body.readBigUInt64BE(4));
  assert.ok(Number.isSafeInteger(ticks), "fMP4 AAC decode origin exceeds exact tick precision");
  return ticks;
}

function readRun(segment, moof, mdat, { body }, defaults, dts, rows) {
  assert.ok(body.length >= 12, "Truncated fMP4 AAC trun");
  const flags = body.readUInt32BE(0);
  assert.ok((flags & ~0x01000f05) === 0 && (flags & 1), "Invalid fMP4 AAC trun flags or missing data offset");
  const count = body.readUInt32BE(4);
  assert.ok(count > 0 && count + rows.length <= maxAudioSamples, "Invalid fMP4 AAC sample count");
  let offset = moof.start + body.readInt32BE(8);
  let cursor = flags & 4 ? 16 : 12;
  const fieldCount = [0x100, 0x200, 0x400, 0x800].filter(bit => flags & bit).length;
  assert.equal(body.length, cursor + count * fieldCount * 4, "Invalid fMP4 AAC trun fields");
  const dataStart = mdat.start + 8;
  const previous = rows.at(-1);
  assert.ok(!previous || (dts === previous.dts + previous.duration && offset >= previous.offset + previous.size),
    "Discontinuous fMP4 AAC decode clock or overlapping sample extents");
  const durationSource = flags & 0x100 ? "trun" : defaults.durationSource;
  for (let sample = 0; sample < count; sample++) {
    const duration = flags & 0x100 ? body.readUInt32BE(cursor) : defaults.duration;
    cursor += flags & 0x100 ? 4 : 0;
    const size = flags & 0x200 ? body.readUInt32BE(cursor) : defaults.size;
    cursor += (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0);
    if (flags & 0x800) {
      assert.equal(body.readUInt32BE(cursor), 0, "Unexpected fMP4 AAC composition offset");
      cursor += 4;
    }
    assert.ok(duration > 0 && Number.isSafeInteger(dts + duration), "Invalid fMP4 AAC sample duration");
    assert.ok(size > 0 && offset >= dataStart && offset + size <= mdat.end, "fMP4 AAC sample extent is outside its mdat");
    const sha256 = createHash("sha256").update(segment.subarray(offset, offset + size)).digest("hex");
    rows.push({ index: rows.length, dts, pts: dts, duration, durationSource, size, offset, sha256 });
    dts += duration;
    offset += size;
  }
}

export function readPackagedAacSamples(segment, track) {
  assert.ok(Buffer.isBuffer(segment) && segment.length <= 8 * MiB, "Invalid fMP4 segment bytes");
  const layout = boxes(segment);
  const rows = [];
  for (let i = 0; i < layout.length; i++) {
    const moof = layout[i];
    if (["styp", "sidx", "free"].includes(moof.type)) continue;
    const mdat = layout[++i];
    assert.ok(moof.type === "moof" && mdat?.type === "mdat", "Expected adjacent fMP4 moof/mdat");
    const childrenByTrack = children(segment, moof);
    one(childrenByTrack, "mfhd");
    const seenTrackIds = new Set();
    for (const traf of childrenByTrack.filter(box => box.type === "traf")) {
      const fields = children(segment, traf);
      const tfhd = one(fields, "tfhd");
      assert.ok(tfhd.body.length >= 8, "Truncated fMP4 tfhd");
      const trackId = tfhd.body.readUInt32BE(4);
      assert.ok(track.trackIds.includes(trackId) && !seenTrackIds.has(trackId), "Unknown or duplicate fMP4 fragment track");
      seenTrackIds.add(trackId);
      if (trackId !== track.trackId) continue;
      const defaults = runDefaults(tfhd, track);
      const dts = decodeOrigin(one(fields, "tfdt"));
      readRun(segment, moof, mdat, one(fields, "trun"), defaults, dts, rows);
    }
    assert.ok(seenTrackIds.size > 0, "Missing fMP4 fragment tracks");
  }
  assert.ok(rows.length > 0, "No fMP4 AAC samples");
  return rows;
}
