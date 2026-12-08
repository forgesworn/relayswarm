export const liveAudienceHorizonDemandLimit = observationMs => observationMs === 30_000 ? 96 : 384;

// Serialised by Playwright and called by the existing qualification-only hook
// before hls.js loads its source. Preserve stock ABR and the loader.
export function installLiveAudienceHorizon({ capAudience, demandLimit }) {
  const loads = [];
  let player, initial, mounts = 0, dropped = 0;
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
    hls.on(events.FRAG_LOADING, (_event, { frag, part }) => {
      const atEpochMs = performance.timeOrigin + performance.now();
      if (player !== hls || atEpochMs < publicationEpochMs || atEpochMs > cutoffEpochMs ||
          part || frag?.type !== "main" || !Number.isSafeInteger(frag.sn)) return;
      if (loads.length >= demandLimit) { dropped++; return; }
      const video = hls.media;
      const playing = video?.readyState >= 3 && !video.paused && !video.seeking;
      const currentTime = Number.isFinite(video?.currentTime) ? video.currentTime : null;
      const loadingStart = frag.stats?.loading?.start;
      const loaderStart = Number.isFinite(loadingStart) && loadingStart > 0 ? performance.timeOrigin + loadingStart : null;
      loads.push({ atEpochMs, sequence: frag.sn, level: frag.level, discontinuity: frag.cc, playing,
        loaderStatsStartEpochMs: loaderStart >= publicationEpochMs && loaderStart <= atEpochMs ? loaderStart : null,
        fragmentStart: Number.isFinite(frag.start) ? frag.start : null, currentTime,
        bufferedSeconds: hls.mainForwardBufferInfo?.len ?? null });
    });
  };
  window.playbackQualificationAudienceHorizon = () => ({ mounts, dropped, initial, terminal: player ? config(player) : null, loads });
}
