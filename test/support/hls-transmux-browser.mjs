import assert from "node:assert/strict";

export async function observeTransmux(page, context, workerUrl, abortAsset, witness) {
  Object.assign(witness, { nativeWorkers: 0, abortedAssetRequests: 0, playback: null });
  page.on("worker", worker => { if (worker.url() === workerUrl) witness.nativeWorkers++; });
  if (abortAsset) {
    await context.route(workerUrl, async route => {
      await route.abort("failed");
      witness.abortedAssetRequests++;
    });
  }
  await page.addInitScript((url) => {
    const state = { created: 0, workerErrors: 0, firstFrame: null, lastFrame: null, videoResults: [] };
    globalThis.Worker = new Proxy(globalThis.Worker, {
      construct(target, args, newTarget) {
        const worker = Reflect.construct(target, args, newTarget);
        if (args[0] !== url) return worker;
        state.created++;
        worker.addEventListener("error", () => { state.workerErrors++; });
        worker.addEventListener("message", ({ data: message }) => {
          if (message?.event !== "transmuxComplete" || state.videoResults.length >= 64) return;
          const { chunkMeta, remuxResult } = message.data ?? {};
          const video = remuxResult?.video;
          const bytes = (video?.data1?.byteLength ?? 0) + (video?.data2?.byteLength ?? 0);
          if (bytes > 0 && Number.isSafeInteger(chunkMeta?.sn) && Number.isSafeInteger(chunkMeta.level) &&
            Number.isFinite(video.startPTS) && Number.isFinite(video.endPTS) && video.endPTS > video.startPTS) {
            state.videoResults.push({ level: chunkMeta.level, sequence: chunkMeta.sn, bytes,
              startPTS: video.startPTS, endPTS: video.endPTS, presented: false });
          }
        });
        return worker;
      },
    });
    let frameId, video;
    document.addEventListener("click", ({ isTrusted, target }) => {
      if (!isTrusted || target.id !== "start" || video) return;
      video = document.querySelector("video");
      function observeFrame(_now, { mediaTime, presentedFrames, width, height }) {
        const sample = { mediaTime, presentedFrames, width, height };
        state.firstFrame ??= sample;
        state.lastFrame = sample;
        for (const result of state.videoResults) {
          if (mediaTime >= result.startPTS && mediaTime < result.endPTS) result.presented = true;
        }
        frameId = video.requestVideoFrameCallback(observeFrame);
      }
      frameId = video.requestVideoFrameCallback(observeFrame);
    }, { capture: true });
    window.readTransmuxPlayback = (stop = false) => {
      if (stop && frameId !== undefined) video.cancelVideoFrameCallback(frameId);
      const player = window.relaySwarmDemo?.report().player;
      const originObjects = player?.fragments.filter(frag => frag.source === "origin" && frag.size > 0 &&
        frag.size === frag.statsLoaded && frag.size === frag.rangeEnd - frag.rangeStart)
        .map(({ level, sequence }) => `${level}/${sequence}`) ?? [];
      const presentedWorkerObjects = new Set(state.videoResults.filter(result => result.presented)
        .map(({ level, sequence }) => `${level}/${sequence}`).filter(object => originObjects.includes(object)));
      return { ...state, originObjects: [...new Set(originObjects)], presentedWorkerObjects: [...presentedWorkerObjects],
        fatalErrors: player?.fatalErrors ?? null, nativeError: video?.error?.code ?? null };
    };
  }, workerUrl);
}

export async function verifyTransmux(page, witness, abortAsset) {
  try {
    await page.waitForFunction((failedAsset) => {
      const s = window.readTransmuxPlayback();
      return s.firstFrame && s.lastFrame?.mediaTime > s.firstFrame.mediaTime + 2.1 &&
        s.lastFrame.presentedFrames > s.firstFrame.presentedFrames && s.lastFrame.width > 0 && s.lastFrame.height > 0 &&
        s.originObjects.length >= 2 && (failedAsset ? s.workerErrors > 0 : s.presentedWorkerObjects.length >= 2);
    }, abortAsset, { timeout: 12_000 });
  } finally {
    witness.playback = await page.evaluate(() => window.readTransmuxPlayback(true));
  }
  const { created, workerErrors, videoResults, fatalErrors, nativeError } = witness.playback;
  assert.equal(fatalErrors, 0, "The demo reported a fatal HLS error during the transmux check");
  assert.equal(nativeError, null, "The video element reported a native error during the transmux check");
  assert.equal(created, 1, "The normal player must create one worker using the exact hls.js worker asset URL");
  if (abortAsset) {
    assert.equal(witness.abortedAssetRequests, 1, "The failed-asset test must abort the actual worker script request");
    assert.ok(workerErrors > 0 && videoResults.length === 0, "Playback must recover without video from the aborted worker");
  } else {
    assert.equal(witness.nativeWorkers, 1, "Playwright must observe the native hls.js worker");
    assert.equal(workerErrors, 0, "Normal playback must retain a working worker");
  }
}
