import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { summarizeSapflowAudienceDelay } from "./sapflow-audience-delay-report.mjs";

const peer = "peer-first";

function receipt(target, index, { onlyHorizon = false } = {}) {
  const startEpochMs = (index + 1) * 100_000;
  const columns = ["level", "sequence", "bytes", "sha256", "path", "discontinuity"];
  const media = { columns, objects: [[null, null, 10, "1".repeat(64), `/media/s${index}_init.mp4`, null],
    ...[17, 18, 19].map(sequence => [0, sequence, 100, sequence.toString(16).repeat(32), `/media/s${index}_seg${sequence}.mp4`, 0])] };
  if (index % 2) media.objects.reverse();
  const init = media.objects.findIndex(row => row[0] === null);
  const id = sequence => media.objects.findIndex(row => row[1] === sequence);
  const rooms = [peer, "off"].map(mode => ({ mode, viewers: ["donor", "receiver"].map(role => {
    const receiver = role === "receiver";
    const wantedTarget = receiver ? target : 8;
    const sequences = receiver && target === 8 && onlyHorizon ? [17, 18, 19] : [17, 18];
    const accepted = sequences.map(sequence => [id(sequence), 100]);
    const receivedFromPeer = receiver && mode === peer && target === 11 && !onlyHorizon;
    const http = [[init, 10, 1], ...sequences.map(sequence => [id(sequence), receivedFromPeer && sequence === 18 ? 20 : 100, 1])];
    return { role, start: startEpochMs + 3, qualitySampleEpochMs: startEpochMs + 30_032,
      droppedVideoFrames: 0, stallEvents: 0, stallMs: 0, fatalErrors: 0,
      firstFrameMs: 400, firstMediaTime: 12, lastMediaTime: 41, lastFrameAgeMs: 36, presented: 710,
      firstFrameVisibility: { state: "visible", intersection: 1 }, terminalVisibility: { state: "visible", intersection: 1 },
      visible: true, isLive: true, paused: false, resolutions: ["1280x720"], nativeError: null, decodedAudioBytes: 1,
      liveLagSamples: Array.from({ length: 25 }, (_, row) => [startEpochMs + 5003 + row * 1000, wantedTarget + 0.25, wantedTarget]),
      originBodyBytes: http.reduce((sum, row) => sum + row[1], 0), originIncompleteBytes: receivedFromPeer ? 20 : 0,
      originRequests: http.length, peerBytes: receivedFromPeer ? 80 : 0, uploadedBytes: 0,
      matchedMedia: { accepted, acceptedBefore: accepted.length, acceptedAfter: accepted.length, http } };
  }) }));
  return { version: 2, kind: "relayswarm-sapflow-playback", network: "loopback", scenario: "steady", observationMs: 30_000,
    relaySwarm: { gitCommit: "a".repeat(40), dirty: false }, platform: { os: "linux", arch: "x64", node: "v24" },
    chrome: "159.0.8154.58", fixtureSha256: "a".repeat(64), binaries: { sapflowSha256: "b".repeat(64), rtmpPublisherSha256: "c".repeat(64) },
    liveSequenceStart: 24, liveSequenceEnd: 54, ok: true, media, rooms,
    delay: { receiverTargetSeconds: target, startEpochMs, cutoffEpochMs: startEpochMs + 30_000 } };
}

const abba = options => [8, 11, 11, 8].map((target, index) => receipt(target, index, options));

test("remaps the same media across receipt-local indexes, separates residual and common bodies and compares both orders", () => {
  const report = summarizeSapflowAudienceDelay(abba());
  assert.equal(report.status, "pass");
  assert.deepEqual(report.pairs.map(pair => pair.receiptPositions), [{ control: 1, candidate: 2 }, { control: 4, candidate: 3 }]);
  for (const { modes } of report.pairs) {
    const candidate = modes[peer];
    assert.deepEqual(candidate.wholeHttp.bodyBytes, { control: 420, candidate: 340, delta: -80 });
    assert.deepEqual(candidate.wholeHttp.incompleteBodyBytes, { control: 0, candidate: 20, delta: 20 });
    assert.deepEqual(candidate.matchedMedia.commonBodyBytes, { control: 400, candidate: 320, delta: -80 });
    assert.deepEqual(candidate.matchedMedia.residualBodyBytes, { control: 20, candidate: 20, delta: 0 });
    assert.equal(candidate.matchedMedia.viewers.find(viewer => viewer.role === "donor").commonBodyBytes.delta, 0);
    assert.equal(candidate.lag.adjustedReceiverP50Seconds, 3);
    assert.equal(modes.off.wholeHttp.bodyBytes.delta, 0);
  }
});

test("a shorter HTTP horizon alone cannot qualify fixed accepted work", () => {
  const report = summarizeSapflowAudienceDelay(abba({ onlyHorizon: true }));
  assert.equal(report.proofs.attribution, "pass");
  assert.equal(report.proofs.observedDelay, "pass");
  assert.equal(report.proofs.originHttp, "fail");
  assert.equal(report.status, "fail");
  for (const { modes } of report.pairs) {
    assert.equal(modes[peer].wholeHttp.bodyBytes.delta, -100);
    assert.equal(modes[peer].matchedMedia.commonBodyBytes.delta, 0);
    assert.equal(modes[peer].matchedMedia.residualBodyBytes.delta, -100);
  }
});

test("strict quality stays red and attributed numerical evidence stays visible", () => {
  const receipts = abba();
  receipts[1].ok = false;
  receipts[1].rooms[1].viewers[0].droppedVideoFrames = 1;
  const report = summarizeSapflowAudienceDelay(receipts);
  assert.equal(report.status, "fail");
  assert.equal(report.proofs.quality, "fail");
  assert.equal(report.proofs.strictPlayback, "fail");
  assert.equal(report.proofs.attribution, "pass");
  assert.equal(report.proofs.originHttp, "pass");
  assert.equal(report.pairs[0].modes[peer].matchedMedia.commonBodyBytes.delta, -80);
});

test("insufficient live publication progress preserves both byte measurements", () => {
  const receipts = abba();
  receipts[1].ok = false;
  receipts[1].liveSequenceEnd = 48;
  const report = summarizeSapflowAudienceDelay(receipts);
  assert.equal(report.status, "fail");
  assert.equal(report.proofs.provenance, "pass");
  assert.equal(report.proofs.exposure, "fail");
  assert.equal(report.pairs[0].modes[peer].wholeHttp.bodyBytes.delta, -80);
  assert.equal(report.pairs[0].modes[peer].matchedMedia.commonBodyBytes.delta, -80);
});

test("quality snapshots must be taken within the one-second terminal window", () => {
  const receipts = abba();
  const viewer = receipts[1].rooms[0].viewers[0], cutoff = receipts[1].delay.cutoffEpochMs;
  viewer.qualitySampleEpochMs = cutoff + 1000;
  assert.equal(summarizeSapflowAudienceDelay(receipts).proofs.quality, "pass");
  for (const offset of [-1, 1001]) {
    viewer.qualitySampleEpochMs = cutoff + offset;
    const report = summarizeSapflowAudienceDelay(receipts);
    assert.equal(report.proofs.quality, "incomplete");
    assert.equal(report.pairs[0].modes[peer].candidate[0].quality.qualitySampleAfterCutoffMs, offset);
    assert.equal(report.pairs[0].modes[peer].matchedMedia.commonBodyBytes.delta, -80);
  }
});

test("an 11s target does not establish observed lag and a shared shift in donor lag is insufficient", () => {
  const noContrast = abba();
  for (const sample of noContrast[1].rooms[0].viewers[1].liveLagSamples) sample[1] -= 3;
  assert.equal(summarizeSapflowAudienceDelay(noContrast).proofs.observedDelay, "fail");
  const shiftedDonor = abba();
  for (const sample of shiftedDonor[1].rooms[0].viewers[0].liveLagSamples) sample[1] += 3;
  assert.equal(summarizeSapflowAudienceDelay(shiftedDonor).proofs.observedDelay, "fail");
  const excessiveControlContrast = abba();
  for (const sample of excessiveControlContrast[1].rooms[1].viewers[1].liveLagSamples) sample[1] += 2;
  assert.equal(summarizeSapflowAudienceDelay(excessiveControlContrast).proofs.observedDelay, "fail");
  const missingSamples = abba();
  missingSamples[1].rooms[0].viewers[1].liveLagSamples.splice(10, 1);
  assert.equal(summarizeSapflowAudienceDelay(missingSamples).proofs.observedDelay, "incomplete");
});

test("different native digests and missing attribution cannot qualify", () => {
  const differentObject = abba();
  differentObject[1].media.objects.find(row => row[1] === 17)[3] = "d".repeat(64);
  const changed = summarizeSapflowAudienceDelay(differentObject);
  assert.equal(changed.proofs.attribution, "incomplete");
  assert.equal(changed.proofs.originHttp, "incomplete");
  assert.equal(changed.pairs[0].modes[peer].wholeHttp.bodyBytes.delta, -80);
  const unknown = abba();
  unknown[2].rooms[0].viewers[1].matchedMedia.http = null;
  assert.equal(summarizeSapflowAudienceDelay(unknown).proofs.attribution, "incomplete");
});

test("source changes, run order and overlapping windows cannot qualify", () => {
  const wrongChrome = abba();
  wrongChrome[1].chrome = "160.0.0.0";
  const wrongOrder = abba();
  wrongOrder.reverse();
  const wrongWindow = abba();
  wrongWindow[1].delay.startEpochMs = wrongWindow[0].delay.startEpochMs;
  wrongWindow[1].delay.cutoffEpochMs = wrongWindow[0].delay.cutoffEpochMs;
  for (const receipts of [wrongChrome, wrongOrder, wrongWindow]) {
    const report = summarizeSapflowAudienceDelay(receipts);
    assert.equal(report.status, "incomplete");
    assert.equal(report.proofs.provenance, "incomplete");
  }
});

test("CLI emits structured incomplete proof with a nonzero exit for absent arms", () => {
  const path = fileURLToPath(new URL("./sapflow-audience-delay-report.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [path], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).status, "incomplete");
});
