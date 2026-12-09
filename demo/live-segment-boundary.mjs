// hls.js 1.7.3 selects the first fragment before FRAG_LOADING and performs
// its initial seek before our FRAG_BUFFERED handler. Limit the option to
// that interval on the first regular live fMP4 fragment.
export function useLiveSegmentBoundary(hls, events, media) {
  const document = media.ownerDocument;
  const window = document.defaultView;
  let manifestReady = false;
  let armed = false;

  function stop() {
    if (armed) hls.config.startOnSegmentBoundary = false;
    armed = false;
    for (const [event, handler] of handlers) hls.off(event, handler);
    media.removeEventListener("seeking", stop);
    media.removeEventListener("error", stop);
    document.removeEventListener("visibilitychange", stopIfHidden);
    window.removeEventListener("pagehide", stop);
  }

  function stopIfHidden() {
    if (document.visibilityState !== "visible") stop();
  }

  function onManifest(_event, { startTimeOffset, audioTracks }) {
    if (manifestReady || startTimeOffset !== null || audioTracks.some(track => track.url)) stop();
    else manifestReady = true;
  }

  function onFirstLoad(_event, { frag, part }) {
    if (frag.type !== "main" || frag.sn === "initSegment") return;
    // The stream controller can request a second fragment within its first
    // FRAG_BUFFERED handler. Take the decision only once, before that tick.
    hls.off(events.FRAG_LOADING, onFirstLoad);
    const { config, levels } = hls;
    const level = levels[frag.level], details = level?.details;
    const hasVideo = Boolean(level?.videoCodec) || level?.height > 0;
    if (!manifestReady || hls.media !== media || hls.hasEnoughToStart || media.currentTime !== 0 || media.seeking || media.error ||
        document.visibilityState !== "visible" || config.startPosition !== -1 || config.startOnSegmentBoundary || config.progressive ||
        levels.length !== 1 || !hasVideo || details?.live !== true || details.startTimeOffset !== null ||
        details.partTarget > 0 || details.partList?.length || details.fragmentHint ||
        !Number.isSafeInteger(frag.sn) || part || frag.gap || frag.encrypted || !frag.initSegment) {
      stop();
      return;
    }
    armed = true;
    config.startOnSegmentBoundary = true;
  }

  function onBuffered() {
    if (hls.hasEnoughToStart) stop();
  }

  const handlers = [
    [events.MANIFEST_LOADED, onManifest], [events.FRAG_LOADING, onFirstLoad], [events.FRAG_BUFFERED, onBuffered],
    [events.MEDIA_DETACHING, stop], [events.DESTROYING, stop], [events.ERROR, stop],
  ];
  for (const [event, handler] of handlers) hls.on(event, handler);
  media.addEventListener("seeking", stop);
  media.addEventListener("error", stop);
  document.addEventListener("visibilitychange", stopIfHidden);
  window.addEventListener("pagehide", stop);
}
