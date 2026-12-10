import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startDemoServer } from "../../demo/server.mjs";
import { verifySegmentCommitment } from "../../src/browser/segment-commitment.mjs";
import { observeLiveAdaptiveIngest } from "./live-adaptive-ingest-browser.mjs";

const manifest = "master.m3u8";
const playlist = "index.m3u8";
const initialSegments = 6;
const windowSegments = 24;
const epochMs = () => performance.timeOrigin + performance.now();
const hash = body => createHash("sha256").update(body).digest("hex");

// The same ladder is declared for both packagers. Playback selects each level
// explicitly. The ceilings cover the fixture's allowed full segments.
function master(renditions) {
  return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS",
    ...renditions.flatMap(({ name, width, height }, index) => [
      `#EXT-X-STREAM-INF:BANDWIDTH=${index === 0 ? 17_476_267 : 34_952_534},RESOLUTION=${width}x${height},FRAME-RATE=30`,
      `${name}/${playlist}`,
    ]), ""].join("\n");
}

export async function createLiveAdaptiveIngestPublication({ scratch, inputs, chrome, signal, writeMediaPlaylist, verifyVideo }) {
  signal.throwIfAborted();
  const root = await mkdtemp(join(scratch, "live-ingest-"));
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const published = new Map(), signed = new Map(), windows = [], firstVideoDts = [];
  let demo, browser, closing, publishedCount = 0;

  async function verifyRenderedObject({ path, level, sequence, discontinuity, bytes }, startEpochMs) {
    const object = published.get(path);
    if (!object || object.publishedAtEpochMs <= startEpochMs + 2) return false;
    assert.deepEqual([level, sequence, discontinuity, bytes], [object.level, object.sequence, 0, object.bytes]);
    if (signed.has(path)) return true;
    const readSignal = AbortSignal.any([lifetime, AbortSignal.timeout(6000)]);
    const params = new URLSearchParams({ path, level, sequence, cc: discontinuity });
    const [session, commitment, body] = await Promise.all([
      fetch(new URL("/session.json", demo.base), { signal: readSignal }),
      fetch(new URL(`/commitment?${params}`, demo.base), { signal: readSignal }),
      fetch(new URL(path, demo.base), { signal: readSignal }),
    ]);
    assert.deepEqual([session.status, commitment.status, body.status], [200, 200, 200]);
    assert.equal(Number(body.headers.get("content-length")), bytes);
    const { streamEvent, swarmId } = await session.json();
    const event = await commitment.json();
    const digest = createHash("sha256");
    let count = 0;
    for await (const chunk of body.body) {
      count += chunk.length;
      assert.ok(count <= bytes, "The published body exceeded its witnessed size.");
      digest.update(chunk);
    }
    const witness = verifySegmentCommitment(event, { streamEvent, swarmId, key: hash(`${swarmId}\n${path}`),
      context: { frag: { level, sn: sequence, cc: discontinuity } }, maxSegmentBytes: 8 * 1024 * 1024 });
    assert.equal(witness?.size, count, "The commitment must authenticate the exact fragment size.");
    assert.equal(witness.sha256, object.sha256, "The committed object differs from the live packager output.");
    assert.equal(digest.digest("hex"), object.sha256, "The served body differs from the live packager output.");
    signed.set(path, { ...object, streamEventId: streamEvent.id, commitmentId: event.id });
    return true;
  }

  async function update(spools) {
    lifetime.throwIfAborted();
    const rungs = inputs.map(input => spools.get(input));
    const count = Math.min(...rungs.map(rung => rung.segments.length));
    if (count <= publishedCount || (!browser && count < initialSegments)) return;
    const cutoff = Math.max(0, count - windowSegments);
    const candidate = [];
    for (const [level, input] of inputs.entries()) {
      const { name } = input;
      const { directory, init, initFile, segments } = rungs[level];
      if (!publishedCount) await link(join(directory, initFile), join(root, name, initFile));
      for (const segment of segments.slice(publishedCount, count)) {
        const firstVideoDtsSeconds = await verifyVideo({ input, directory, init, initFile, segment, epoch: firstVideoDts[level], signal: lifetime });
        assert.ok(Number.isFinite(firstVideoDtsSeconds), "The live segment requires a verified video clock.");
        firstVideoDts[level] ??= firstVideoDtsSeconds;
        await link(join(directory, segment.name), join(root, name, segment.name));
        candidate.push({ path: `/media/${name}/${segment.name}`, level, sequence: segment.sequence, bytes: segment.file.size,
          sha256: segment.file.sha256, firstVideoDtsSeconds });
      }
      const window = segments.slice(cutoff, count);
      await writeFile(join(root, name, playlist + ".tmp"), writeMediaPlaylist(initFile, window, window[0].sequence));
    }
    const length = count - publishedCount;
    for (let index = 0; index < length; index++) {
      const low = candidate[index], high = candidate[index + length];
      assert.equal(low.sequence, high.sequence, "Both renditions must publish the same source GOP.");
      assert.ok(Math.abs(low.firstVideoDtsSeconds - high.firstVideoDtsSeconds) <= 0.002, "The live rendition clocks are outside 2 ms.");
    }
    // Both complete renditions are available before either playlist advances.
    // The file publisher still gives each playlist its own atomic replacement.
    lifetime.throwIfAborted();
    const replaced = await Promise.allSettled(inputs.map(({ name }) => rename(join(root, name, playlist + ".tmp"), join(root, name, playlist))));
    const failed = replaced.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    const publishedAtEpochMs = epochMs();
    windows.push({ firstSequence: rungs[0].segments[cutoff].sequence, lastSequence: rungs[0].segments[count - 1].sequence, publishedAtEpochMs });
    for (const object of candidate) published.set(object.path, { ...object, publishedAtEpochMs });
    publishedCount = count;

    if (!browser) {
      await writeFile(join(root, manifest), master(inputs), { flag: "wx" });
      demo = await startDemoServer({ mediaDir: root, manifest, iceServers: [], playbackQualification: true });
      browser = observeLiveAdaptiveIngest({ demoUrl: demo.base, chrome, signal: lifetime, acceptRenderedObject: verifyRenderedObject });
      // The capture reader must keep publishing while the browser observes it.
      browser.catch(() => {});
    }
  }

  async function finish() {
    assert.ok(browser, "Both packager renditions must advance far enough to start playback.");
    const playback = await browser;
    const stillAdvancing = ["low", "high"].every((stage, level) => {
      const rendered = playback.rendered[stage];
      const row = signed.get(rendered?.object.path);
      return row?.level === level && row.streamEventId === playback.eventId &&
        rendered.last.atEpochMs + 2 < windows.at(-1).publishedAtEpochMs;
    });
    return { ok: playback.ok && stillAdvancing, stillAdvancing,
      publishedWindows: windows, playback, signedObjects: [...signed.values()] };
  }

  function close() {
    closing ??= (async () => {
      controller.abort();
      try { await browser?.catch(() => {}); }
      finally {
        try { await demo?.close(); }
        finally { await rm(root, { recursive: true, force: true }); }
      }
    })();
    return closing;
  }

  try {
    for (const { name } of inputs) await mkdir(join(root, name));
    return { update, finish, close };
  } catch (error) {
    await close();
    throw error;
  }
}
