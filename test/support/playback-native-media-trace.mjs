import { once } from "node:events";

const traceCategories = ["media", "blink.user_timing"];
const maxEvents = 32_768;
const frameEvents = new Set([
  "MojoVideoDecoder::OnVideoFrameDecoded",
  "VideoRendererImpl::Render",
  "VideoFrameCompositor::SetCurrentFrame",
  "VideoFrameSubmitter::SubmitFrame",
]);

export function playbackNativeTraceMarker(role) {
  return `relayswarm-${role}-playback-start`;
}

function traceRow({ cat, name, ph: phase, args, ts, pid, tid, id2 }) {
  const point = [name, pid, tid, ts];
  if (cat === "blink.user_timing" && ["audience", "donor", "standby"].some(role => name === playbackNativeTraceMarker(role))) {
    return [...point, { startTimeMs: args?.data?.startTime }];
  }
  if (cat !== "media") return undefined;
  if (frameEvents.has(name)) {
    const timestamp = /\btimestamp:(-?\d+)\b/u.exec(args?.frame ?? "");
    if (timestamp) return [...point, { framePtsUs: Number(timestamp[1]) }];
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
export async function startPlaybackNativeMediaTrace(browser) {
  const session = await browser.newBrowserCDPSession();
  const events = [];
  let omittedEvents = 0;
  session.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      const row = traceRow(event);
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
