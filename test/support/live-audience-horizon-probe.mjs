// Serialised by Playwright and called by the existing qualification-only hook
// before hls.js loads its source. Preserve stock ABR and the loader.
export function installLiveAudienceHorizon({ capAudience, recordLadder }) {
  const limit = 96, loads = [], emergencyAborts = [];
  let player, initial, mounts = 0, dropped = 0, fatalErrors = 0;
  const finite = value => Number.isFinite(value) ? value : null;
  const config = hls => ({ maxBufferLength: hls.config.maxBufferLength, maxMaxBufferLength: hls.config.maxMaxBufferLength,
    liveSyncDuration: hls.config.liveSyncDuration, autoLevelEnabled: hls.autoLevelEnabled, enableWorker: hls.config.enableWorker });
  window.observeQualificationStartup = (hls, events) => {
    mounts++;
    player = hls;
    if (capAudience) {
      hls.config.maxBufferLength = 6;
      hls.config.maxMaxBufferLength = 6;
    }
    initial = config(hls);
    const { publicationEpochMs, cutoffEpochMs } = window.playbackQualificationBounds;
    if (recordLadder) {
      hls.on(events.ERROR, (_event, error) => {
        const atEpochMs = performance.timeOrigin + performance.now();
        if (player === hls && error.fatal && publicationEpochMs <= atEpochMs && atEpochMs <= cutoffEpochMs) fatalErrors++;
      });
      hls.on(events.FRAG_LOAD_EMERGENCY_ABORTED, (_event, { frag, part }) => {
        const atEpochMs = performance.timeOrigin + performance.now();
        if (player !== hls || atEpochMs < publicationEpochMs || atEpochMs > cutoffEpochMs ||
            part || frag?.type !== "main" || !Number.isSafeInteger(frag.sn)) return;
        if (emergencyAborts.length >= limit) { dropped++; return; }
        emergencyAborts.push({ atEpochMs, sequence: frag.sn, level: frag.level, discontinuity: frag.cc });
      });
    }
    hls.on(events.FRAG_LOADING, (_event, { frag, part }) => {
      const atEpochMs = performance.timeOrigin + performance.now();
      if (player !== hls || atEpochMs < publicationEpochMs || atEpochMs > cutoffEpochMs ||
          part || frag?.type !== "main" || !Number.isSafeInteger(frag.sn)) return;
      if (loads.length >= limit) { dropped++; return; }
      const video = hls.media;
      const playing = video?.readyState >= 3 && !video.paused && !video.seeking;
      const currentTime = Number.isFinite(video?.currentTime) ? video.currentTime : null;
      const loadingStart = frag.stats?.loading?.start;
      const loaderStart = Number.isFinite(loadingStart) && loadingStart > 0 ? performance.timeOrigin + loadingStart : null;
      const level = recordLadder ? hls.levels[frag.level] : null;
      loads.push({ atEpochMs, sequence: frag.sn, level: frag.level, discontinuity: frag.cc, playing,
        loaderStatsStartEpochMs: loaderStart >= publicationEpochMs && loaderStart <= atEpochMs ? loaderStart : null,
        fragmentStart: Number.isFinite(frag.start) ? frag.start : null, currentTime,
        bufferedSeconds: hls.mainForwardBufferInfo?.len ?? null,
        ...(recordLadder && { autoLevelEnabled: hls.autoLevelEnabled, bandwidthEstimateBps: finite(hls.bandwidthEstimate),
          maxBitrateBps: finite(level?.maxBitrate), averageBitrateBps: finite(level?.averageBitrate) }) });
    });
  };
  window.playbackQualificationAudienceHorizon = () => ({ mounts, dropped, initial, terminal: player ? config(player) : null, loads,
    ...(player && recordLadder && { ladder: player.levels.map(({ width, height }) => [width, height]), fatalErrors, emergencyAborts }),
  });
}
