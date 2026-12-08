import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { verifySegmentCommitment } from "../src/browser/segment-commitment.mjs";
import { createHlsPublisher } from "../src/hls-publisher.mjs";
import { createPlaybackQualificationFixture, fixturePlaylistSegments } from "./playback-qualification-fixture.mjs";
import { createPacedPlaybackFixture } from "./support/paced-playback-fixture.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");

test("qualification uses one explicit encoder for version and both renditions and records its digest", {
  skip: process.platform === "win32",
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "relayswarm-encoder-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, "fixture ffmpeg.mjs");
  const script = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
if (process.argv[2] === "-version") {
  console.log("ffmpeg version fixture-custom");
} else {
  const [segmentTemplate, playlist] = process.argv.slice(-2);
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:2"];
  for (let index = 0; index < 12; index++) {
    const path = segmentTemplate.replace("%05d", String(index).padStart(5, "0"));
    writeFileSync(path, "custom encoder: " + path);
    lines.push("#EXTINF:2,", path.split("/").at(-1));
  }
  writeFileSync(playlist, lines.join("\\n") + "\\n");
}
`;
  await writeFile(executable, script, { mode: 0o700 });
  const fixture = await createPlaybackQualificationFixture({ durationSeconds: 24, ffmpegPath: relative(process.cwd(), executable) });
  t.after(() => fixture.close());
  assert.equal(fixture.media.encoder, "ffmpeg version fixture-custom");
  assert.equal(fixture.media.encoderBinarySha256, digest(script));
  for (const name of ["hd", "uhd"]) {
    const path = name + "/segment-00000.ts";
    assert.equal(await readFile(join(fixture.directory, path), "utf8"), "custom encoder: " + path);
  }
});

test("the paced fixture exposes and signs only media in its advancing playlists", async t => {
  const directory = await mkdtemp(join(tmpdir(), "relayswarm-paced-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifest = "master.m3u8";
  const renditions = [{ name: "hd", bandwidth: 500000 }, { name: "uhd", bandwidth: 1000000 }];
  const objectIdsByPath = new Map(), objectIdsByFragment = new Map();
  const playlist = ["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:0"];
  const paths = Array.from({ length: 9 }, (_, index) => `segment-${String(index).padStart(5, "0")}.ts`);
  for (const path of paths) playlist.push("#EXTINF:2.000000,", path);
  await writeFile(join(directory, manifest), "#EXTM3U\n" + renditions.map(({ name, bandwidth }) =>
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth}\n${name}/index.m3u8\n`).join(""));
  for (const [level, { name }] of renditions.entries()) {
    await mkdir(join(directory, name));
    await writeFile(join(directory, name, "index.m3u8"), [...playlist, "#EXT-X-ENDLIST", ""].join("\n"));
    for (const [sequence, path] of paths.entries()) {
      await writeFile(join(directory, name, path), `${name} exact payload ${sequence}`);
      objectIdsByPath.set(`/media/${name}/${path}`, objectIdsByPath.size);
      objectIdsByFragment.set(JSON.stringify([`/media/${name}/index.m3u8`, level, sequence]), objectIdsByFragment.size);
    }
  }

  const source = { directory, manifest, media: { kind: "vod", segmentSeconds: 2, renditions }, objectIdsByPath, objectIdsByFragment };
  const fixture = await createPacedPlaybackFixture(source);
  t.after(() => fixture.close());
  assert.equal(fixture.media.kind, "live");
  assert.equal(fixture.objectIdsByPath, objectIdsByPath);
  assert.equal(fixture.objectIdsByFragment, objectIdsByFragment);
  assert.equal(fixture.snapshot().publicationEpochMs, null);
  assert.equal(fixture.snapshot().publishedSegments, 8);

  const publisher = await createHlsPublisher({ mediaDir: fixture.directory, manifest, pieceCommitments: true });
  const originalMaster = await readFile(join(directory, manifest), "utf8");
  assert.equal((await publisher.playlistSnapshot(`/media/${manifest}`)).bytes.toString("utf8"), originalMaster);
  const future = paths.at(-1), sequence = paths.length - 1;
  const inputs = renditions.map(({ name }, level) =>
    ({ path: `/media/${name}/${future}`, playlist: `/media/${name}/index.m3u8`, level, sequence, discontinuity: 0 }));
  for (const input of inputs) {
    const text = (await publisher.playlistSnapshot(input.playlist)).bytes.toString("utf8");
    assert.deepEqual(fixturePlaylistSegments(text).map(({ path }) => path), paths.slice(0, 8));
    assert.doesNotMatch(text, /#EXT-X-ENDLIST/u);
    await assert.rejects(publisher.media(input.path), { status: 404 });
    await assert.rejects(publisher.commitment(input), { status: 404 });
  }

  const first = fixture.start();
  assert.throws(() => fixture.start(), /already started/u);
  const until = Date.now() + 5000;
  while (!fixture.snapshot().exhausted && !fixture.snapshot().error && Date.now() < until) await setTimeout(25);
  const final = fixture.snapshot();
  assert.equal(final.error, null);
  assert.equal(final.exhausted, true);
  assert.equal(final.publishedSegments, 9);
  assert.deepEqual(final.timeline.map(row => [row.firstSequence, row.lastSequence]), [[0, 7], [0, 8]]);
  assert.ok(final.timeline.at(-1).atEpochMs >= first.publicationEpochMs + 2000);
  assert.ok(final.timeline.at(-1).driftMs >= 0);
  for (const input of inputs) {
    const text = (await publisher.playlistSnapshot(input.playlist)).bytes.toString("utf8");
    assert.deepEqual(fixturePlaylistSegments(text).map(({ path }) => path), paths);
    assert.doesNotMatch(text, /#EXT-X-ENDLIST/u);
    const bytes = await readFile(await publisher.media(input.path));
    const original = await readFile(join(directory, renditions[input.level].name, future));
    assert.deepEqual(bytes, original);
    const proof = verifySegmentCommitment(await publisher.commitment(input), {
      streamEvent: publisher.streamEvent, swarmId: publisher.swarmId, key: digest(`${publisher.swarmId}\n${input.path}`),
      context: { frag: { level: input.level, sn: sequence, cc: 0, type: "main", baseurl: `http://127.0.0.1${input.playlist}` } },
      maxSegmentBytes: 16 * 1024 * 1024,
    });
    assert.equal(proof.v, 3);
    assert.equal(proof.sha256, digest(original));
  }

  await fixture.close();
  await assert.rejects(readFile(join(fixture.directory, manifest)), { code: "ENOENT" });
  const controller = new AbortController();
  const next = await createPacedPlaybackFixture(source, { signal: controller.signal });
  t.after(() => next.close());
  assert.equal(next.start().publishedSegments, 8);
  controller.abort();
  await next.close();
  assert.equal(next.snapshot().publishedSegments, 8);
  assert.equal(next.snapshot().error, null);
  assert.equal(await readFile(join(directory, manifest), "utf8"), originalMaster);
});
