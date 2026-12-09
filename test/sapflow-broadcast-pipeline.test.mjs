import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { startSapflowBroadcastPipeline } from "../src/sapflow-broadcast-pipeline.mjs";
import { validateSapflowOrigin, parseSapflowMedia } from "../src/sapflow-hls.mjs";

const firstPrefix = "aaaaaaaaaaaa", secondPrefix = "bbbbbbbbbbbb";
const sourcePath = "/live/event-pilot/";
const master = '#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=2600000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720\nstream.m3u8\n';
const media = (prefix, sequence, extra, { firstDiscontinuity = false } = {}) =>
  `#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${sequence}\n#EXT-X-DISCONTINUITY-SEQUENCE:0\n` +
  `#EXT-X-MAP:URI="${prefix}_init.mp4"\n` + (firstDiscontinuity ? "#EXT-X-DISCONTINUITY\n" : "") +
  `#EXTINF:2.00000,\n${prefix}_seg${sequence}.mp4\n` + (extra ? `#EXTINF:2.00000,\n${prefix}_seg${sequence + 1}.mp4\n` : "");

async function until(predicate, message) {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await pause(20);
  }
  assert.fail(message);
}

test("Sapflow publication holds a complete snapshot across a partial refresh and rebases a new presentation after restarting", { timeout: 15_000 }, async (t) => {
  const mediaDir = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-sapflow-source-"));
  const requests = new Map();
  let source, missing = null, pipeline;
  const origin = createServer((req, res) => {
    assert.ok(req.url.startsWith(sourcePath));
    const name = req.url.slice(sourcePath.length);
    requests.set(name, (requests.get(name) ?? 0) + 1);
    if (!source || name === missing) { res.writeHead(404).end(); return; }
    if (name === "index.m3u8") res.end(master);
    else if (name === "stream.m3u8") res.end(source);
    else { assert.match(name, /^(?:a{12}|b{12})_(?:init|seg\d+)\.mp4$/u); res.end(name); }
  });
  t.after(async () => {
    try { await pipeline?.close(); }
    finally {
      origin.closeAllConnections();
      if (origin.listening) await new Promise(done => origin.close(done));
      await rm(mediaDir, { recursive: true, force: true });
    }
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const options = { origin: `http://127.0.0.1:${origin.address().port}${sourcePath}`, mediaDir, publicationIntervalMs: 30 };
  const localMedia = () => readFile(join(mediaDir, "stream.m3u8"), "utf8");
  pipeline = await startSapflowBroadcastPipeline(options);
  await assert.rejects(pipeline.ready({ timeoutMs: 70 }), /startup deadline/u);
  await assert.rejects(startSapflowBroadcastPipeline(options), /exclusive lease/u);

  source = media(firstPrefix, 7, false).replace("#EXT-X-MEDIA-SEQUENCE:7", "#EXT-X-MEDIA-SEQUENCE:6")
    .replace("#EXTINF:2.00000,", "#EXT-X-GAP\n#EXTINF:2.00000,\ngap.mp4\n#EXTINF:2.00000,");
  await pipeline.ready({ timeoutMs: 2000 });
  const original = await localMedia();
  assert.match(original, /#EXT-X-MEDIA-SEQUENCE:7\b/u);
  assert.doesNotMatch(original, /gap\.mp4/u);
  assert.equal(requests.has("gap.mp4"), false);
  assert.equal(await readFile(join(mediaDir, `${firstPrefix}_seg7.mp4`), "utf8"), `${firstPrefix}_seg7.mp4`);

  source = media(firstPrefix, 7, true).replace("seg7.mp4", "seg42.mp4");
  await until(() => pipeline.metrics().hls.state === "publication-error", "did not reject the changed segment context");
  assert.equal(await localMedia(), original);
  assert.equal(requests.has(`${firstPrefix}_seg42.mp4`), false);

  missing = `${firstPrefix}_seg8.mp4`;
  source = media(firstPrefix, 7, true);
  await until(() => pipeline.metrics().hls.state === "upstream-unavailable", "did not observe the incomplete candidate");
  assert.equal(await localMedia(), original);
  missing = null;
  const advanced = await until(async () => {
    const text = await localMedia();
    return text.includes(`${firstPrefix}_seg8.mp4`) && text;
  }, "did not publish the completed candidate");
  assert.equal(requests.get(`${firstPrefix}_seg7.mp4`), 1);
  await pipeline.close();

  source = null;
  pipeline = await startSapflowBroadcastPipeline(options);
  await assert.rejects(pipeline.ready({ timeoutMs: 70 }), /startup deadline/u);
  assert.equal(await localMedia(), advanced);
  source = media(secondPrefix, 7, true, { firstDiscontinuity: true });
  await pipeline.ready({ timeoutMs: 2000 });
  const recovered = await localMedia();
  const publicMedia = parseSapflowMedia(recovered.replace(/^# relayswarm-sapflow:[^\n]+\n/mu, ""));
  assert.deepEqual([publicMedia.firstSequence, publicMedia.lastSequence, publicMedia.lastDiscontinuity], [9, 10, 1]);
  assert.equal(await readFile(join(mediaDir, `${firstPrefix}_seg8.mp4`), "utf8"), `${firstPrefix}_seg8.mp4`);
  await pipeline.close();
  pipeline = await startSapflowBroadcastPipeline(options);
  await pipeline.ready({ timeoutMs: 2000 });
  assert.equal(await localMedia(), recovered);
  assert.equal(pipeline.metrics().publications, 0);
  assert.equal(requests.get(`${secondPrefix}_seg7.mp4`), 1);
});

test("Sapflow origin validation rejects alternate endpoints and credentials", () => {
  assert.equal(validateSapflowOrigin("http://[::1]:8888/live/event-pilot").pathname, sourcePath);
  for (const origin of ["http://127.1:8888/live/event-pilot", "http://127.0.0.1/live/event-pilot",
    "http://name:secret@127.0.0.1:8888/live/event-pilot", "http://127.0.0.1:8888/live/event-pilot/?a=b",
    "http://127.0.0.1:8888/live/event-pilot/../event-other", "https://127.0.0.1:8888/live/event-pilot"]) {
    assert.throws(() => validateSapflowOrigin(origin), /loopback/u);
  }
});
