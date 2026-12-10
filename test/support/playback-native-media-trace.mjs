import { once } from "node:events";

const traceCategories = ["media", "blink.user_timing"];
const maxEvents = 32_768;
const maxCadenceEvents = 8_192;
const maxCadenceCaptureMs = 25_000;
const maxCadenceWindowMs = 20_000;
const maxCadenceMarkerMs = 3_000;
const maxBurstEvents = 200_000;
const burstTraceBufferKiB = 64 * 1024;
const burstDrainTimeoutMs = 45_000;
const burstLeadMs = 2000;
const burstFollowMs = 8000;
const frameEvents = new Set([
  "MojoVideoDecoder::OnVideoFrameDecoded",
  "VideoRendererImpl::Render",
  "VideoFrameCompositor::SetCurrentFrame",
  "VideoFrameSubmitter::SubmitFrame",
]);
const pipelineSpans = new Set([
  "VideoDecoderStream::Decode",
  "VideoDecoderStream::Read",
  "VideoDecoderStream::ReadFromDemuxerStream",
  "VideoDecoderStream::PrepareOutput",
  "VideoFrameSubmitter",
  "Pre-submit buffering",
]);

export function playbackNativeTraceMarker(role) {
  return `relayswarm-${role}-playback-start`;
}

function spanDetails({ ph: phase, id, id2, dur, args }) {
  const track = id2?.local ?? id2?.global ?? id;
  const trackScope = id2?.local !== undefined ? "local" : id2?.global !== undefined ? "global" : "legacy";
  return {
    phase,
    ...(track !== undefined && { track, trackScope }),
    ...(Number.isFinite(dur) && dur >= 0 && { durationUs: dur }),
    ...(typeof args?.status === "string" && /^[A-Za-z][A-Za-z_]{0,63}$/u.test(args.status) && { status: args.status }),
  };
}

function traceRow(event, decodePipeline) {
  const { cat, name, ph: phase, args, ts, pid, tid, id2 } = event;
  const point = [name, pid, tid, ts];
  if (cat === "blink.user_timing" && ["audience", "donor", "standby"].some(role => name === playbackNativeTraceMarker(role))) {
    return [...point, { startTimeMs: args?.data?.startTime }];
  }
  if (cat !== "media") return undefined;
  if (frameEvents.has(name)) {
    const timestamp = /\btimestamp:(-?\d+)\b/u.exec(args?.frame ?? "");
    if (timestamp) {
      const render = name === "VideoRendererImpl::Render";
      // Pre-submit timing ends inside this span on the submitting thread.
      const details = decodePipeline && (render || name === "VideoFrameSubmitter::SubmitFrame")
        ? { ...spanDetails(event), ...(render && Number.isSafeInteger(args?.id) && { playerId: args.id }) }
        : undefined;
      return [...point, { framePtsUs: Number(timestamp[1]), ...details }];
    }
  }
  if (decodePipeline && pipelineSpans.has(name)) {
    const details = spanDetails(event);
    if (name === "VideoDecoderStream::Decode") {
      // Keep only the input timestamp and EOS marker from the verbose buffer.
      const description = args?.decoder_buffer;
      if (typeof description === "string") {
        const timestamp = /^\{timestamp=(-?\d+) /u.exec(description);
        const inputPtsUs = timestamp ? Number(timestamp[1]) : undefined;
        if (Number.isSafeInteger(inputPtsUs)) details.inputPtsUs = inputPtsUs;
        else if (/^EOS(?: |$)/u.test(description)) details.eos = true;
      }
    }
    if (name === "VideoDecoderStream::PrepareOutput" && Number.isSafeInteger(args?.timestamp_us)) {
      details.framePtsUs = args.timestamp_us;
    }
    // The two submit spans share an opaque track. Their begins are backdated
    // to decode-end time and only pre-submit's end marks frame creation.
    return [...point, details];
  }
  if (name === "VideoDecoderStream::PrepareOutput") {
    return [...point, { phase, track: id2?.local, framePtsUs: args?.timestamp_us }];
  }
  if (name === "VideoFramesDropped") return [...point, { count: args?.count, playerId: args?.id }];
  if (name === "RendererImpl::SetPlaybackRate") return [...point, { rate: args?.rate }];
  if (name === "RendererImpl::StartPlayingFrom") return [...point, { framePtsUs: args?.time_us }];
  if (name === "VideoFrameCompositor::UpdateCurrentFrame") {
    return [...point, { deadlineMinUs: args?.deadline_min, deadlineMaxUs: args?.deadline_max }];
  }
  return undefined;
}

// Capture selected native events only. The page marks bind the renderers
// to viewer roles and align the monotonic trace with the browser drop witness.
export async function startPlaybackNativeMediaTrace(browser, { decodePipeline = false } = {}) {
  return startMediaTrace(browser, event => traceRow(event, decodePipeline), maxEvents);
}

async function startMediaTrace(browser, project, maxRows, { traceBufferSizeInKb, drainTimeoutMs = 10_000 } = {}) {
  const session = await browser.newBrowserCDPSession();
  const events = [];
  let omittedEvents = 0;
  session.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      const row = project(event);
      if (row && events.length < maxRows) events.push(row);
      else if (row) omittedEvents++;
    }
  });
  try {
    await session.send("Tracing.start", { transferMode: "ReportEvents",
      traceConfig: { includedCategories: traceCategories, excludedCategories: ["*"], recordMode: "recordUntilFull",
        ...(traceBufferSizeInKb !== undefined && { traceBufferSizeInKb }) } });
  } catch (error) {
    await session.detach().catch(() => {});
    throw error;
  }
  return async () => {
    try {
      const [[{ dataLossOccurred }]] = await Promise.all([
        once(session, "Tracing.tracingComplete", { signal: AbortSignal.timeout(drainTimeoutMs) }), session.send("Tracing.end"),
      ]);
      return { columns: ["event", "pid", "tid", "traceTimeUs", "data"], dataLossOccurred, omittedEvents,
        events: events.sort((a, b) => a[3] - b[3]) };
    } finally {
      await session.detach();
    }
  };
}

const updateFrame = "VideoFrameCompositor::UpdateCurrentFrame";
const renderFrame = "VideoRendererImpl::Render";
const setFrame = "VideoFrameCompositor::SetCurrentFrame";

export function playbackBurstTraceMarker(role, boundary) {
  if (role !== "donor" && role !== "audience") throw new TypeError("Invalid native burst role");
  if (boundary !== "start" && boundary !== "stop") throw new TypeError("Invalid native burst boundary");
  return `relayswarm-${role}-burst-${boundary}`;
}

function summarizeBurstTrace(trace, { role, startName, stopName, startAnchorEpochMs, stopAnchorEpochMs, cutoffEpochMs, burst }) {
  const { columns, events, dataLossOccurred, omittedEvents } = trace;
  const starts = events.filter(([name]) => name === startName);
  const stops = events.filter(([name]) => name === stopName);
  const [, startPid, , startUs] = starts[0] ?? [];
  const [, stopPid, , stopUs] = stops[0] ?? [];
  const rendererBound = starts.length === 1 && stops.length === 1 && Number.isSafeInteger(startPid) &&
    startPid > 0 && startPid === stopPid && Number.isFinite(startUs) && Number.isFinite(stopUs) && stopUs > startUs;
  const anchorsOrdered = [startAnchorEpochMs, cutoffEpochMs, stopAnchorEpochMs].every(Number.isFinite) &&
    startAnchorEpochMs < cutoffEpochMs && cutoffEpochMs <= stopAnchorEpochMs;
  const clockDeltaMs = rendererBound && anchorsOrdered
    ? (stopUs - startUs) / 1000 - (stopAnchorEpochMs - startAnchorEpochMs) : null;
  const clockAligned = clockDeltaMs !== null && Math.abs(clockDeltaMs) <= 5;
  const reasons = [];
  if (dataLossOccurred !== false) reasons.push("trace-loss-or-unreported");
  if (omittedEvents) reasons.push("event-cap");
  if (!rendererBound) reasons.push("renderer-markers");
  if (!anchorsOrdered) reasons.push("anchor-times");
  if (rendererBound && anchorsOrdered && !clockAligned) reasons.push("clock-alignment");

  let window = null, rows = [], observedBurst = null;
  if (burst !== null) {
    const { onsetEpochMs, detectedEpochMs, drops } = burst ?? {};
    if (!Number.isFinite(onsetEpochMs) || !Number.isFinite(detectedEpochMs) ||
        detectedEpochMs < onsetEpochMs || !Number.isSafeInteger(drops) || drops < 8) {
      reasons.push("burst-input");
    } else {
      observedBurst = { onsetEpochMs, detectedEpochMs, drops };
      const startEpochMs = onsetEpochMs - burstLeadMs;
      const endEpochMs = Math.min(cutoffEpochMs, onsetEpochMs + burstFollowMs);
      if (!anchorsOrdered || startEpochMs < startAnchorEpochMs || onsetEpochMs >= endEpochMs || detectedEpochMs > endEpochMs) {
        reasons.push("window-coverage");
      } else if (clockAligned) {
        const rateUsPerMs = (stopUs - startUs) / (stopAnchorEpochMs - startAnchorEpochMs);
        const startTraceTimeUs = startUs + (startEpochMs - startAnchorEpochMs) * rateUsPerMs;
        const endTraceTimeUs = startUs + (endEpochMs - startAnchorEpochMs) * rateUsPerMs;
        rows = events.filter(([name, pid, , ts]) => name !== startName && name !== stopName &&
          pid === startPid && ts >= startTraceTimeUs && ts < endTraceTimeUs);
        window = { startEpochMs, endEpochMs, cutoffEpochMs, durationMs: endEpochMs - startEpochMs,
          startTraceTimeUs, endTraceTimeUs, clockDeltaMs, rendererPid: startPid };
        if (!rows.some(([name]) => name === updateFrame) || !rows.some(([name]) => name === renderFrame)) reasons.push("frame-events");
      }
    }
  }
  const status = reasons.length ? "incomplete" : burst === null ? "no-burst" : "captured";
  return { role, status, complete: status === "captured", reasons, dataLossOccurred: dataLossOccurred ?? null, omittedEvents,
    anchors: {
      start: { epochMs: startAnchorEpochMs ?? null, traceTimeUs: startUs ?? null, pid: startPid ?? null, count: starts.length },
      stop: { epochMs: stopAnchorEpochMs ?? null, traceTimeUs: stopUs ?? null, pid: stopPid ?? null, count: stops.length },
    },
    columns, events: rows, burst: observedBurst, window };
}

// Trace from before playback. Preserve the selected renderer's pre-roll even
// when the first visible burst falls outside the ordinary late cadence window.
export async function startPlaybackNativeBurstTrace(browser, { role }) {
  const startName = playbackBurstTraceMarker(role, "start"), stopName = playbackBurstTraceMarker(role, "stop");
  const stopTrace = await startMediaTrace(browser, event => {
    const { cat, name, pid, tid, ts } = event;
    if (cat === "blink.user_timing" && (name === startName || name === stopName)) return [name, pid, tid, ts];
    return traceRow(event, true);
  }, maxBurstEvents, { traceBufferSizeInKb: burstTraceBufferKiB, drainTimeoutMs: burstDrainTimeoutMs });
  let receipt;
  return (options = {}) => receipt ??= stopTrace().then(trace =>
    summarizeBurstTrace(trace, { ...(options ?? {}), role, startName, stopName }));
}

function cadenceRow(event, startName, stopName) {
  const { cat, name, pid, tid, ts } = event;
  if (cat === "blink.user_timing" && (name === startName || name === stopName)) return [name, pid, tid, ts];
  if (cat === "media" && (name === updateFrame || name === renderFrame || name === setFrame)) return traceRow(event, false);
  return undefined;
}

function intervalStats(values) {
  const sorted = values.filter(value => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  const at = p => sorted.length ? sorted[Math.floor((sorted.length - 1) * p)] / 1000 : null;
  return { samples: sorted.length, p05Ms: at(0.05), p50Ms: at(0.5), p95Ms: at(0.95) };
}

function summarizeCadenceTrace({ events, dataLossOccurred, omittedEvents }, {
  role, startName, stopName, startedEpochMs, stoppedEpochMs, windowStartEpochMs, cutoffEpochMs, timedOut, stopMarkerFailed,
}) {
  const starts = events.filter(([name]) => name === startName), stops = events.filter(([name]) => name === stopName);
  const [, pid, , firstMarkerUs] = starts[0] ?? [], [, stoppedPid, , lastMarkerUs] = stops[0] ?? [];
  const bound = starts.length === 1 && stops.length === 1 && Number.isSafeInteger(pid) && pid > 0 && pid === stoppedPid &&
    Number.isFinite(firstMarkerUs) && Number.isFinite(lastMarkerUs) && lastMarkerUs > firstMarkerUs;
  const durationMs = cutoffEpochMs - windowStartEpochMs;
  const expectedWindow = Number.isFinite(windowStartEpochMs) && Number.isFinite(cutoffEpochMs) &&
    durationMs > 0 && durationMs <= maxCadenceWindowMs;
  const beforeMs = windowStartEpochMs - startedEpochMs, afterMs = stoppedEpochMs - cutoffEpochMs;
  const clockDeltaMs = bound ? (lastMarkerUs - firstMarkerUs) / 1000 - (stoppedEpochMs - startedEpochMs) : null;
  const lowUs = firstMarkerUs + beforeMs * 1000, highUs = firstMarkerUs + (cutoffEpochMs - startedEpochMs) * 1000;
  const covered = bound && expectedWindow && beforeMs >= 0 && afterMs >= 0 && highUs <= lastMarkerUs &&
    Number.isFinite(clockDeltaMs) && Math.abs(clockDeltaMs) <= 5;
  const rows = covered ? events.filter(([, rowPid, , ts]) => rowPid === pid && ts >= lowUs && ts < highUs) : [];
  const pulls = rows.filter(([name]) => name === updateFrame);
  const gaps = pulls.slice(1).map(([, , , ts], index) => ts - pulls[index][3]);
  const widths = pulls.map(([, , , , data]) => Number.isFinite(data.deadlineMinUs) && Number.isFinite(data.deadlineMaxUs)
    ? data.deadlineMaxUs - data.deadlineMinUs : NaN);
  const pullIntervals = intervalStats(gaps), deadlineWidths = intervalStats(widths);
  const invalidDeadlineEvents = widths.length - deadlineWidths.samples, invalidIntervals = gaps.length - pullIntervals.samples;
  const renderRows = rows.filter(([name]) => name === renderFrame);
  const pullsBySecond = expectedWindow ? Array.from({ length: Math.ceil(durationMs / 1000) }, () => 0) : [];
  for (const [, , , ts] of pulls) pullsBySecond[Math.floor((ts - lowUs) / 1_000_000)]++;
  const pullThreads = new Set(pulls.map(([, , tid]) => tid));
  const reasons = [];
  if (timedOut) reasons.push("capture-limit");
  if (stopMarkerFailed) reasons.push("stop-marker");
  if (dataLossOccurred !== false) reasons.push("trace-loss-or-unreported");
  if (omittedEvents) reasons.push("event-cap");
  if (!bound) reasons.push("renderer-markers");
  if (!covered) reasons.push("window-coverage");
  if (pullThreads.size !== 1 || !Number.isSafeInteger(pulls[0]?.[2])) reasons.push("pull-thread");
  if (pulls.length < 2 || !renderRows.length) reasons.push("frame-events");
  if (invalidDeadlineEvents || invalidIntervals) reasons.push("invalid-pulls");
  return { role, complete: reasons.length === 0, dataLossOccurred: dataLossOccurred ?? null, omittedEvents,
    invalidDeadlineEvents, invalidIntervals, reasons,
    window: { startEpochMs: windowStartEpochMs ?? null, cutoffEpochMs: cutoffEpochMs ?? null,
      durationMs: expectedWindow ? durationMs : null, coverageBeforeMs: Number.isFinite(beforeMs) ? beforeMs : null,
      coverageAfterMs: Number.isFinite(afterMs) ? afterMs : null, clockDeltaMs },
    cadence: { pulls: pulls.length, pullSpanMs: pulls.length > 1 ? (pulls.at(-1)[3] - pulls[0][3]) / 1000 : null,
      pullRateHz: expectedWindow && covered ? pulls.length * 1000 / durationMs : null, pullsBySecond, pullIntervals, deadlineWidths,
      rendererSelections: renderRows.length, uniqueSelectedFrames: new Set(renderRows.map(([, , , , data]) => data.framePtsUs)).size,
      compositorFrames: rows.filter(([name]) => name === setFrame).length },
  };
}

async function cadenceMarker(page, name) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Native cadence marker timed out")), maxCadenceMarkerMs);
    timer.unref();
  });
  try {
    return await Promise.race([
      page.evaluate(marker => performance.timeOrigin + performance.mark(marker).startTime, name),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Start near the end of the room. The two marks map its requested browser
// epoch interval to the native clock and bind the single active renderer.
export async function startPlaybackNativeCadenceTrace(browser, page, { role }) {
  if (role !== "donor" && role !== "audience") throw new TypeError("Invalid native cadence role");
  const startName = `relayswarm-${role}-cadence-tail-start`, stopName = `relayswarm-${role}-cadence-tail-stop`;
  const stopTrace = await startMediaTrace(browser, event => cadenceRow(event, startName, stopName), maxCadenceEvents);
  let startedEpochMs, trace, result;
  const collect = () => trace ??= stopTrace();
  const captureTimer = setTimeout(() => { collect().catch(() => {}); }, maxCadenceCaptureMs);
  captureTimer.unref();
  try {
    startedEpochMs = await cadenceMarker(page, startName);
  } catch (error) {
    clearTimeout(captureTimer);
    await collect().catch(() => {});
    throw error;
  }
  return ({ windowStartEpochMs, cutoffEpochMs } = {}) => result ??= (async () => {
    let stoppedEpochMs, stopMarkerFailed = false;
    try {
      if (!trace) stoppedEpochMs = await cadenceMarker(page, stopName);
    } catch {
      stopMarkerFailed = true;
    } finally {
      clearTimeout(captureTimer);
    }
    const timedOut = trace !== undefined;
    return summarizeCadenceTrace(await collect(), {
      role, startName, stopName, startedEpochMs, stoppedEpochMs, windowStartEpochMs, cutoffEpochMs, timedOut, stopMarkerFailed,
    });
  })();
}
