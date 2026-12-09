import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { measureHttp } from "./support/playback-http-body.mjs";

const origin = "https://fixture.invalid";
const media = "/media/uhd/segment-1.m4s", other = "/media/hd/segment-1.m4s";
const range = { "Content-Range": "bytes 20-29/40" };

async function fixture(objectIds = new Map([[media, 0], [other, 1]])) {
  const cdp = new EventEmitter();
  cdp.send = async () => {};
  const snapshot = await measureHttp({ newCDPSession: async () => cdp }, {}, origin, null, () => null, objectIds, () => 102_000);
  return {
    snapshot,
    request: (requestId, time, path = media) => cdp.emit("Network.requestWillBeSent", {
      requestId, request: { url: origin + path, method: "GET" }, timestamp: 10 + time, wallTime: 100 + time,
    }),
    response: (requestId, time, status, headers = {}) => cdp.emit("Network.responseReceived", {
      requestId, timestamp: 10 + time, response: { status, headers },
    }),
    data: (requestId, time, dataLength) => cdp.emit("Network.dataReceived", { requestId, timestamp: 10 + time, dataLength }),
    terminal: (requestId, time, success = true) => cdp.emit(success ? "Network.loadingFinished" : "Network.loadingFailed", {
      requestId, timestamp: 10 + time,
    }),
  };
}

test("physical HTTP records are opt-in and retain retries and partial media at the common cutoff", async () => {
  const { snapshot, request, response, data, terminal } = await fixture();
  request("range", 0);
  response("range", 0.125, 206, { "cOnTeNt-RaNgE": " \tBytes 20-29/40\t" });
  data("range", 0.25, 10);
  terminal("range", 0.375);

  request("retry", 0.5);
  response("retry", 0.625, 200);
  data("retry", 0.75, 7);
  terminal("retry", 0.875, false);

  request("partial", 1);
  response("partial", 1.125, 206, { "content-range": "bytes 0-19/40" });
  data("partial", 2, 3);
  data("partial", 2.125, 17);
  terminal("partial", 2.25);

  request("aborted", 1.25, other);
  terminal("aborted", 1.375, false);
  request("late-headers", 1.75, other);
  response("late-headers", 2.125, 206, range);
  request("late-request", 2.125);

  const legacy = snapshot(100_000, true);
  assert.equal(Object.hasOwn(legacy, "httpRanges"), false);
  assert.deepEqual(legacy, {
    originBodyBytes: 20, originIncompleteBytes: 10, originOverlappingBodyBytes: 3, originUnlocatedBodyBytes: 10,
    originRequests: 5, originIncompleteRequests: 4, originFailedRequests: 2,
    firstOriginRequestMs: 0, firstOriginResponseMs: 125,
    matchedMedia: { http: [[0, 20, 3], [1, 0, 2]] },
  });
  const { httpRanges, ...withRanges } = snapshot(100_000, true, { ranges: true });
  assert.deepEqual(withRanges, legacy);
  assert.deepEqual(httpRanges, [
    { id: 0, status: 206, start: 20, end: 30, objectBytes: 40, bodyBytes: 10,
      requestEpochMs: 100_000, responseEpochMs: 100_125, complete: true, failed: false },
    { id: 0, status: 200, start: null, end: null, objectBytes: null, bodyBytes: 7,
      requestEpochMs: 100_500, responseEpochMs: 100_625, complete: false, failed: true },
    { id: 0, status: 206, start: 0, end: 20, objectBytes: 40, bodyBytes: 3,
      requestEpochMs: 101_000, responseEpochMs: 101_125, complete: false, failed: false },
    { id: 1, status: null, start: null, end: null, objectBytes: null, bodyBytes: 0,
      requestEpochMs: 101_250, responseEpochMs: null, complete: false, failed: true },
    { id: 1, status: null, start: null, end: null, objectBytes: null, bodyBytes: 0,
      requestEpochMs: 101_750, responseEpochMs: null, complete: false, failed: false },
  ]);
});

test("ambiguous or invalid 206 headers invalidate only the physical HTTP evidence", async () => {
  const invalid = [undefined, "bytes 20-29/*", "bytes 30-29/40", "bytes 20-40/40", "bytes 20-29/9007199254740992",
    "bytes 20-29/40\nbytes 20-29/40", "bytes 20-29/40, bytes 20-29/40", "bytes 20-29/40\n"];
  const cases = invalid.map(value => ({ "Content-Range": value }));
  cases.push({ ...range, "content-range": range["Content-Range"] }, { ...range, "content-type": "multipart/byteranges; boundary=fixture" });
  for (const headers of cases) {
    const { snapshot, request, response, data, terminal } = await fixture();
    request("invalid", 0);
    response("invalid", 0.125, 206, headers);
    data("invalid", 0.25, 10);
    terminal("invalid", 0.375);
    const { httpRanges, originBodyBytes, matchedMedia } = snapshot(100_000, true, { ranges: true });
    assert.equal(httpRanges, null, JSON.stringify(headers));
    assert.equal(originBodyBytes, 10);
    assert.deepEqual(matchedMedia, { http: [[0, 10, 1]] });
  }
});

test("physical HTTP records refuse a reused request identity, double response or aliased object", async () => {
  const records = await fixture();
  records.request("media", 0);
  records.response("media", 0.125, 206, range);
  records.response("media", 0.25, 206, range);
  assert.equal(records.snapshot(100_000, true, { ranges: true }).httpRanges, null);

  const reused = await fixture();
  reused.request("media", 0);
  reused.request("media", 0.125, other);
  assert.equal(reused.snapshot(100_000, true, { ranges: true }).httpRanges, null);

  const aliased = await fixture(new Map([[media, 0], [other, 0]]));
  aliased.request("media", 0);
  aliased.request("other", 0.125, other);
  assert.equal(aliased.snapshot(100_000, true, { ranges: true }).httpRanges, null);
});
