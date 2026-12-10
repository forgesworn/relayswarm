import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  playbackBurstTraceMarker, startPlaybackNativeBurstTrace, startPlaybackNativeCadenceTrace,
} from "./support/playback-native-media-trace.mjs";

const role = "audience";
const windowStartEpochMs = 13_000, cutoffEpochMs = 28_000;
const traceStartUs = 1_000_000, windowStartUs = 4_000_000, windowEndUs = 19_000_000;
const pull = (ts, width = 33_333, pid = 10) => ({ cat: "media", name: "VideoFrameCompositor::UpdateCurrentFrame",
  ts, pid, tid: 2, args: { deadline_min: ts + 1000, ...(width !== null && { deadline_max: ts + width + 1000 }) } });
const frame = (name, ts, pts) => ({ cat: "media", name, ts, pid: 10, tid: 2, args: { frame: "timestamp:" + pts } });

async function cadenceFixture({ hz = 30, loss = false, badMarks = false, markFailure = false, rows = [] } = {}) {
  const events = [
    pull(windowStartUs - 1, null),
    pull(windowEndUs, null),
    pull(windowStartUs + 1000, null, 11),
    { cat: "media", name: "VideoDecoderStream::Read", pid: 10, tid: 5, ts: windowStartUs },
    ...rows,
  ];
  for (let i = 0; i < 15 * hz; i++) events.push(pull(windowStartUs + Math.floor(i * 1_000_000 / hz), Math.floor(1_000_000 / hz)));
  for (let i = 0; i < 450; i++) {
    const pts = Math.floor(i * 1_000_000 / 30), ts = windowStartUs + pts;
    events.push(frame("VideoRendererImpl::Render", ts, pts), frame("VideoFrameCompositor::SetCurrentFrame", ts + 100, pts));
  }
  const cdp = new EventEmitter();
  const calls = [];
  cdp.send = async (method, args) => {
    calls.push(method);
    if (method === "Tracing.start") assert.deepEqual(args.traceConfig.includedCategories, ["media", "blink.user_timing"]);
    if (method === "Tracing.end") {
      cdp.emit("Tracing.dataCollected", { value: events.toReversed() });
      cdp.emit("Tracing.tracingComplete", { dataLossOccurred: loss });
    }
  };
  cdp.detach = async () => { calls.push("detach"); };
  const page = { evaluate: async (_, marker) => {
    const starting = marker.endsWith("-start");
    if (!starting && markFailure) throw new Error("Page closed");
    const epoch = starting ? 10_000 : 28_250;
    events.push({ cat: "blink.user_timing", name: marker, pid: starting || !badMarks ? 10 : 12, tid: 1,
      ts: traceStartUs + (epoch - 10_000) * 1000 });
    return epoch;
  } };
  const stop = await startPlaybackNativeCadenceTrace({ newBrowserCDPSession: async () => cdp }, page, { role });
  const result = await stop({ windowStartEpochMs, cutoffEpochMs });
  assert.equal(await stop(), result, "Repeated cleanup does not mark or stop twice");
  assert.deepEqual(calls, ["Tracing.start", "Tracing.end", "detach"]);
  return result;
}

test("native tail proves 30 or 60 pulls per second while the media cadence remains 30", async () => {
  for (const hz of [30, 60]) {
    const result = await cadenceFixture({ hz });
    assert.equal(result.complete, true);
    assert.deepEqual(result.window, { startEpochMs: windowStartEpochMs, cutoffEpochMs, durationMs: 15_000,
      coverageBeforeMs: 3000, coverageAfterMs: 250, clockDeltaMs: 0 });
    assert.equal(result.cadence.pullRateHz, hz);
    assert.equal(result.cadence.pulls, hz * 15);
    assert.deepEqual(result.cadence.pullsBySecond, Array(15).fill(hz));
    assert.equal(result.cadence.pullIntervals.samples, hz * 15 - 1);
    assert.equal(result.cadence.deadlineWidths.samples, hz * 15);
    for (const name of ["p05Ms", "p50Ms", "p95Ms"]) {
      assert.ok(Math.abs(result.cadence.pullIntervals[name] - 1000 / hz) <= 0.001);
      assert.ok(Math.abs(result.cadence.deadlineWidths[name] - 1000 / hz) <= 0.001);
    }
    assert.equal(result.cadence.uniqueSelectedFrames, 450);
    assert.equal(result.cadence.compositorFrames, 450);
  }
});

test("native tail retains incomplete evidence without treating it as a measured contrast", async () => {
  const malformed = await cadenceFixture({ rows: [pull(windowStartUs, null)] });
  assert.equal(malformed.complete, false);
  assert.equal(malformed.invalidDeadlineEvents, 1);
  assert.equal(malformed.invalidIntervals, 1);
  for (const [settings, reason] of [
    [{ loss: true }, "trace-loss-or-unreported"],
    [{ badMarks: true }, "renderer-markers"],
    [{ markFailure: true }, "stop-marker"],
    [{ rows: Array.from({ length: 8192 }, (_, i) => pull(windowStartUs + i)) }, "event-cap"],
  ]) {
    const result = await cadenceFixture(settings);
    assert.equal(result.complete, false);
    assert.ok(result.reasons.includes(reason));
    if (reason === "event-cap") assert.ok(result.omittedEvents > 0);
    if (reason === "renderer-markers" || reason === "stop-marker") assert.equal(result.cadence.pulls, 0);
  }
});

const burstStartEpochMs = 10_000, burstStopEpochMs = 32_000;
const burst = { onsetEpochMs: 17_000, detectedEpochMs: 17_900, drops: 8 };
const traceUsAt = epochMs => traceStartUs + (epochMs - burstStartEpochMs) * 1000;

async function burstFixture({ input = {}, loss = false, stopPid = 10, clockOffsetUs = 0, discard = false, rows = [] } = {}) {
  const events = [
    { cat: "blink.user_timing", name: playbackBurstTraceMarker(role, "start"), pid: 10, tid: 1, ts: traceStartUs },
    ...rows,
    { cat: "blink.user_timing", name: playbackBurstTraceMarker(role, "stop"), pid: stopPid, tid: 1,
      ts: traceUsAt(burstStopEpochMs) + clockOffsetUs },
  ];
  const cdp = new EventEmitter();
  const calls = [];
  cdp.send = async (method, args) => {
    calls.push(method);
    if (method === "Tracing.start") assert.deepEqual(args, {
      transferMode: "ReportEvents", traceConfig: { includedCategories: ["media", "blink.user_timing"],
        excludedCategories: ["*"], recordMode: "recordUntilFull", traceBufferSizeInKb: 65536 },
    });
    if (method === "Tracing.end") {
      cdp.emit("Tracing.dataCollected", { value: events });
      cdp.emit("Tracing.tracingComplete", { dataLossOccurred: loss });
    }
  };
  cdp.detach = async () => { calls.push("detach"); };
  const collect = await startPlaybackNativeBurstTrace({ newBrowserCDPSession: async () => cdp }, { role });
  const receipt = discard ? collect() : collect({
    startAnchorEpochMs: burstStartEpochMs, stopAnchorEpochMs: burstStopEpochMs, cutoffEpochMs, burst, ...input,
  });
  assert.equal(collect(), receipt);
  const result = await receipt;
  assert.deepEqual(calls, ["Tracing.start", "Tracing.end", "detach"]);
  return result;
}

test("native burst keeps the role's full pipeline pre-roll and clips to the fixed playback cutoff", async () => {
  const lateBurst = { onsetEpochMs: 24_000, detectedEpochMs: 24_900, drops: 9 };
  const windowBeginUs = traceUsAt(22_000), windowStopUs = traceUsAt(cutoffEpochMs);
  const pts = 38_000_000;
  const result = await burstFixture({ input: { burst: lateBurst }, rows: [
    pull(windowStopUs),
    pull(windowBeginUs - 1),
    { ...frame("VideoFrameSubmitter::SubmitFrame", windowBeginUs + 5000, pts), ph: "X", dur: 123 },
    frame("VideoFrameCompositor::SetCurrentFrame", windowBeginUs + 4000, pts),
    frame("VideoRendererImpl::Render", windowBeginUs + 3000, pts),
    pull(windowBeginUs + 500, 33_333, 11),
    { cat: "media", name: "VideoDecoderStream::Decode", pid: 10, tid: 5, ts: windowBeginUs + 1000, ph: "b",
      args: { decoder_buffer: "{timestamp=38000000 fixture}" } },
    pull(windowBeginUs),
  ] });
  assert.equal(result.status, "captured");
  assert.equal(result.complete, true);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.burst, lateBurst);
  assert.deepEqual(result.window, { startEpochMs: 22_000, endEpochMs: cutoffEpochMs, cutoffEpochMs, durationMs: 6000,
    startTraceTimeUs: windowBeginUs, endTraceTimeUs: windowStopUs, clockDeltaMs: 0, rendererPid: 10 });
  assert.deepEqual(result.events.map(([name, pid, , ts]) => [name, pid, ts - windowBeginUs]), [
    ["VideoFrameCompositor::UpdateCurrentFrame", 10, 0],
    ["VideoDecoderStream::Decode", 10, 1000],
    ["VideoRendererImpl::Render", 10, 3000],
    ["VideoFrameCompositor::SetCurrentFrame", 10, 4000],
    ["VideoFrameSubmitter::SubmitFrame", 10, 5000],
  ]);
  assert.equal(result.events[1][4].inputPtsUs, pts);
  assert.deepEqual(result.events[4][4], { framePtsUs: pts, phase: "X", durationUs: 123 });
});

test("native burst stops and detaches for absent triggers, missing metadata and invalid anchors", async () => {
  const noBurst = await burstFixture({ input: { burst: null } });
  assert.equal(noBurst.status, "no-burst");
  assert.equal(noBurst.window, null);
  assert.deepEqual(noBurst.events, []);
  for (const [settings, reason] of [
    [{ discard: true }, "burst-input"],
    [{ stopPid: 11 }, "renderer-markers"],
    [{ clockOffsetUs: 6000 }, "clock-alignment"],
    [{ input: { burst: { ...burst, onsetEpochMs: 11_000 } } }, "window-coverage"],
    [{ input: { stopAnchorEpochMs: cutoffEpochMs - 1 } }, "anchor-times"],
  ]) {
    const result = await burstFixture(settings);
    assert.equal(result.status, "incomplete");
    assert.ok(result.reasons.includes(reason));
    assert.deepEqual(result.events, []);
  }
});

test("native burst retains observed rows but reports Chrome and projection loss independently", async () => {
  const rows = [
    pull(traceUsAt(15_000)),
    frame("VideoRendererImpl::Render", traceUsAt(15_001), 42),
  ];
  const result = await burstFixture({ loss: true, rows });
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.reasons, ["trace-loss-or-unreported"]);
  assert.deepEqual(result.events.map(row => row[3]), [traceUsAt(15_000), traceUsAt(15_001)]);
  assert.equal(result.window.endEpochMs, burst.onsetEpochMs + 8000);

  const beforeWindow = pull(traceUsAt(14_000));
  const limited = await burstFixture({ rows: [...rows, ...Array(200_000).fill(beforeWindow)] });
  assert.equal(limited.status, "incomplete");
  assert.equal(limited.dataLossOccurred, false);
  assert.ok(limited.reasons.includes("event-cap"));
  assert.equal(limited.omittedEvents, 4);
});
