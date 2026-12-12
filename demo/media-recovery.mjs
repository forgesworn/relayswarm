function recoveredFrameCount(media) {
  const quality = media.getVideoPlaybackQuality?.();
  const valid = count => Number.isSafeInteger(count) && count >= 0;
  if (valid(quality?.totalVideoFrames) && valid(quality.droppedVideoFrames) && quality.droppedVideoFrames <= quality.totalVideoFrames) {
    return { source: "playback-quality", count: quality.totalVideoFrames - quality.droppedVideoFrames, total: quality.totalVideoFrames };
  }
  const decoded = media.webkitDecodedFrameCount;
  return valid(decoded) ? { source: "webkit-decoded", count: decoded, total: decoded } : null;
}

function observeResetFrames(hls, media) {
  const canObservePresentation = typeof media.requestVideoFrameCallback === "function" && typeof media.cancelVideoFrameCallback === "function";
  const noVideoDimensions = () => media.videoWidth === 0 && media.videoHeight === 0;
  function declaredAudioOnly() {
    const { levels } = hls;
    return Array.isArray(levels) && levels.length > 0 && levels.every(level =>
      typeof level?.audioCodec === "string" && level.audioCodec.length > 0 && !level.videoCodec && level.width === 0 && level.height === 0);
  }
  const audioCandidate = noVideoDimensions() && !(recoveredFrameCount(media)?.total > 0) && declaredAudioOnly();
  let awaitingAttachment = false, attached = false, seekPending = false, baseline = null, afterSeek = null, presented = false, callbackId = null;
  let sawVideo = false, audioOnly = false, audioStartedAt = null;
  function cancelFrameCallback() {
    if (callbackId === null) return;
    const id = callbackId;
    callbackId = null;
    media.cancelVideoFrameCallback(id);
  }
  function rebase() {
    if (!attached) return;
    baseline = recoveredFrameCount(media);
    presented = false;
    cancelFrameCallback();
    if (canObservePresentation && !seekPending && !media.seeking) {
      const id = media.requestVideoFrameCallback(() => {
        if (callbackId !== id) return;
        callbackId = null;
        sawVideo = true;
        presented = !seekPending && !media.seeking;
      });
      callbackId = id;
    }
  }
  function onAttaching(_event, data) { awaitingAttachment = data?.media === media; }
  function onAttached(_event, data) {
    if (!awaitingAttachment || data?.media !== media) return;
    awaitingAttachment = false;
    attached = true;
    rebase();
  }
  function onDetaching() {
    awaitingAttachment = attached = audioOnly = false;
    audioStartedAt = null;
    cancelFrameCallback();
  }
  function onBuffers(_event, { tracks } = {}) {
    if (!attached) return;
    if (tracks?.video || tracks?.audiovideo) sawVideo = true;
    const audio = tracks?.audio;
    audioOnly = audio?.id === "main" && Object.keys(tracks).length === 1
      && typeof audio.container === "string" && audio.container.startsWith("audio/")
      && typeof audio.buffer?.appendBuffer === "function";
    audioStartedAt = null;
  }
  function onResize() { if (!noVideoDimensions()) sawVideo = true; }
  function onPlaying() {
    if (audioOnly && !seekPending && !media.seeking) audioStartedAt = media.currentTime;
  }
  function onSeeking() { seekPending = true; audioStartedAt = null; }
  function onSeeked() {
    seekPending = false;
    if (!attached) return;
    audioStartedAt = null;
    afterSeek = media.currentTime;
    rebase();
  }
  hls.on("hlsMediaAttaching", onAttaching);
  hls.on("hlsMediaAttached", onAttached);
  hls.on("hlsMediaDetaching", onDetaching);
  media.addEventListener("seeking", onSeeking);
  media.addEventListener("seeked", onSeeked);
  if (audioCandidate) {
    hls.on("hlsBufferCreated", onBuffers);
    media.addEventListener("resize", onResize);
    media.addEventListener("playing", onPlaying);
  }
  return {
    resetReturned() { hls.off("hlsMediaAttaching", onAttaching); },
    awaitingAttachment: () => awaitingAttachment,
    advanced() {
      if (!attached || seekPending || media.seeking) return false;
      const current = recoveredFrameCount(media);
      if (current?.total > 0 || !noVideoDimensions()) sawVideo = true;
      const comparable = current && current.source === baseline?.source && current.count >= baseline.count;
      if (!comparable) baseline = current;
      // A seek can supply a frame and move currentTime without playing.
      const advancing = afterSeek === null || media.currentTime > afterSeek + 0.25;
      const videoAdvanced = presented || (comparable && current.count > baseline.count);
      // Undeclared and mixed renditions still require fresh video frames.
      const audioAdvanced = !sawVideo && audioOnly && Number.isFinite(audioStartedAt) && media.currentTime > audioStartedAt + 0.25 && declaredAudioOnly();
      return advancing && (videoAdvanced || audioAdvanced);
    },
    close() {
      hls.off("hlsMediaAttached", onAttached);
      hls.off("hlsMediaDetaching", onDetaching);
      media.removeEventListener("seeking", onSeeking);
      media.removeEventListener("seeked", onSeeked);
      if (audioCandidate) {
        hls.off("hlsBufferCreated", onBuffers);
        media.removeEventListener("resize", onResize);
        media.removeEventListener("playing", onPlaying);
      }
      cancelFrameCallback();
    },
  };
}

// One repair attempt per page viewing session. The caller retains every fatal
// error: a successful repair is a separate measurement, not an erased failure.
export function createMediaRecovery({ media, getHls, getSession, revokeContribution, status, now = () => performance.now() }) {
  const state = { attempted: 0, outcome: "idle", records: [] };
  let pending = null;
  let liveObservation = null;
  const ownsPlayer = attempt => getHls() === attempt.hls && getSession() === attempt.session;
  function finish(outcome, reason) {
    if (!pending) return;
    const attempt = pending; pending = null;
    clearInterval(attempt.timer); clearTimeout(attempt.deadline);
    const awaitingSparseAttachment = Boolean(attempt.onAttached);
    if (attempt.onAttached) {
      attempt.hls.off("hlsMediaAttached", attempt.onAttached); attempt.onAttached = null;
    }
    Object.assign(attempt.record, { outcome, reason, endedAtMs: now() }); state.outcome = outcome;
    if (outcome !== "recovered" && ownsPlayer(attempt)) {
      attempt.hls.stopLoad();
      const awaitingAttachment = awaitingSparseAttachment || attempt.resetFrames?.awaitingAttachment();
      if (awaitingAttachment && !attempt.resetting && ownsPlayer(attempt) && attempt.hls.media === media) attempt.hls.detachMedia();
      if (ownsPlayer(attempt)) media.pause();
    }
    attempt.restoreConfiguration?.();
    attempt.resetFrames?.close();
    if (outcome !== "recovered") {
      status(outcome === "cancelled" ? "Playback recovery cancelled · uploading is off." : "Playback recovery failed. Reload to try again; download a receipt to retain the failure.");
    } else status("Playback recovered using origin only · uploading is off. Original errors remain in the receipt.");
  }
  function cancel(reason = "viewer-cancelled") { finish("cancelled", reason); }
  function handle(error) {
    if (!error.fatal) return false;
    if (state.attempted) {
      if (pending) finish("failed", "another-fatal-error");
      else { state.outcome = "failed"; getHls()?.stopLoad(); media.pause(); status("Playback stopped after another fatal error. Automatic recovery is exhausted; download a receipt."); }
      return true;
    }
    // hls.js 1.7 reclassifies append errors on ended/closed MediaSource objects
    // as mediaSourceRequiresReset. Its own retries still run before this fatal.
    if (error.type !== "mediaError" || !["bufferAppendError", "mediaSourceRequiresReset"].includes(error.details)) return false;
    return begin(error);
  }
  function trackDiscoveryFragment(error, hls) {
    const details = hls.latestLevelDetails, frag = error.frag;
    // A video-only TS fragment can initialise MSE before a later fragment
    // reveals audio. Replaying the video-only prefix repeats the same failure.
    // Only the exact failing fragment in the current VOD may skip that prefix.
    if (error.details !== "bufferAppendError" || error.error?.name !== "HlsJsTrackRemovedError"
      || details?.live !== false || !frag || frag.type !== "main" || error.part != null
      || !Array.isArray(details.fragments) || !details.fragments.includes(frag)
      || ![frag.sn, frag.cc, frag.level].every((value) => Number.isSafeInteger(value) && value >= 0)
      || ![frag.start, frag.duration, details.fragmentStart, details.edge, media.currentTime].every(Number.isFinite)
      || frag.duration <= 0 || frag.start < 0 || frag.start < details.fragmentStart
      || frag.start + frag.duration > details.edge + 0.001 || frag.start <= media.currentTime) return null;
    return frag;
  }
  function begin(error, liveRestart = false) {
    const hls = getHls(), session = getSession();
    if (!hls || !session || state.attempted) return false;
    const live = hls.latestLevelDetails?.live === true;
    const trackFragment = liveRestart ? null : trackDiscoveryFragment(error, hls);
    const genericReset = !liveRestart && !trackFragment;
    const position = trackFragment ? trackFragment.start : live ? (Number.isFinite(hls.liveSyncPosition) ? hls.liveSyncPosition : -1) : media.currentTime;
    const record = { attemptedAtMs: now(), outcome: "queued", live, requestedPosition: position, details: error.details,
      ...(trackFragment ? { kind: "vod-track-discovery", sequence: trackFragment.sn, cc: trackFragment.cc, level: trackFragment.level, skippedSeconds: position - media.currentTime } : {}),
      ...(liveRestart ? { kind: "live-window-stall", fromCC: error.fromCC, toCC: error.toCC, stalledForMs: error.stalledForMs } : {}) };
    state.attempted = 1; state.outcome = "queued"; state.records.push(record);
    const attempt = { hls, session, record, timer: null, deadline: null }; pending = attempt;
    revokeContribution();
    status("Repairing playback using origin only · uploading is off. Use Stop recovery to cancel.");
    // hls.js completes fatal-error dispatch by stopping loading. Run afterwards
    // and explicitly restart: recoverMediaError alone retains that stopped state.
    queueMicrotask(() => {
      if (pending !== attempt) return;
      if (getHls() !== hls || getSession() !== session) { finish("cancelled", "player-or-session-changed"); return; }
      if (trackFragment && (trackDiscoveryFragment(error, hls) !== trackFragment || trackFragment.start !== position)) { finish("cancelled", "fragment-context-changed"); return; }
      let baseline = position >= 0 ? position : null;
      let framesBefore = media.getVideoPlaybackQuality?.().totalVideoFrames ?? media.webkitDecodedFrameCount;
      state.outcome = record.outcome = "recovering";
      attempt.deadline = setTimeout(() => finish("failed", "progress-timeout"), 10000);
      attempt.timer = setInterval(() => {
        if (getHls() !== hls || getSession() !== session) { finish("cancelled", "player-or-session-changed"); return; }
        if (baseline === null && media.readyState >= 2) baseline = media.currentTime;
        const framesAdvanced = genericReset ? attempt.resetFrames?.advanced() :
          (media.getVideoPlaybackQuality?.().totalVideoFrames ?? media.webkitDecodedFrameCount) > framesBefore;
        if (!media.error && !media.paused && media.readyState >= 2 && baseline !== null && media.currentTime > baseline + 0.25
          && framesAdvanced) finish("recovered", "playback-advanced");
      }, 200);
      try {
        const resume = () => {
          if (pending !== attempt) return;
          hls.startLoad(position);
          if (pending !== attempt) return;
          Promise.resolve(media.play()).catch(() => { if (pending === attempt) finish("failed", "play-rejected"); });
        };
        const resetMedia = () => {
          attempt.resetting = true;
          try { hls.recoverMediaError(); }
          finally {
            attempt.resetting = false;
            attempt.resetFrames?.resetReturned();
            // A synchronous fatal or cancel can settle the attempt while
            // hls.js still has an attachment or restart left to perform.
            if (pending !== attempt && ownsPlayer(attempt)) {
              hls.stopLoad();
              if (ownsPlayer(attempt) && hls.media === media && (!genericReset || attempt.resetFrames.awaitingAttachment())) hls.detachMedia();
            }
          }
        };
        if (trackFragment) {
          // MEDIA_ATTACHED follows the new MediaSource's asynchronous opening.
          // Its default autostart can otherwise load the video-only prefix
          // before an immediate startLoad(position) takes effect.
          const autoStartLoad = hls.config.autoStartLoad;
          attempt.restoreConfiguration = () => { hls.config.autoStartLoad = autoStartLoad; };
          hls.config.autoStartLoad = false;
          hls.stopLoad();
          attempt.onAttached = () => {
            hls.off("hlsMediaAttached", attempt.onAttached); attempt.onAttached = null;
            if (pending !== attempt) return;
            if (getHls() !== hls || getSession() !== session) { finish("cancelled", "player-or-session-changed"); return; }
            if (trackDiscoveryFragment(error, hls) !== trackFragment || trackFragment.start !== position) { finish("cancelled", "fragment-context-changed"); return; }
            try {
              // Decoded-frame counters may restart with the media resource.
              framesBefore = media.getVideoPlaybackQuality?.().totalVideoFrames ?? media.webkitDecodedFrameCount;
              record.framesAfterReattach = Number.isFinite(framesBefore) ? framesBefore : null;
              media.currentTime = position;
              attempt.restoreConfiguration(); resume();
            } catch { finish("failed", "recovery-exception"); }
          };
          hls.on("hlsMediaAttached", attempt.onAttached);
          resetMedia();
        } else {
          if (liveRestart) hls.stopLoad();
          else {
            // The old resource can still report time and frames until the new
            // MediaSource opens. Only the current attachment can prove repair.
            attempt.resetFrames = observeResetFrames(hls, media);
            resetMedia();
          }
          resume();
        }
      } catch { finish("failed", "recovery-exception"); }
    });
    return true;
  }
  // Observe successful live playlist updates, not elapsed network retries. A
  // vanished continuity range can strand hls.js with its old previous fragment
  // even while fresh playlists keep arriving. Share the existing single repair
  // budget with fatal MSE recovery; neither path grants another automatic try.
  function observeLive(details, { lastFragmentCC, fatalErrors = 0 } = {}) {
    if (state.attempted || pending) return false;
    const hls = getHls(), session = getSession(), at = now();
    const frames = media.getVideoPlaybackQuality?.().totalVideoFrames ?? media.webkitDecodedFrameCount;
    if (!hls || !session || !details?.live || !Number.isFinite(frames) || frames <= 0) return false;
    if (!liveObservation || liveObservation.hls !== hls || liveObservation.session !== session) {
      liveObservation = { hls, session, frames, time: media.currentTime, progressAt: at, endSN: details.endSN, advancedAt: at };
      return false;
    }
    const observation = liveObservation;
    if (frames !== observation.frames || Math.abs(media.currentTime - observation.time) > 0.1 || media.paused || media.seeking) {
      Object.assign(observation, { frames, time: media.currentTime, progressAt: at });
    }
    if (details.endSN > observation.endSN) { observation.endSN = details.endSN; observation.advancedAt = at; }
    const position = hls.liveSyncPosition;
    let forward = 0;
    for (let i = 0; i < media.buffered.length; i++) {
      if (media.buffered.start(i) <= media.currentTime && media.buffered.end(i) >= media.currentTime) forward = media.buffered.end(i) - media.currentTime;
    }
    if (fatalErrors || media.error || media.paused || media.seeking || media.readyState >= 3 || forward > 0.25 || hls.loadingEnabled === false
      || at - observation.progressAt < 10000 || at - observation.advancedAt > 5000
      || !Number.isFinite(lastFragmentCC) || !(details.startCC > lastFragmentCC)
      || !(media.currentTime < details.fragmentStart - 0.25) || !Number.isFinite(position)
      || position < details.fragmentStart || position >= details.edge) return false;
    return begin({ details: "liveWindowStall", fromCC: lastFragmentCC, toCC: details.startCC, stalledForMs: at - observation.progressAt }, true);
  }
  return { handle, observeLive, cancel, active: () => pending !== null, snapshot: () => ({ ...state, records: state.records.map((record) => ({ ...record })) }) };
}
