// Playwright serialises this installer for the test page. The ordinary frame
// callback owns scheduling and can supply its existing drop-counter sample.
export function installPlaybackFrameDrops() {
  window.createPlaybackFrameDrops = (video, startEpochMs, cutoffEpochMs) => {
    const brackets = [];
    const baselineDrops = video.getVideoPlaybackQuality().droppedVideoFrames;
    let lastAt = startEpochMs, lastMetadata = null, lastDrops = baselineDrops;
    let samples = 0, omittedBrackets = 0, counterResets = 0;
    const epochMs = value => Number.isFinite(value) ? performance.timeOrigin + value : null;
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
    return {
      observe(now, metadata, droppedVideoFrames, at = epochMs(now)) {
        if (cutoffEpochMs !== undefined && at > cutoffEpochMs) return;
        droppedVideoFrames ??= video.getVideoPlaybackQuality().droppedVideoFrames;
        let bracket;
        samples++;
        if (droppedVideoFrames < lastDrops) counterResets++;
        if (droppedVideoFrames > lastDrops) {
          if (brackets.length < 16) {
            // The bounds show when the browser counter changed between reads.
            // Decoder and display times describe the adjacent presented frames.
            bracket = { before: point(lastAt, lastMetadata, lastDrops), after: point(at, metadata, droppedVideoFrames),
              readyState: video.readyState, bufferedAheadSeconds: bufferedAheadSeconds(), visibility: document.visibilityState };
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
          lastSampleEpochMs: samples ? lastAt : null, unbracketedTerminalDelta: terminalDrops - lastDrops };
      },
    };
  };
}
