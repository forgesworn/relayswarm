import { once } from "node:events";

const traceCategories = ["media", "blink.user_timing"];
const maxEvents = 32_768;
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
      const details = decodePipeline && name === "VideoRendererImpl::Render"
        ? { ...spanDetails(event), ...(Number.isSafeInteger(args?.id) && { playerId: args.id }) }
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
  const session = await browser.newBrowserCDPSession();
  const events = [];
  let omittedEvents = 0;
  session.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      const row = traceRow(event, decodePipeline);
      if (row && events.length < maxEvents) events.push(row);
      else if (row) omittedEvents++;
    }
  });
  await session.send("Tracing.start", { transferMode: "ReportEvents",
    traceConfig: { includedCategories: traceCategories, excludedCategories: ["*"], recordMode: "recordUntilFull" } });
  return async () => {
    try {
      const [[{ dataLossOccurred }]] = await Promise.all([
        once(session, "Tracing.tracingComplete", { signal: AbortSignal.timeout(10_000) }), session.send("Tracing.end"),
      ]);
      return { columns: ["event", "pid", "tid", "traceTimeUs", "data"], dataLossOccurred, omittedEvents,
        events: events.sort((a, b) => a[3] - b[3]) };
    } finally {
      await session.detach();
    }
  };
}
