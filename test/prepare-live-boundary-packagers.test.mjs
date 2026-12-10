import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { captureRendition, fixtureDigest, loadLiveAudiencePackagerFixture,
  packagedAudioResult, spoolAsset, verifyPackagedAudio } from "./support/prepare-live-boundary-packagers.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const initFile = "000000000000_init.mp4";
const fragment = sequence => `000000000000_seg${sequence}.mp4`;
const level = { name: "hd", width: 1280, height: 720 };
const signal = new AbortController().signal;

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "rs-moving-publication-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function playlist(first, count, target = 2) {
  return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-TARGETDURATION:${target}`, `#EXT-X-MEDIA-SEQUENCE:${first}`, "#EXT-X-DISCONTINUITY-SEQUENCE:0",
    `#EXT-X-MAP:URI="${initFile}"`,
    ...Array.from({ length: count }, (_, index) => ["#EXTINF:2.000000,", fragment(first + index)]).flat(), ""].join("\n");
}

test("sustained capture spools each complete fragment exactly once through overlapping moving windows", async t => {
  const spool = { directory: await scratch(t), segments: [] };
  let first = 7, reads = [];
  const read = async (name, limit, destination) => {
    if (name === "stream.m3u8") return Buffer.from(playlist(first, 12, 3));
    assert.ok(destination);
    reads.push(name);
    const bytes = Buffer.from(name);
    return spoolAsset(Readable.from([bytes.subarray(0, 4), bytes.subarray(4)]), destination, limit, signal);
  };
  const snapshot = { firstSequence: 7, snapshotSegments: 159 };
  let rendition;
  for (; first <= 161; first += 11) {
    rendition = await captureRendition(read, level, 3, snapshot, signal, spool);
    if (rendition) break;
  }
  const sequences = Array.from({ length: 159 }, (_, index) => index + 7);
  assert.deepEqual(reads, [initFile, ...sequences.map(fragment)]);
  assert.deepEqual(rendition.segments.map(({ sequence }) => sequence), sequences);
  for (const { name, bytes, file } of rendition.segments) {
    assert.equal(bytes, undefined);
    assert.deepEqual(file, { size: name.length, sha256: digest(name) });
  }
  assert.equal(await readFile(join(spool.directory, fragment(165)), "utf8"), fragment(165));
});

test("a window sliding past the first uncaptured sequence fails closed", async t => {
  const spool = { directory: await scratch(t), segments: [] };
  const read = async name => {
    assert.equal(name, "stream.m3u8");
    return Buffer.from(playlist(8, 12));
  };
  await assert.rejects(captureRendition(read, level, 2, { firstSequence: 7, snapshotSegments: 159 }, signal, spool),
    /passed uncaptured sequence 7/u);
  const outside = join(spool.directory, "outside");
  await assert.rejects(spoolAsset(Readable.from([Buffer.alloc(3), Buffer.alloc(3)]), outside, 5, signal),
    /publication byte limit/u);
});

function audioExample() {
  const stream = { codec_name: "aac", profile: "LC", sample_rate: "48000", channels: 1 };
  const packetHash = value => `SHA256:${digest(value)}`;
  const dts = index => Math.round(index * 1024 / 48);
  const sourcePackets = Array.from({ length: 282 }, (_, i) => ({
    dts: dts(i), pts: dts(i), duration: 21, data_hash: packetHash(String(i)), flags: "K__",
  }));
  const input = { keyframes: [{ dtsSeconds: 0.021 }, { dtsSeconds: 2.021 }, { dtsSeconds: 4.021 }],
    audio: { stream: { ...stream, time_base: "1/1000", extradata_hash: packetHash("sourceASC") }, packets: sourcePackets } };
  function segments(bounds, offsetMs, extradataHash) {
    return bounds.map(([from, to], i) => ({
      sequence: 7 + i, videoDtsSeconds: 0.021 + i * 2 + offsetMs / 1000,
      audio: { stream: { ...stream, time_base: "1/48000", extradata_hash: packetHash(extradataHash) },
        packets: sourcePackets.slice(from, to).map((row, index) => ({
          ...row, dts: (row.dts + offsetMs) * 48, pts: (row.pts + offsetMs) * 48,
          duration: (dts(from + index + 1) - row.dts) * 48,
        })) },
    }));
  }
  return { input, stock: segments([[0, 95], [95, 189]], 0, "sourceASC"),
    sapflow: segments([[1, 94], [94, 188]], -21, "nativeASC") };
}

test("AAC verification accepts explicit live edges and different segment splits on the same video clock", () => {
  const { input, stock, sapflow } = audioExample();
  stock[0].audio.packets[0].side_data_list = [{ side_data_type: "Skip Samples", skip_samples: 1024, discard_padding: 0 }];
  const ffmpeg = verifyPackagedAudio(input, stock), native = verifyPackagedAudio(input, sapflow);
  assert.deepEqual(ffmpeg.interior, native.interior);
  assert.equal(ffmpeg.interior.accessUnits, 187);
  assert.equal(ffmpeg.edges.preKeyAccessUnits, 1);
  assert.equal(native.edges.omittedPreKeyAccessUnits, 1);
  assert.equal(native.edges.omittedTerminalStraddlingAccessUnits, 1);
  assert.equal(native.edges.afterWindowAccessUnits, 93);
  assert.deepEqual(ffmpeg.edges.trim, [{ sourceIndex: 0, discard: false, skipSamples: 1024, discardPadding: 0 }]);
  assert.notEqual(ffmpeg.config.extradataSha256, native.config.extradataSha256);
  assert.deepEqual(ffmpeg.splits.map(row => row.accessUnits), [95, 94]);
  assert.deepEqual(native.splits.map(row => row.firstSourceIndex), [1, 94]);
});

test("AAC verification rejects interior data, coverage, clock and trim defects", () => {
  const { input, stock, sapflow } = audioExample();
  for (const [change, message] of [
    [packets => packets[1].data_hash = packets[0].data_hash, /Changed, missing or reordered AAC/u],
    [packets => packets.splice(4, 1), /AAC gap or overlap/u],
    [packets => packets[2].pts += 96, /AAC clock differs/u],
    [packets => packets[1].duration -= 96, /AAC gap or overlap/u],
    [packets => packets[3].flags = "KD_", /trim affects interior/u],
  ]) {
    const segments = structuredClone(stock);
    change(segments[0].audio.packets);
    assert.throws(() => verifyPackagedAudio(input, segments), message);
  }
  const shortTail = structuredClone(sapflow);
  shortTail[1].audio.packets.at(-1).duration = 1;
  assert.throws(() => verifyPackagedAudio(input, shortTail), /last access unit does not cover/u);
  sapflow[1].audio.packets.pop();
  assert.throws(() => verifyPackagedAudio(input, sapflow), /missing interior access units/u);
});

test("AAC rejection retains effective source matches and distinguishes absent probe durations from explicit zero", () => {
  const { input, stock } = audioExample();
  delete stock[0].audio.packets[23].duration;
  stock[1].audio.packets.at(-1).duration = 0;
  const result = packagedAudioResult(input, stock);
  assert.equal(result.ok, false);
  assert.equal(result.evidence.failure.sequence, 7);
  assert.equal(result.evidence.failure.packetIndex, 23);
  assert.equal(result.evidence.failure.stream.timeBase, "1/48000");
  assert.equal(result.evidence.durationExamples.missing.nextDtsDeltaSeconds, 0.021);
  assert.equal(result.evidence.durationExamples.zero.nextDtsDeltaSeconds, null);
  assert.deepEqual(result.evidence.durations,
    { reportedPositive: 187, missing: 1, zero: 1, invalid: 0, nextDtsInferenceAvailable: 1 });
  assert.equal(result.evidence.firstMatch.sourceIndex, 0);
  assert.equal(result.evidence.lastMatch.sourceIndex, 188);
  assert.equal(result.evidence.matchedAccessUnits, 189);
});

test("AAC verification uses durations from matching fMP4 samples", () => {
  const { input, stock } = audioExample();
  for (const { audio } of stock) {
    audio.stream.id = "0x2";
    audio.raw = { trackId: 2, timeScale: 48000, samples: audio.packets.map((packet, index) => {
      packet.size = "8";
      const { dts, pts, duration, data_hash: hash } = packet;
      return { dts, pts, duration, size: 8, offset: index * 8, sha256: hash.slice("SHA256:".length) };
    }) };
  }
  delete stock[0].audio.packets[0].duration;
  stock[1].audio.packets[1].duration += 128;
  const result = packagedAudioResult(input, stock);
  assert.equal(result.ok, true);
  assert.equal(result.sampleTable.rawAccessUnits, 189);
  assert.equal(result.sampleTable.matchingDemuxAccessUnits, 189);
  assert.equal(result.sampleTable.missingDemuxDurations, 1);
  assert.equal(result.sampleTable.differentDemuxDurations, 1);
  assert.equal(result.sampleTable.first.duration, 1008);

  for (const [change, message] of [
    [samples => samples[1].sha256 = samples[0].sha256, /AAC payload or timestamps differ/u],
    [samples => samples[1].dts++, /AAC payload or timestamps differ/u],
    [samples => samples[1].size++, /AAC payload or timestamps differ/u],
    [samples => samples.pop(), /AAC access-unit count differs/u],
  ]) {
    const segments = structuredClone(stock);
    change(segments[0].audio.raw.samples);
    const rejection = packagedAudioResult(input, segments);
    assert.equal(rejection.ok, false);
    assert.match(rejection.error, message);
    assert.equal(rejection.sampleTable.matchingDemuxAccessUnits, 188);
  }
});

test("AAC rejection distinguishes a missing at-key access unit, a safe pre-key omission and an unknown profile", () => {
  const { input, sapflow } = audioExample();
  input.firstVideoPacketPosition = "543";
  input.audio.packets[1].pos = "500";
  sapflow[0].audio.packets.shift();
  const missing = packagedAudioResult(input, sapflow);
  assert.equal(missing.ok, false);
  assert.equal(missing.evidence.videoOffsetSeconds, -0.021);
  assert.equal(missing.evidence.firstMatch.sourceIndex, 2);
  assert.equal(missing.evidence.interiorStart, 1);
  assert.equal(missing.evidence.sourceEdges.find(row => row.index === 1).position, "500");
  assert.equal(missing.evidence.firstVideoPacketPosition, "543");

  delete sapflow[1].audio.stream.profile;
  const unknown = packagedAudioResult(input, sapflow);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.evidence.failure.sequence, 8);
  assert.equal(unknown.evidence.failure.stream.profile, null);
  assert.equal(unknown.evidence.lastMatch.sourceIndex, 187);
});

test("packaged AAC opt-in requires the live audience profile before checking tools", () => {
  const path = fileURLToPath(new URL("./support/prepare-live-boundary-packagers.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [path, "--output", "unused", "--verify-packaged-audio"], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--verify-packaged-audio requires --live-audience/u);
});

for (const sourceSeconds of [64, 320]) test(`audience loader retains the ${sourceSeconds}s manifest's exact file identities`, async t => {
  const directory = await scratch(t);
  const count = sourceSeconds / 2 - 1;
  const inputs = [level, { name: "uhd", width: 3840, height: 2160 }].map(dimensions => ({
    ...dimensions, sha256: digest(dimensions.name), audioSha256: digest("common-audio"),
    keyframes: Array.from({ length: count + 1 }, (_, index) => ({
      sha256: digest(`${dimensions.name}-${index}`), dtsSeconds: index * 2,
    })),
  }));
  const renditions = inputs.map(({ name, keyframes }, index) => ({
    name, sourceTargetDuration: 2, playlistSha256: digest(playlist(7, count)),
    initFile, initSha256: digest(initFile), initBytes: initFile.length,
    segments: keyframes.slice(0, count).map(({ sha256, dtsSeconds }, i) => ({
      name: fragment(i + 7), sequence: i + 7, duration: 2, bytes: index + 1, sha256: digest(Buffer.alloc(index + 1, i)),
      keyframeSha256: sha256, firstVideoDtsSeconds: dtsSeconds,
    })),
  }));
  const master = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS",
    "#EXT-X-STREAM-INF:BANDWIDTH=4,RESOLUTION=1280x720,FRAME-RATE=30", "hd/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=8,RESOLUTION=3840x2160,FRAME-RATE=30", "uhd/index.m3u8", ""].join("\n");
  const masterSha256 = digest(master);
  const manifest = {
    version: 1, profile: "adaptive-audience", sourceSeconds, snapshotSegments: count, firstSequence: 7, segmentSeconds: 2, frameRate: 30,
    masterSha256, inputs, fixtureSha256ByPackager: { ffmpeg: fixtureDigest(masterSha256, renditions) },
    publications: { ffmpeg: renditions, sapflow: renditions.map(row => ({ ...row, sourceTargetDuration: 3 })) },
    tools: Object.fromEntries(["sapflow", "rtmp-publish", "ffmpeg", "ffprobe"].map(name => [name, {
      sha256: digest(name), version: `${name} version fixture`,
    }])),
  };
  await mkdir(join(directory, "ffmpeg"));
  await writeFile(join(directory, "ffmpeg", "master.m3u8"), master);
  for (const [index, { name, segments }] of renditions.entries()) {
    const rendition = join(directory, "ffmpeg", name);
    await mkdir(rendition);
    await writeFile(join(rendition, "index.m3u8"), playlist(7, count));
    await writeFile(join(rendition, initFile), initFile);
    for (const [i, segment] of segments.entries()) await writeFile(join(rendition, segment.name), Buffer.alloc(index + 1, i));
  }
  const manifestPath = join(directory, "fixture.json");
  await writeFile(manifestPath, JSON.stringify(manifest));
  const { media, objectIdsByFragment } = await loadLiveAudiencePackagerFixture(manifestPath, "ffmpeg");
  assert.equal(media.durationSeconds, sourceSeconds - 2);
  assert.equal(media.sha256, manifest.fixtureSha256ByPackager.ffmpeg);
  assert.equal(media.objects.length, 2 * (count + 1));
  assert.equal(objectIdsByFragment.size, 2 * count);
  assert.deepEqual(media.objects.at(-1), [1, count + 6, 2]);
  await writeFile(join(directory, "ffmpeg", "uhd", fragment(count + 6)), Buffer.alloc(2, 255));
  await assert.rejects(loadLiveAudiencePackagerFixture(manifestPath, "ffmpeg"), /file SHA-256 changed/u);
});
