import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import Hls from "hls.js";
import { useLiveSegmentBoundary } from "../demo/live-segment-boundary.mjs";

const events = Hls.Events;

function fixture() {
  const document = Object.assign(new EventTarget(), { visibilityState: "visible", defaultView: new EventTarget() });
  const media = Object.assign(new EventTarget(), { ownerDocument: document, currentTime: 0, seeking: false });
  const details = { live: true, startTimeOffset: null, partTarget: 0, partList: null };
  const level = { height: 2160, details };
  const hls = Object.assign(new EventEmitter(), {
    media, config: { startPosition: -1, startOnSegmentBoundary: false, progressive: false },
    levels: [level], hasEnoughToStart: false,
  });
  const manifest = { startTimeOffset: null, audioTracks: [] };
  const load = { frag: { type: "main", sn: 3, level: 0, initSegment: { url: "/init.mp4" } } };
  const emit = (event, payload) => hls.emit(event, event, payload);
  const install = () => useLiveSegmentBoundary(hls, events, media);
  return { hls, media, document, details, manifest, load, emit, install };
}

test("the first playable live fragment uses the boundary once, even with a nested next load", () => {
  const { hls, manifest, load, emit, install } = fixture();
  hls.on(events.FRAG_BUFFERED, () => {
    assert.equal(hls.config.startOnSegmentBoundary, true, "hls.js must see the option during its initial seek");
    hls.hasEnoughToStart = true;
    emit(events.FRAG_LOADING, { frag: { ...load.frag, sn: 4 } });
  });
  install();
  emit(events.MANIFEST_LOADED, manifest);
  emit(events.FRAG_LOADING, { frag: { type: "main", sn: "initSegment" } });
  assert.equal(hls.config.startOnSegmentBoundary, false);
  emit(events.FRAG_LOADING, load);
  assert.equal(hls.config.startOnSegmentBoundary, true);
  emit(events.FRAG_BUFFERED, load);
  assert.equal(hls.config.startOnSegmentBoundary, false);
  assert.equal(hls.listenerCount(events.FRAG_LOADING), 0);
});

test("the video codec identifies a Sapflow rendition without a declared resolution", () => {
  const { hls, manifest, load, emit, install } = fixture();
  Object.assign(hls.levels[0], { height: 0, videoCodec: "avc1.640033", audioCodec: "mp4a.40.2" });
  install();
  emit(events.MANIFEST_LOADED, manifest);
  emit(events.FRAG_LOADING, load);
  assert.equal(hls.config.startOnSegmentBoundary, true);
  hls.hasEnoughToStart = true;
  emit(events.FRAG_BUFFERED, load);
  assert.equal(hls.config.startOnSegmentBoundary, false);
});

test("an adaptive start ignores the bandwidth probe and arms the first playable demand", () => {
  const { hls, manifest, load, emit, install } = fixture();
  hls.levels.push({ ...hls.levels[0], height: 720 });
  install();
  emit(events.MANIFEST_LOADED, manifest);
  emit(events.LEVEL_SWITCHING, { level: 0 });
  emit(events.FRAG_LOADING, { frag: { ...load.frag, bitrateTest: true } });
  assert.equal(hls.config.startOnSegmentBoundary, false);
  emit(events.LEVEL_SWITCHING, { level: 1 });
  const firstMedia = { frag: { ...load.frag, level: 1 } };
  emit(events.FRAG_LOADING, firstMedia);
  assert.equal(hls.config.startOnSegmentBoundary, true);
  hls.hasEnoughToStart = true;
  emit(events.FRAG_BUFFERED, firstMedia);
  assert.equal(hls.config.startOnSegmentBoundary, false);
});

test("an unqualified first demand cannot activate this option later", async (t) => {
  const cases = [
    ["VOD", ({ details }) => { details.live = false; }],
    ["audio-only rendition", ({ hls }) => Object.assign(hls.levels[0], { height: 0, audioCodec: "mp4a.40.2" })],
    ["master start offset of zero", ({ manifest }) => { manifest.startTimeOffset = 0; }],
    ["media start offset", ({ details }) => { details.startTimeOffset = -1; }],
    ["external audio", ({ manifest }) => { manifest.audioTracks.push({ url: "/audio.m3u8" }); }],
    ["part signalling", ({ details }) => { details.partTarget = 0.5; }],
    ["part request", ({ load }) => { load.part = { index: 0 }; }],
    ["transport stream", ({ load }) => { load.frag.initSegment = null; }],
    ["gap", ({ load }) => { load.frag.gap = true; }],
    ["explicit start position", ({ hls }) => { hls.config.startPosition = 10; }],
    ["seek in progress", ({ media }) => { media.seeking = true; }],
  ];
  for (const [name, change] of cases) await t.test(name, () => {
    const state = fixture();
    const { hls, manifest, load, emit, install } = state;
    change(state);
    install();
    emit(events.MANIFEST_LOADED, manifest);
    emit(events.FRAG_LOADING, load);
    assert.equal(hls.config.startOnSegmentBoundary, false);
    assert.equal(hls.listenerCount(events.FRAG_LOADING), 0);
  });
});

test("an interrupted initial load cannot change a later seek or recovery", async (t) => {
  const cases = [
    ["early level switch", ({ emit }) => emit(events.LEVEL_SWITCHING, { level: 1 })],
    ["level list replacement", ({ emit, hls }) => emit(events.LEVELS_UPDATED, { levels: hls.levels.slice(1) })],
    ["emergency downshift", ({ emit, load }) => emit(events.FRAG_LOAD_EMERGENCY_ABORTED, load)],
    ["replacement demand", ({ emit, load }) => emit(events.FRAG_LOADING, { frag: { ...load.frag, level: 1 } })],
    ["same-level retry", ({ emit, load }) => emit(events.FRAG_LOADING, load)],
    ["seek", ({ media }) => media.dispatchEvent(new Event("seeking"))],
    ["native error", ({ media }) => media.dispatchEvent(new Event("error"))],
    ["hls.js error before a same-instance restart", ({ emit }) => emit(events.ERROR, { fatal: false })],
    ["media detach", ({ emit }) => emit(events.MEDIA_DETACHING)],
    ["player destroy", ({ emit }) => emit(events.DESTROYING)],
    ["hidden tab", ({ document }) => {
      document.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    }],
    ["page hide", ({ document }) => document.defaultView.dispatchEvent(new Event("pagehide"))],
  ];
  for (const [name, interrupt] of cases) await t.test(name, () => {
    const state = fixture();
    const { hls, manifest, load, emit, install } = state;
    hls.levels.push({ ...hls.levels[0], height: 720 });
    install();
    emit(events.MANIFEST_LOADED, manifest);
    emit(events.FRAG_LOADING, load);
    assert.equal(hls.config.startOnSegmentBoundary, true);
    interrupt(state);
    assert.equal(hls.config.startOnSegmentBoundary, false);
    emit(events.FRAG_BUFFERED, load);
    emit(events.FRAG_LOADING, { frag: { ...load.frag, level: 1 } });
    assert.equal(hls.config.startOnSegmentBoundary, false);
    assert.equal(hls.listenerCount(events.FRAG_BUFFERED), 0);
  });
});
