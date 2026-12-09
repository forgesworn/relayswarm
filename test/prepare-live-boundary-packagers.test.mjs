import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { captureRendition, fixtureDigest, loadLiveAudiencePackagerFixture,
  spoolAsset } from "./support/prepare-live-boundary-packagers.mjs";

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
