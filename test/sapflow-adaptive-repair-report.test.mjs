import assert from "node:assert/strict";
import { test } from "node:test";

import { inspectAdaptivePeerRepair } from "./sapflow-adaptive-repair-report.mjs";

const epoch = 10_000;
const pieceSize = 98_304;
const size = 7 * pieceSize + 651;
const id = 1;
const sequence = 15;
const media = { container: "fmp4", sha256: "a".repeat(64), objects: [[1, null, 100], [1, sequence, size]] };

function fixture(refuse) {
  const state = (c, finished = false) => ({ c, next: finished ? null : 930, late: true, finished });
  const origin = p => ({ t: "origin", p });
  const transfer = (op, at, fields, commands = [], finished = false) =>
    ({ k: "xfer", load: 4, op, at, ...fields, out: state(commands, finished) });
  const prefix = [0, 1], tail = [1, 8];
  const deliver = [{ t: "deliver" }];
  const rows = [
    { k: "load", load: 4, at: 100, sn: sequence, level: 1, cc: 0, budgetMs: 1500, limitMs: 1700, budgetGeometry: { durationMs: 2000 } },
    transfer("start", 135, { size, pieceSize, pieces: 8, deadline: 930, holders: [[1, 2]], qualificationAdaptivePeerWindowMs: 830 },
      [{ t: "request", peer: 1, p: prefix }, origin(tail)]),
    { k: "request", load: 4, at: 160, level: 1, cc: 0, holder: 2, id: 3, range: prefix, expectedBytes: pieceSize,
      receivedBytes: refuse ? 0 : pieceSize, outcome: refuse ? "none" : "payload" },
    ...(refuse ? [
      transfer("failed", 161, { source: 1 }, [origin(prefix)]),
      transfer("delivered", 200, { source: "origin", p: prefix, bytes: pieceSize }),
      transfer("delivered", 220, { source: "origin", p: tail, bytes: size - pieceSize }, deliver, true),
    ] : [
      transfer("delivered", 161, { source: 1, p: prefix, bytes: pieceSize }, [{ t: "request", peer: 1, p: [4, 6] }]),
      transfer("delivered", 220, { source: "origin", p: tail, bytes: size - pieceSize }, [{ t: "cancel", peer: 1 }, ...deliver], true),
      { k: "request", load: 4, at: 221, level: 1, cc: 0, holder: 2, id: 3, range: [4, 6], receivedBytes: 0, outcome: "abort" },
    ]),
    { k: "xferFinish", load: 4, at: 231, reason: "delivered", delivered: true, verifiedBytes: size,
      originBytes: refuse ? size : size - pieceSize },
  ];
  const response = (start, end, at) => ({ id, status: 206, start, end, objectBytes: size, bodyBytes: end - start,
    requestEpochMs: epoch + at, responseEpochMs: epoch + at + 10, complete: true, failed: false });
  const httpRanges = [response(pieceSize, size, 139), ...(refuse ? [response(0, pieceSize, 163)] : [])];
  return {
    publication: { publicationEpochMs: epoch }, cutoffEpochMs: epoch + 30_000,
    viewers: [
      { role: "donor", peerRepairWitness: { id, range: prefix, atEpochMs: epoch + 145, refused: refuse } },
      { role: "audience", swarmTrace: { v: 1, capacity: 8192, dropped: 0, epochAtBaseMs: epoch, rows } },
    ],
    roomHttp: { viewers: [{ role: "donor" }, { role: "audience", httpRanges, matchedMedia: { accepted: [[id, size]],
      http: [[id, refuse ? size : size - pieceSize, httpRanges.length]] } }] },
  };
}

test("the control body excludes the exact singleton verified from the planned peer", () => {
  assert.deepEqual(inspectAdaptivePeerRepair(fixture(false), media, { refuse: false }), {
    status: "pass", ok: true, id, sequence, objectBytes: size, pieceSize, refused: false,
    originBytes: size - pieceSize, verifiedPeerBytes: pieceSize, httpRequests: 1, boundedPeerWindowMs: 830,
    donorWantAtEpochMs: epoch + 145, initialRequestAtEpochMs: epoch + 139, repairRequestAtEpochMs: null, deliveredAtEpochMs: epoch + 231,
  });
});

test("the witnessed refusal repairs only that singleton through one exact 206", () => {
  const result = inspectAdaptivePeerRepair(fixture(true), media, { refuse: true });
  assert.equal(result.status, "pass");
  assert.equal(result.originBytes, size);
  assert.equal(result.verifiedPeerBytes, 0);
  assert.equal(result.httpRequests, 2);
  assert.equal(result.repairRequestAtEpochMs, epoch + 163);
});

test("an unproven or contradictory join cannot prove the singleton repair", async t => {
  const mutations = [
    ["missing physical data", "missing-physical-http-ranges", (_row, http) => { http.httpRanges = null; }],
    ["missing donor", "invalid-donor-want-witness", row => { row.viewers[0].peerRepairWitness = null; }],
    ["same-size wrong catalogue identity", "unknown-uhd-object", row => { row.viewers[0].peerRepairWitness.id = 0; }],
    ["duplicate HLS acceptance", "object-not-accepted-exactly-once", (_row, http) => http.matchedMedia.accepted.push([id, size])],
    ["lost trace", "missing-or-dropped-transfer-trace", row => { row.viewers[1].swarmTrace.dropped = 1; }],
    ["duplicate demand", "missing-or-ambiguous-bounded-load", (_row, _http, rows) => rows.push({ ...rows[0], load: 5 })],
    ["different planned holder", "unexpected-peer-request-result", (_row, _http, rows) => { rows[2].holder = 1; }],
    ["timeout instead of refusal", "unexpected-peer-request-result", (_row, _http, rows) => { rows[2].outcome = "timeout"; }],
    ["refusal without Core failure", "missing-refused-peer-settlement", (_row, _http, rows) => { rows[3].op = "tick"; }],
    ["wrong verified source", "verified-delivery-does-not-match-lanes", (_row, _http, rows) => { rows[4].source = 1; }],
    ["late initial HTTP", "initial-origin-not-before-donor-want", (_row, http) => {
      http.httpRanges[0].requestEpochMs = epoch + 151;
      http.httpRanges[0].responseEpochMs = epoch + 161;
    }],
    ["repair began before refusal", "invalid-or-premature-singleton-repair", (row, http, rows) => {
      row.viewers[0].peerRepairWitness.atEpochMs = epoch + 158;
      rows[3].at = 160;
      http.httpRanges[1].requestEpochMs = epoch + 155;
    }],
    ["whole retry", "invalid-or-overlapping-physical-http-ranges", (_row, http) => http.httpRanges.push({ ...http.httpRanges[0], status: 200 })],
    ["duplicate physical repair", "invalid-or-overlapping-physical-http-ranges", (_row, http) => http.httpRanges.push({ ...http.httpRanges[1] })],
    ["short HTTP body", "invalid-or-overlapping-physical-http-ranges", (_row, http) => { http.httpRanges[1].bodyBytes--; }],
    ["late repair response", "invalid-or-overlapping-physical-http-ranges", (row, http) => { http.httpRanges[1].responseEpochMs = row.cutoffEpochMs + 1; }],
    ["different aggregate request count", "physical-http-ledger-mismatch", (_row, http) => { http.matchedMedia.http[0][2]++; }],
    ["contradictory terminal byte attribution", "missing-or-inconsistent-terminal-delivery", (_row, _http, rows) => { rows.at(-1).originBytes--; }],
  ];
  for (const [name, reason, change] of mutations) await t.test(name, () => {
    const row = fixture(true);
    change(row, row.roomHttp.viewers[1], row.viewers[1].swarmTrace.rows);
    assert.deepEqual(inspectAdaptivePeerRepair(row, media, { refuse: true }), { status: "incomplete", ok: false, reason });
  });
});
