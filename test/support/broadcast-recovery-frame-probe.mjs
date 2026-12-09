// This function is serialised by Playwright. Keep its dependencies inside it.
export function installBroadcastRecoveryFrameProbe() {
  const frameLimit = 4096, eventLimit = 128;
  const frames = [], events = [];
  const epoch = now => performance.timeOrigin + now;
  const observation = window.broadcastQualification = { start: null, first: null, last: null, snapshotRecovery };
  let video, intersectionObservedAt, visibilityLostAt, firstFrameOmittedAt, firstEventOmittedAt;

  function viewable() {
    if (document.visibilityState !== "visible" || !video?.isConnected) return false;
    const { left, right, top, bottom, width, height } = video.getBoundingClientRect();
    return width > 0 && height > 0 && left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
  }

  function noteVisibility(atEpochMs) {
    if (!viewable()) visibilityLostAt ??= atEpochMs;
  }

  function recordEvent(event) {
    const atEpochMs = epoch(performance.now());
    if (events.length === eventLimit) { firstEventOmittedAt ??= atEpochMs; return; }
    events.push({ type: event.type, atEpochMs, mediaTime: video.currentTime, paused: video.paused,
      seeking: video.seeking, readyState: video.readyState, playbackRate: video.playbackRate });
  }

  function frame(now, metadata) {
    const atEpochMs = epoch(now);
    if (viewable()) {
      const sample = { atMs: now - observation.start, atEpochMs, mediaTime: metadata.mediaTime,
        width: metadata.width, height: metadata.height, presentedFrames: metadata.presentedFrames };
      observation.first ??= sample;
      observation.last = sample;
      if (frames.length < frameLimit) frames.push(sample);
      else firstFrameOmittedAt ??= atEpochMs;
    } else visibilityLostAt ??= atEpochMs;
    video.requestVideoFrameCallback(frame);
  }

  document.addEventListener("click", event => {
    if (!event.isTrusted || event.target.id !== "start" || observation.start !== null) return;
    observation.start = performance.now();
    video = document.querySelector("video");
    if (!video || typeof video.requestVideoFrameCallback !== "function") return;
    noteVisibility(epoch(observation.start));
    if (typeof IntersectionObserver === "function") {
      new IntersectionObserver(entries => {
        for (const entry of entries) {
          const atEpochMs = epoch(entry.time);
          intersectionObservedAt ??= atEpochMs;
          if (!entry.isIntersecting || entry.intersectionRatio < 1) visibilityLostAt ??= atEpochMs;
        }
      }, { threshold: 1 }).observe(video);
    }
    document.addEventListener("visibilitychange", () => noteVisibility(epoch(performance.now())));
    window.addEventListener("resize", () => noteVisibility(epoch(performance.now())));
    window.addEventListener("pagehide", () => { visibilityLostAt ??= epoch(performance.now()); });
    for (const type of ["waiting", "playing", "seeking", "seeked", "pause", "stalled", "ratechange", "ended"]) {
      video.addEventListener(type, recordEvent);
    }
    video.requestVideoFrameCallback(frame);
  }, { capture: true });

  function measure(rows, from, to, { includeEnd, observedThroughEpochMs }) {
    let first = null, last = null, frameCount = 0, advancingFrameCount = 0, maxBackwardMediaSeconds = 0;
    let maxForwardMediaStepSeconds = 0, maxFrameGapMs = null, maxGapOverlapMs = 0;
    let largestGap = null, previous = null;
    for (const row of rows) {
      // The first later callback may close a gap that crossed a known cutoff.
      if (previous && row.atEpochMs > from && previous.atEpochMs < to) {
        const overlapMs = Math.min(row.atEpochMs, to) - Math.max(previous.atEpochMs, from);
        const gapMs = row.atMs - previous.atMs;
        if (overlapMs > 0) maxFrameGapMs = Math.max(maxFrameGapMs ?? 0, gapMs);
        if (overlapMs > maxGapOverlapMs) {
          maxGapOverlapMs = overlapMs;
          largestGap = { before: previous, after: row, gapMs, overlapMs };
        }
      }
      if (row.atEpochMs > to || (!includeEnd && row.atEpochMs === to)) break;
      if (row.atEpochMs >= from) {
        if (last) {
          const advance = row.mediaTime - last.mediaTime;
          if (advance > 0) advancingFrameCount++;
          maxBackwardMediaSeconds = Math.max(maxBackwardMediaSeconds, -advance);
          maxForwardMediaStepSeconds = Math.max(maxForwardMediaStepSeconds, advance);
        }
        frameCount++;
        first ??= row;
        last = row;
      }
      previous = row;
    }
    const finalObserved = rows.at(-1)?.atEpochMs;
    const terminalGapMs = observedThroughEpochMs !== null && finalObserved !== undefined && finalObserved < to && finalObserved <= observedThroughEpochMs
      ? Math.max(0, observedThroughEpochMs - Math.max(finalObserved, from)) : null;
    return { durationMs: to - from, frameCount, advancingFrameCount, first, last,
      mediaAdvanceSeconds: frameCount > 1 ? last.mediaTime - first.mediaTime : null,
      maxBackwardMediaSeconds, maxForwardMediaStepSeconds, maxFrameGapMs, maxGapOverlapMs, largestGap, terminalGapMs };
  }

  function snapshotRecovery({ pauseEpochMs, resumeEpochMs = null, cutoffEpochMs = epoch(performance.now()) }) {
    const observedAtEpochMs = epoch(performance.now());
    if (!Number.isFinite(pauseEpochMs) || !Number.isFinite(cutoffEpochMs) || cutoffEpochMs < pauseEpochMs ||
        (resumeEpochMs !== null && (!Number.isFinite(resumeEpochMs) || resumeEpochMs <= pauseEpochMs || resumeEpochMs > cutoffEpochMs))) {
      throw new Error("Invalid broadcast recovery observation window.");
    }
    noteVisibility(observedAtEpochMs);
    const trustedStartEpochMs = observation.start === null ? null : epoch(observation.start);
    const cutoffFrames = frames.filter(row => row.atEpochMs <= cutoffEpochMs);
    const beforePause = cutoffFrames.findLast(row => row.atEpochMs < pauseEpochMs) ?? null;
    const lastByCutoff = cutoffFrames.at(-1) ?? null;
    const firstAfterResume = resumeEpochMs === null ? null : cutoffFrames.find(row => row.atEpochMs >= resumeEpochMs) ?? null;
    const frameOverflow = firstFrameOmittedAt !== undefined && firstFrameOmittedAt <= cutoffEpochMs;
    const eventOverflow = firstEventOmittedAt !== undefined && firstEventOmittedAt <= cutoffEpochMs;
    const observedThroughCutoff = observedAtEpochMs >= cutoffEpochMs;
    const visibleAtCutoff = visibilityLostAt === undefined || visibilityLostAt > cutoffEpochMs;
    const continuouslyVisible = trustedStartEpochMs !== null && trustedStartEpochMs < pauseEpochMs &&
      intersectionObservedAt !== undefined && intersectionObservedAt <= pauseEpochMs && visibleAtCutoff && observedThroughCutoff;
    // Once frame data is omitted, never convert the missing tail into an alleged freeze.
    const observedThroughEpochMs = frameOverflow ? null : Math.min(observedAtEpochMs, cutoffEpochMs);
    const pauseEnd = resumeEpochMs ?? cutoffEpochMs;
    const pause = measure(cutoffFrames, pauseEpochMs, pauseEnd, { includeEnd: resumeEpochMs === null,
      observedThroughEpochMs: observedThroughEpochMs === null ? null : Math.min(observedThroughEpochMs, pauseEnd) });
    const recovery = resumeEpochMs === null ? null : measure(cutoffFrames, resumeEpochMs, cutoffEpochMs,
      { includeEnd: true, observedThroughEpochMs });
    return { pauseEpochMs, resumeEpochMs, cutoffEpochMs, observedAtEpochMs, trustedStartEpochMs,
      continuouslyVisible, intersectionObservedAtEpochMs: intersectionObservedAt ?? null,
      visibilityLostAtEpochMs: visibilityLostAt ?? null,
      coverage: { observedThroughCutoff, frameOverflow, eventOverflow, beforePause: beforePause !== null,
        afterResume: firstAfterResume !== null },
      beforePause, firstInPause: pause.first, lastInPause: pause.last, firstAfterResume, lastByCutoff, pause, recovery,
      events: events.filter(row => row.atEpochMs <= cutoffEpochMs) };
  }
}
