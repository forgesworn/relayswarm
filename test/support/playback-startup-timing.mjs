// Playwright serialises this installer. Only the live qualification page calls
// it, before Hls loads the manifest. Read estimates without asking ABR to choose
// another level.
export function installPlaybackStartupTiming() {
  const records = [];
  let mounts = 0, omitted = 0;
  window.observeQualificationStartup = (hls, events) => {
    const mount = ++mounts;
    const { publicationEpochMs } = window.playbackQualificationBounds;
    const cutoffEpochMs = publicationEpochMs + 8000;
    const at = value => value > 0 && Number.isFinite(value) ? performance.timeOrigin + value : null;
    const track = (event, kind) => hls.on(event, (_event, data) => {
      const atEpochMs = performance.timeOrigin + performance.now();
      if (atEpochMs > cutoffEpochMs) return;
      const { frag, details } = data;
      if (frag && (frag.type !== "main" || !Number.isSafeInteger(frag.sn))) return;
      if (records.length >= 96) { omitted++; return; }
      const stats = data.part?.stats ?? frag?.stats;
      records.push({
        mount, kind, atEpochMs, level: frag?.level ?? data.level,
        bandwidthEstimate: Number.isFinite(hls.bandwidthEstimate) ? Math.round(hls.bandwidthEstimate) : null,
        currentTime: hls.media?.currentTime ?? null,
        forwardBufferSeconds: hls.mainForwardBufferInfo?.len ?? null,
        ...(details && { firstSequence: details.startSN, lastSequence: details.endSN }),
        ...(frag && { sequence: frag.sn, bitrateTest: Boolean(frag.bitrateTest), bytes: stats.loaded,
          requestAt: at(stats.loading.start), responseAt: at(stats.loading.first), loadedAt: at(stats.loading.end),
          parsedAt: at(stats.parsing.end), bufferedAt: at(stats.buffering.end) }),
        ...(kind === "loaded" && { source: data.networkDetails ? "origin" : "peer-or-unknown" }),
      });
    });
    track(events.LEVEL_UPDATED, "playlist");
    track(events.LEVEL_SWITCHING, "selection");
    track(events.FRAG_LOADING, "loading");
    track(events.FRAG_LOADED, "loaded");
    track(events.FRAG_BUFFERED, "buffered");
  };
  window.playbackQualificationStartupTiming = () => {
    const { publicationEpochMs } = window.playbackQualificationBounds;
    const resources = [];
    let omittedResources = 0;
    for (const entry of performance.getEntriesByType("resource")) {
      const startAt = performance.timeOrigin + entry.startTime;
      if (startAt < publicationEpochMs || startAt > publicationEpochMs + 8000) continue;
      const { origin, pathname } = new URL(entry.name);
      if (origin !== location.origin || !(/^\/media\/[^?]+\.(?:m3u8|ts)$/u.test(pathname) ||
        ["/admission/challenge", "/admission/ticket", "/relayswarm-core.wasm", "/commitment"].includes(pathname))) continue;
      if (resources.length >= 48) { omittedResources++; continue; }
      resources.push({ path: pathname, startAt,
        requestAt: entry.requestStart > 0 ? performance.timeOrigin + entry.requestStart : null,
        responseAt: entry.responseStart > 0 ? performance.timeOrigin + entry.responseStart : null,
        finishedAt: performance.timeOrigin + entry.responseEnd });
    }
    return { mounts, omitted, records, omittedResources, resources };
  };
}
