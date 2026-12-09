#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { release } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { sha256Hex } from "../src/object-transfer.mjs";
import { openSplitBrowserObjectBenchmark } from "./bench-loopback-browser.mjs";
import { openWebTransportObjectBenchmark } from "./bench-loopback-quic.mjs";

const { values } = parseArgs({ options: {
  chrome: { type: "string", default: process.env.CHROME_PATH },
  "webtransport-binary": { type: "string" },
  samples: { type: "string", default: "6" },
  reuse: { type: "boolean", default: false },
} });
const samples = Number(values.samples);
assert([2, 4, 6].includes(samples), "--samples must be 2, 4 or 6");
const { reuse } = values;
assert(!reuse || values["webtransport-binary"], "--reuse requires the WebTransport donor fixture");
assert(!values["webtransport-binary"] || samples === 6, "Matched WebTransport comparisons require six balanced trials");
assert(values.chrome, "Set --chrome or CHROME_PATH to the pinned Chrome executable");

const deadlineMs = 3000;
const delayProfiles = [0, 12, 12, 0];
const objects = [200_000, 670_000, 6 * 1024 * 1024].map(size => {
  const bytes = Buffer.alloc(size);
  for (let index = 0; index < size; index++) bytes[index] = (index * 31 + 7) & 255;
  return { size, sha256: sha256Hex(bytes) };
});
const roles = ["donor", "audience"];
const receipt = {
  sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  chrome: null, node: process.version, kernel: release(),
  scope: "Synthetic object transfer between separate browser network namespaces on one Linux host.",
  deadlineMs, objects, profiles: [], failures: [],
  ...(reuse && { mode: "reused" }),
};

function orderedArms(arms, trial) {
  if (arms.length === 2) return trial % 2 ? arms.toReversed() : arms;
  const offset = trial % arms.length;
  const rotated = [...arms.slice(offset), ...arms.slice(0, offset)];
  return Math.floor(trial / arms.length) % 2 ? rotated.reverse() : rotated;
}

function* schedule(arms, profileNumber) {
  if (reuse) {
    for (let trial = 0; trial < samples; trial++) {
      const offset = (trial + profileNumber - 1) % objects.length;
      const round = [...objects.slice(offset), ...objects.slice(0, offset)];
      for (const arm of orderedArms(arms, trial + profileNumber - 1)) {
        yield { trial, arm, sequence: [...round, ...round] };
      }
    }
    return;
  }
  for (const [sizeIndex, object] of objects.entries()) {
    for (let trial = 0; trial < samples; trial++) {
      for (const arm of orderedArms(arms, trial + sizeIndex + profileNumber - 1)) {
        yield { trial, arm, sequence: [object] };
      }
    }
  }
}

function assertRequest(sample, object) {
  assert.equal(typeof sample.deadlineMet, "boolean");
  assert.ok(Number.isFinite(sample.requestMs) && sample.requestMs >= 0);
  assert.equal(sample.verifiedBytes, sample.deadlineMet ? object.size : 0);
  assert.ok(!sample.deadlineMet || sample.requestMs <= deadlineMs);
}

function attestTraffic(before, after, profileDelay, verifiedBytes) {
  const counters = ["bytes", "packets", "drops", "overlimits"];
  const traffic = Object.fromEntries(roles.map(role => {
    assert.equal(before[role].delayMs, profileDelay, `${role} started on the wrong qdisc delay`);
    assert.equal(after[role].delayMs, profileDelay, `${role} ended on the wrong qdisc delay`);
    const delta = Object.fromEntries(counters.map(key => {
      assert.ok(Number.isSafeInteger(before[role][key]) && before[role][key] >= 0);
      assert.ok(Number.isSafeInteger(after[role][key]) && after[role][key] >= before[role][key]);
      return [key, after[role][key] - before[role][key]];
    }));
    assert.ok(delta.bytes > 0 && delta.packets > 0, `${role} did not use the shaped private link`);
    assert.equal(delta.drops, 0, `${role} qdisc recorded loss in the delay-only control`);
    return [role, delta];
  }));
  assert.ok(traffic.donor.bytes >= verifiedBytes, "Donor qdisc did not account for the verified object");
  return traffic;
}

const controller = new AbortController();
const stop = () => controller.abort(new Error("Interrupted benchmark"));
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

let benchmark, webTransport, pending;
try {
  assert.equal(process.platform, "linux", "This comparison needs Linux network namespaces");
  assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }), "", "Use committed benchmark source");
  benchmark = await openSplitBrowserObjectBenchmark({ executablePath: values.chrome, signal: controller.signal });
  const { room } = benchmark;
  receipt.chrome = benchmark.version;
  assert.equal(new Set(roles.map(role => room.namespaceInodes[role])).size, 2);
  assert.ok(roles.every(role => room.browserVersions[role] === receipt.chrome));
  receipt.browserSeats = { namespaceInodes: room.namespaceInodes, versions: room.browserVersions };
  const arms = [{
    name: "chromeWebRtc", sample: ([{ size, sha256 }]) => benchmark.sample(size, sha256, deadlineMs),
    sequence: sequence => benchmark.sampleSequence(sequence, deadlineMs),
  }];
  if (!reuse) {
    arms.push({ name: "chromeRawDataChannel", sample: ([{ size, sha256 }]) =>
      benchmark.sample(size, sha256, deadlineMs, { rawDataChannel: true }) });
  }
  if (values["webtransport-binary"]) {
    webTransport = await openWebTransportObjectBenchmark(values["webtransport-binary"], benchmark.origin,
      { peerSeat: true, donorCommand: room.donorCommand, reuse });
    assert.equal(await benchmark.verifyWebTransportPin(webTransport.endpoint), true, "Chrome accepted an incorrect certificate pin");
    receipt.webTransport = { version: webTransport.webTransportVersion, quicGoVersion: webTransport.quicGoVersion,
      goVersion: webTransport.goVersion, wrongCertificateRejected: true };
    if (reuse) {
      assert.equal(webTransport.maxReusedRequests, objects.length * 2);
      receipt.webTransport.maxReusedRequests = webTransport.maxReusedRequests;
    }
    arms.push({ name: "chromeWebTransport",
      sample: ([{ size, sha256 }]) => benchmark.sampleWebTransport(webTransport.endpoint, size, sha256, deadlineMs),
      sequence: sequence => benchmark.sampleWebTransportSequence(webTransport.endpoint, sequence, deadlineMs) });
  }

  for (const profileDelay of delayProfiles) {
    controller.signal.throwIfAborted();
    const qdisc = await room.setDelay(profileDelay);
    const udpRoundTripsMs = await room.udpRoundTrips();
    assert.equal(udpRoundTripsMs.length, 3);
    assert.ok(udpRoundTripsMs.every(ms => Number.isFinite(ms) && ms > 0));
    const profile = { delayMs: profileDelay, udpRoundTripsMs, qdisc, samples: [] };
    receipt.profiles.push(profile);
    for (const { trial, arm, sequence } of schedule(arms, receipt.profiles.length)) {
      controller.signal.throwIfAborted();
      const observation = { trial: trial + 1, arm: arm.name,
        ...(reuse ? { sizes: sequence.map(object => object.size) } : { size: sequence[0].size }) };
      profile.samples.push(observation);
      pending = observation;
      const before = await room.delaySnapshot();
      const sample = reuse ? await arm.sequence(sequence) : await arm.sample(sequence);
      observation.sample = sample;
      assert.ok(Number.isFinite(sample.readyMs) && sample.readyMs >= 0);
      const requests = reuse ? sample.requests : [sample];
      assert.ok(requests.length > 0 && requests.length <= sequence.length);
      for (const [index, request] of requests.entries()) assertRequest(request, sequence[index]);
      if (sample.interruption) {
        assert.ok(reuse && arm.name === "chromeWebRtc", "Unexpected interruption outside the reused WebRTC arm");
        const { afterPosition, reason, drainMs } = sample.interruption;
        assert.equal(afterPosition, requests.length);
        assert.equal(requests.at(-1).deadlineMet, false);
        assert.ok(["request-abort", "request-timeout"].includes(reason));
        assert.ok(Number.isFinite(drainMs) && drainMs >= 0);
        assert.deepEqual(sample.path.stableThroughClose, { donor: true, audience: true });
        observation.blockedPositions = sequence.slice(afterPosition).map((object, index) =>
          ({ position: afterPosition + index + 1, size: object.size }));
      } else assert.equal(requests.length, sequence.length);
      if (arm.name !== "chromeWebTransport") {
        assert.ok(sample.path.before, "Missing initial reciprocal native ICE evidence");
        if (!sample.interruption) assert.deepEqual(sample.path.after, sample.path.before);
      }
      if (reuse && arm.name === "chromeWebRtc") assert.deepEqual(sample.donorRequests, sequence.slice(0, requests.length));
      const verifiedBytes = requests.reduce((sum, request) => sum + request.verifiedBytes, 0);
      // Wait for bounded close traffic outside the renderer's timed interval.
      await delay(40, null, { signal: controller.signal });
      observation.traffic = attestTraffic(before, await room.delaySnapshot(), profileDelay, verifiedBytes);
      pending = undefined;
    }
  }
  const zeroUpper = Math.max(...receipt.profiles.filter(profile => profile.delayMs === 0).map(profile => Math.min(...profile.udpRoundTripsMs)));
  const delayLower = Math.min(...receipt.profiles.filter(profile => profile.delayMs === 12).map(profile => Math.min(...profile.udpRoundTripsMs)));
  assert.ok(delayLower - zeroUpper >= 18, "UDP calibration did not establish the added two-seat RTT");
  const rows = receipt.profiles.flatMap(profile => profile.samples);
  assert.equal(rows.length, delayProfiles.length * samples * arms.length * (reuse ? 1 : objects.length));
  const measured = rows.flatMap(row => reuse ? row.sample.requests : [row.sample]);
  receipt.summary = { zeroUpperMs: zeroUpper, delayLowerMs: delayLower, measuredAttempts: measured.length,
    onTime: measured.filter(row => row.deadlineMet).length };
  if (reuse) {
    const blockedPositions = rows.reduce((sum, row) => sum + (row.blockedPositions?.length ?? 0), 0);
    const plannedPositions = rows.length * objects.length * 2;
    assert.equal(plannedPositions, measured.length + blockedPositions);
    Object.assign(receipt.summary, { measuredSessions: rows.length, plannedPositions, blockedPositions,
      interruptedSessions: rows.filter(row => row.sample.interruption).length });
  }
} catch (error) {
  receipt.failures.push(error.phase ? `${error.phase}: ${error.message}` : error.message);
  if (pending) {
    pending.failure = receipt.failures.at(-1);
    if (error.partial) pending.partial = error.partial;
  }
  if (error.phase && error.cause?.message) {
    const detail = error.cause.message.split("\n", 1)[0].slice(0, 300);
    if (pending) pending.detail = detail;
    else receipt.failureDetail = detail;
  }
} finally {
  try { await webTransport?.close(); }
  catch (error) { receipt.failures.push(`WebTransport closure: ${error.message}`); }
  try { receipt.cleanup = await benchmark?.close(); }
  catch (error) { receipt.failures.push(`Browser closure: ${error.message}`); }
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}

receipt.measurementValid = receipt.failures.length === 0 && receipt.cleanup?.ok === true && receipt.cleanup.namespacesRemoved === roles.length;
console.log(JSON.stringify(receipt, null, 2));
if (!receipt.measurementValid) process.exitCode = 1;
