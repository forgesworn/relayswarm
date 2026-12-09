import { link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { fixturePlaylistSegments } from "../playback-qualification-fixture.mjs";

const initialSegments = 8;
const playlistSegments = 12;

function mediaPlaylist(segments, segmentSeconds, init) {
  return [
    "#EXTM3U",
    `#EXT-X-VERSION:${init ? 7 : 3}`,
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-TARGETDURATION:${segmentSeconds}`,
    `#EXT-X-MEDIA-SEQUENCE:${segments[0].sequence}`,
    ...(init ? [`#EXT-X-MAP:URI="${init}"`] : []),
    ...segments.flatMap(({ path, duration = segmentSeconds }) => [`#EXTINF:${duration.toFixed(6)},`, path]),
    "",
  ].join("\n");
}

// Each arm starts from the same immutable encode, with its own sliding media playlists.
export async function createPacedPlaybackFixture(encoded, { signal } = {}) {
  const { directory: source, manifest, media, objectIdsByPath, objectIdsByFragment } = encoded;
  const { segmentSeconds } = media;
  if (segmentSeconds !== 2) throw new Error("Paced playback requires two-second segments.");
  signal?.throwIfAborted();
  const renditions = encoded.renditionPlaylists ?? await Promise.all(media.renditions.map(async ({ name }) => {
    const playlist = await readFile(join(source, name, "index.m3u8"), "utf8");
    return { name, segments: fixturePlaylistSegments(playlist) };
  }));
  const segments = renditions[0]?.segments ?? [];
  const totalSegments = segments.length;
  if (renditions.length !== 2 || totalSegments <= initialSegments ||
      renditions.some(rendition => rendition.segments.length !== totalSegments ||
        rendition.segments.some(({ sequence }, index) => sequence !== segments[index].sequence))) {
    throw new Error("Paced playback requires two aligned renditions with spare segments.");
  }

  const directory = await mkdtemp(join(dirname(source), "relayswarm-paced-playback-"));
  const controller = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const segmentMs = segmentSeconds * 1000;
  let startedAt = null, publishedSegments = initialSegments, error = null, publication, cleanup;
  const timeline = [];

  function snapshot() {
    return {
      publicationEpochMs: startedAt === null ? null : performance.timeOrigin + startedAt,
      segmentMs, publishedSegments, totalSegments, exhausted: publishedSegments === totalSegments,
      error, timeline: timeline.map(row => ({ ...row })),
    };
  }

  function record(at, due) {
    timeline.push({
      atEpochMs: performance.timeOrigin + at,
      publishedSegments,
      firstSequence: segments[Math.max(0, publishedSegments - playlistSegments)].sequence,
      lastSequence: segments[publishedSegments - 1].sequence,
      driftMs: at - due,
    });
  }

  async function publish(count) {
    const first = Math.max(0, count - playlistSegments);
    // Prepare both lists before replacing either. Each replacement is atomic.
    for (const { name, init, segments } of renditions) {
      await writeFile(join(directory, name, "index.m3u8.tmp"), mediaPlaylist(segments.slice(first, count), segmentSeconds, init));
    }
    lifetime.throwIfAborted();
    const writes = await Promise.allSettled(renditions.map(({ name }) =>
      rename(join(directory, name, "index.m3u8.tmp"), join(directory, name, "index.m3u8"))));
    for (const result of writes) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  async function advance() {
    try {
      while (publishedSegments < totalSegments) {
        const due = startedAt + (publishedSegments - initialSegments + 1) * segmentMs;
        for (let remaining = due - performance.now(); remaining > 0; remaining = due - performance.now()) {
          await setTimeout(Math.ceil(remaining), undefined, { signal: lifetime });
        }
        lifetime.throwIfAborted();
        await publish(publishedSegments + 1);
        publishedSegments++;
        record(performance.now(), due);
      }
    } catch (cause) {
      if (!lifetime.aborted || (cause !== lifetime.reason && cause?.cause !== lifetime.reason)) error = "playlist-publication-failed";
    }
  }

  function start() {
    lifetime.throwIfAborted();
    if (startedAt !== null) throw new Error("Paced playback has already started.");
    startedAt = performance.now();
    record(startedAt, startedAt);
    publication = advance();
    return snapshot();
  }

  function close() {
    controller.abort();
    cleanup ??= (async () => {
      await publication;
      await rm(directory, { recursive: true, force: true });
    })();
    return cleanup;
  }

  try {
    await link(join(source, manifest), join(directory, manifest));
    for (const { name, init, segments } of renditions) {
      await mkdir(join(directory, name));
      if (init) await link(join(source, name, init), join(directory, name, init));
      for (const { path } of segments) {
        lifetime.throwIfAborted();
        await link(join(source, name, path), join(directory, name, path));
      }
    }
    await publish(initialSegments);
    lifetime.throwIfAborted();
    return { directory, manifest, media: { ...media, kind: "live" }, objectIdsByPath, objectIdsByFragment, start, snapshot, close };
  } catch (cause) {
    await close();
    throw cause;
  }
}
