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

  function onLoad(_event, { frag, part }) {
    // The bandwidth probe is discarded and can use a different rendition.
    if (frag.type !== "main" || frag.sn === "initSegment" || frag.bitrateTest) return;
    // A replacement before the first buffer invalidates the startup choice.
    // A nested next request after the first seek also retires the option.
    if (armed || hls.hasEnoughToStart) {
      stop();
      return;
    }
    const { config, levels } = hls;
    const level = levels[frag.level], details = level?.details;
    const hasVideo = Boolean(level?.videoCodec) || level?.height > 0;
    if (!manifestReady || hls.media !== media || media.currentTime !== 0 || media.seeking || media.error ||
        document.visibilityState !== "visible" || config.startPosition !== -1 || config.startOnSegmentBoundary || config.progressive ||
        !hasVideo || details?.live !== true || details.startTimeOffset !== null ||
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

  function onSwitch() {
    if (armed) stop();
  }

  const handlers = [
    [events.MANIFEST_LOADED, onManifest], [events.FRAG_LOADING, onLoad], [events.FRAG_BUFFERED, onBuffered],
    [events.LEVEL_SWITCHING, onSwitch], [events.LEVELS_UPDATED, onSwitch], [events.FRAG_LOAD_EMERGENCY_ABORTED, onSwitch],
    [events.MEDIA_DETACHING, stop], [events.DESTROYING, stop], [events.ERROR, stop],
  ];
  for (const [event, handler] of handlers) hls.on(event, handler);
  media.addEventListener("seeking", stop);
  media.addEventListener("error", stop);
  document.addEventListener("visibilitychange", stopIfHidden);
  window.addEventListener("pagehide", stop);
}
