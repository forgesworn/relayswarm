import test from "node:test";
import assert from "node:assert/strict";
import { observeRangeTraffic, rangeTraffic, routeClass } from "../src/browser/range-traffic.mjs";

test("verified overlap excludes retries and counts a short ending once", () => {
  const total = rangeTraffic();
  const observer = observeRangeTraffic(total, { size: 15, pieceSize: 4, pieces: Array(4) });
  observer.range({ start: 1, end: 4 }, "payload");
  observer.range({ start: 2, end: 4 }, "payload");
  observer.range({ start: 0, end: 1 }, "abort");
  observer.delivered(8);
  assert.deepEqual(total, { ...rangeTraffic(), delivered: 1, objectBytes: 15, originBodyBytes: 18, peerCreditBytes: 7,
    overlapBytes: 3, repeatedHttpBytes: 7, cancelledRanges: 1 });
});

test("a failed object contributes no delivered bytes and a disjoint one has no overlap", () => {
  const total = rangeTraffic(), config = { size: 15, pieceSize: 4, pieces: Array(4) };
  observeRangeTraffic(total, config).range({ start: 0, end: 4 }, "payload");
  const observer = observeRangeTraffic(total, config);
  observer.range({ start: 0, end: 3 }, "payload");
  observer.delivered(12);
  assert.equal(total.originBodyBytes, 12);
  assert.equal(total.peerCreditBytes, 3);
  assert.equal(total.overlapBytes, 0);
  assert.equal(total.repeatedHttpBytes, 0);
});

test("both ends of a candidate pair must be known for direct download selection", () => {
  for (const value of ["host/host", "srflx/prflx", "host/srflx"]) assert.equal(routeClass(value), "direct");
  for (const value of ["host/relay", "relay/host", "relay/relay"]) assert.equal(routeClass(value), "relay");
  for (const value of ["unknown", "host/?", "host", "other/host"]) assert.equal(routeClass(value), "unknown");
});
