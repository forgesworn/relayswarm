// Serialised by Playwright and called by the existing qualification-only hook
// before hls.js loads its source. Preserve stock ABR and the loader.
export function installLiveAudienceHorizon({ capAudience, recordLadder, recordDropSegments, startupProbe, sustained = false }) {
  const limit = sustained ? 384 : 96, loads = [], emergencyAborts = [];
  let player, initial, startupProbeConfig = null, mounts = 0, dropped = 0, fatalErrors = 0;
  const appendLimit = 384, rangeLimit = 16, rows = [];
  const bandwidthEvents = [];
  let bandwidthEventsOmitted = 0;
  let dropBounds, omitted = 0, detached = false;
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
    if (startupProbe !== undefined) {
      // Manifest loading resets the per-level override before startup selection.
      if (startupProbe === "measured") hls.config.startLevel = -1;
      startupProbeConfig = { configStartLevel: finite(hls.config.startLevel),
        testBandwidth: hls.config.testBandwidth === true };
    }
    initial = config(hls);
    const { publicationEpochMs, cutoffEpochMs } = window.playbackQualificationBounds;
    if (recordDropSegments && typeof events.BUFFER_APPENDED === "string") {
      dropBounds = { publicationEpochMs, cutoffEpochMs };
      const inWindow = at => player === hls && publicationEpochMs <= at && at <= cutoffEpochMs;
      if (typeof events.MEDIA_DETACHING === "string") hls.on(events.MEDIA_DETACHING, () => {
        if (inWindow(performance.timeOrigin + performance.now())) detached = true;
      });
      hls.on(events.BUFFER_APPENDED, (_event, { type, frag, part, timeRanges }) => {
        if ((type !== "video" && type !== "audiovideo") || frag?.type !== "main" || frag.gap || part ||
            ![frag.sn, frag.level, frag.cc].every(value => Number.isSafeInteger(value) && value >= 0)) return;
        const atEpochMs = performance.timeOrigin + performance.now();
        if (!inWindow(atEpochMs)) return;
        const buffered = timeRanges?.[type];
        if (!buffered?.length) return;
        const timing = frag.elementaryStreams?.[type];
        const { startPTS, endPTS } = timing ?? {};
        if (rows.length >= appendLimit || buffered.length > rangeLimit ||
            !Number.isFinite(startPTS) || !Number.isFinite(endPTS) || startPTS >= endPTS) { omitted++; return; }
        const ranges = [];
        for (let index = 0; index < buffered.length; index++) {
          const start = Math.max(startPTS, buffered.start(index)), end = Math.min(endPTS, buffered.end(index));
          if (start < end) ranges.push([start, end]);
        }
        if (ranges.length) rows.push({ atEpochMs, level: frag.level, sequence: frag.sn, cc: frag.cc, ranges });
      });
    }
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
    if (sustained && recordLadder) {
      const loadedStats = new WeakMap(), loadedFragments = new WeakMap();
      const watch = (event, stage) => hls.on(event, (_event, { frag, part }) => {
        const atEpochMs = performance.timeOrigin + performance.now();
        if (player !== hls || atEpochMs < publicationEpochMs || atEpochMs > cutoffEpochMs ||
            part || frag?.type !== "main" || frag.gap || !Number.isSafeInteger(frag.sn)) return;
        if (bandwidthEvents.length >= 2 * limit) { bandwidthEventsOmitted++; return; }
        const stats = frag.stats;
        const row = { stage, atEpochMs, sequence: frag.sn, level: frag.level, discontinuity: frag.cc,
          bandwidthEstimateBps: finite(hls.bandwidthEstimate), fragmentEstimateBps: finite(stats?.bwEstimate) };
        if (stage === "loaded") {
          loadedFragments.set(frag, row);
          if (stats && typeof stats === "object") loadedStats.set(stats, row);
        } else {
          const loaded = loadedStats.get(stats);
          row.loadedAtEpochMs = loaded?.atEpochMs ?? null;
          row.sameFragment = loaded ? loadedFragments.get(frag) === loaded : null;
        }
        bandwidthEvents.push(row);
      });
      // The ABR controller registers its event listeners before this observer.
      watch(events.FRAG_LOADED, "loaded");
      watch(events.FRAG_BUFFERED, "buffered");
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
        // hls.js clears this flag while processing FRAG_LOADED.
        ...(startupProbe !== undefined && { bitrateTest: frag.bitrateTest === true }),
        ...(recordLadder && { autoLevelEnabled: hls.autoLevelEnabled, bandwidthEstimateBps: finite(hls.bandwidthEstimate),
          maxBitrateBps: finite(level?.maxBitrate), averageBitrateBps: finite(level?.averageBitrate) }) });
    });
  };
  window.playbackQualificationAudienceHorizon = () => ({ mounts, dropped, initial, terminal: player ? config(player) : null, loads,
    ...(startupProbe !== undefined && { startupProbe: { requested: startupProbe, config: startupProbeConfig } }),
    ...(player && recordLadder && { ladder: player.levels.map(({ width, height }) => [width, height]), fatalErrors, emergencyAborts }),
    ...(sustained && recordLadder && { bandwidthEvents, bandwidthEventsOmitted }),
    ...(dropBounds && { dropSegments: { ...dropBounds, rows, omitted, detached } }),
  });
}

export function attributeFrameDropSegments(frameDropDiagnostics, acquisitionHorizon) {
  const evidence = acquisitionHorizon?.dropSegments;
  if (!evidence || !Array.isArray(frameDropDiagnostics?.brackets)) return frameDropDiagnostics;
  const { rows, omitted, detached, publicationEpochMs, cutoffEpochMs } = evidence;
  const inWindow = at => Number.isFinite(at) && publicationEpochMs <= at && at <= cutoffEpochMs;
  const usable = acquisitionHorizon.mounts === 1 && omitted === 0 && detached === false &&
    Number.isFinite(publicationEpochMs) && Number.isFinite(cutoffEpochMs) && publicationEpochMs < cutoffEpochMs &&
    Array.isArray(rows) && rows.every(row => inWindow(row?.atEpochMs) &&
      [row.level, row.sequence, row.cc].every(value => Number.isSafeInteger(value) && value >= 0) &&
      Array.isArray(row.ranges) && row.ranges.length > 0 && row.ranges.every(range => Array.isArray(range) &&
        range.length === 2 && range.every(Number.isFinite) && range[0] < range[1]));
  function attribute(point) {
    if (!point || typeof point !== "object") return point;
    const { mediaTime, presentationEpochMs, atEpochMs } = point;
    const candidates = new Map();
    if (usable && inWindow(atEpochMs) && inWindow(presentationEpochMs) && Number.isFinite(mediaTime)) {
      const earlierEpochMs = Math.min(atEpochMs, presentationEpochMs);
      for (const row of rows) {
        // Chrome can report submission after the callback's timestamp. Require
        // the matching append before both, and retain any competing identity
        // through submission so a late overlap cannot qualify an older match.
        if (row.atEpochMs > presentationEpochMs || !row.ranges.some(([start, end]) => start <= mediaTime && mediaTime < end)) continue;
        const { level, sequence, cc } = row;
        const key = `${level}/${sequence}/${cc}`;
        if (row.atEpochMs < earlierEpochMs) candidates.set(key, { level, sequence, cc });
        else if (!candidates.has(key)) candidates.set(key, null);
      }
    }
    const fragment = candidates.size === 1 ? candidates.values().next().value : null;
    return { ...point, fragment, fragmentAttribution: fragment ? "unique" : candidates.size > 1 ? "ambiguous" : "unavailable" };
  }
  return { ...frameDropDiagnostics, brackets: frameDropDiagnostics.brackets.map(bracket => ({ ...bracket,
    before: attribute(bracket.before), after: attribute(bracket.after) })) };
}
