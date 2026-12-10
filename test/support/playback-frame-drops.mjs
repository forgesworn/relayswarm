// Playwright serialises this installer for the test page. The ordinary frame
// callback owns scheduling and can supply its existing drop-counter sample.
export function installPlaybackFrameDrops({ sustained = false, captureBurst = false } = {}) {
  window.createPlaybackFrameDrops = (video, startEpochMs, cutoffEpochMs) => {
    const brackets = [];
    const baselineDrops = video.getVideoPlaybackQuality().droppedVideoFrames;
    let lastAt = startEpochMs, lastMetadata = null, lastDrops = baselineDrops;
    let samples = 0, omittedBrackets = 0, counterResets = 0;
    const bucketMs = 1000, bucketCapacity = sustained ? 300 : 32;
    const buckets = Number.isFinite(startEpochMs) && Number.isFinite(cutoffEpochMs) && cutoffEpochMs > startEpochMs ? [] : null;
    let observedDrops = 0, increases = 0;
    let firstIncrease = null, lastIncrease = null;
    let overflowDrops = 0, overflowIncreases = 0, unlocatedDrops = 0, unlocatedIncreases = 0;
    let lastBurstSampleValid = false, burstBucket = -1, burstOnset, burstDrops = 0, nativeBurst = null;
    const epochMs = value => Number.isFinite(value) ? performance.timeOrigin + value : null;
    // An increase read on the closing timestamp belongs to the ending bucket.
    const bucketIndex = at => Math.max(0, Math.ceil((at - startEpochMs) / bucketMs) - 1);
    function point(atEpochMs, metadata, droppedFrames) {
      return { atEpochMs, droppedFrames, ...(metadata && {
        mediaTime: metadata.mediaTime, width: metadata.width, height: metadata.height, presentedFrames: metadata.presentedFrames,
        presentationEpochMs: epochMs(metadata.presentationTime), expectedDisplayEpochMs: epochMs(metadata.expectedDisplayTime),
        processingDurationMs: Number.isFinite(metadata.processingDuration) ? metadata.processingDuration * 1000 : null,
      }) };
    }
    function bufferedAheadSeconds() {
      const { buffered, currentTime } = video;
      for (let index = 0; index < buffered.length; index++) {
        if (buffered.start(index) <= currentTime && buffered.end(index) >= currentTime) return buffered.end(index) - currentTime;
      }
      return 0;
    }
    function recordIncrease(at, metadata, delta) {
      observedDrops += delta;
      increases++;
      if (!Number.isFinite(at) || !Number.isFinite(lastAt) || lastAt < startEpochMs || at < lastAt) {
        unlocatedDrops += delta;
        unlocatedIncreases++;
        return;
      }
      lastIncrease = {
        beforeEpochMs: lastAt, afterEpochMs: at,
        beforeMediaTime: lastMetadata?.mediaTime ?? null, afterMediaTime: metadata?.mediaTime ?? null,
        beforePresentedFrames: lastMetadata?.presentedFrames ?? null, afterPresentedFrames: metadata?.presentedFrames ?? null,
      };
      firstIncrease ??= lastIncrease;

      // Keep the count at that read's bucket and flag any earlier part of the interval.
      const index = bucketIndex(at);
      if (index >= bucketCapacity) {
        overflowDrops += delta;
        overflowIncreases++;
        return;
      }
      const bucket = buckets[index] ??= { index, drops: 0, increases: 0, boundarySpanningDrops: 0 };
      bucket.drops += delta;
      bucket.increases++;
      if (lastAt < startEpochMs + index * bucketMs) bucket.boundarySpanningDrops += delta;
    }
    function observeBurst(at, metadata, count, sampleValid) {
      const index = bucketIndex(at);
      // Both adjoining frames must witness playable UHD. An increase spanning
      // a boundary cannot prove how much of its delta landed in either bucket.
      const eligible = lastBurstSampleValid && sampleValid && at > lastAt && count >= lastDrops &&
        index < bucketCapacity && lastAt >= startEpochMs + index * bucketMs;
      if (!eligible || index !== burstBucket) {
        burstBucket = index;
        burstDrops = 0;
      }
      if (eligible && count > lastDrops) {
        if (burstDrops === 0) burstOnset = point(lastAt, lastMetadata, lastDrops);
        burstDrops += count - lastDrops;
        if (burstDrops >= 8) {
          nativeBurst = { onsetEpochMs: burstOnset.atEpochMs, detectedEpochMs: at, drops: burstDrops,
            before: burstOnset, after: point(at, metadata, count) };
        }
      }
      lastBurstSampleValid = sampleValid;
    }
    return {
      observe(now, metadata, droppedVideoFrames, at = epochMs(now), inViewport = false) {
        if (cutoffEpochMs !== undefined && at > cutoffEpochMs) return;
        droppedVideoFrames ??= video.getVideoPlaybackQuality().droppedVideoFrames;
        let bracket, bufferedAhead;
        if (captureBurst && !nativeBurst && buckets) {
          const visibleUhd = inViewport === true && document.visibilityState === "visible" &&
            metadata?.width >= 3840 && metadata.height >= 2160 && video.readyState >= 3 && !video.paused && !video.seeking;
          if (visibleUhd) bufferedAhead = bufferedAheadSeconds();
          observeBurst(at, metadata, droppedVideoFrames, bufferedAhead > 0 && Number.isFinite(at) && at >= startEpochMs &&
            Number.isSafeInteger(droppedVideoFrames) && droppedVideoFrames >= 0);
        }
        samples++;
        if (droppedVideoFrames < lastDrops) counterResets++;
        if (droppedVideoFrames > lastDrops) {
          if (buckets) recordIncrease(at, metadata, droppedVideoFrames - lastDrops);
          if (brackets.length < 16) {
            // The bounds show when the browser counter changed between reads.
            // Decoder and display times describe the adjacent presented frames.
            bracket = { before: point(lastAt, lastMetadata, lastDrops), after: point(at, metadata, droppedVideoFrames),
              readyState: video.readyState, bufferedAheadSeconds: bufferedAhead ?? bufferedAheadSeconds(), visibility: document.visibilityState };
            brackets.push(bracket);
          } else omittedBrackets++;
        }
        lastAt = at;
        lastMetadata = metadata;
        lastDrops = droppedVideoFrames;
        return bracket;
      },
      snapshot(terminalDrops) {
        return { samples, baselineDrops, counterResets, omittedBrackets, brackets,
          lastSampleEpochMs: samples ? lastAt : null, unbracketedTerminalDelta: terminalDrops - lastDrops,
          ...(captureBurst && { nativeBurst: nativeBurst && { ...nativeBurst } }),
          ...(buckets && { windowTiming: {
            startEpochMs, cutoffEpochMs, bucketMs, bucketCapacity, observedDrops, increases,
            firstIncrease: firstIncrease && { ...firstIncrease }, lastIncrease: lastIncrease && { ...lastIncrease },
            buckets: buckets.filter(Boolean).map(bucket => ({ ...bucket })),
            overflowDrops, overflowIncreases, unlocatedDrops, unlocatedIncreases,
          } }) };
      },
    };
  };
}
