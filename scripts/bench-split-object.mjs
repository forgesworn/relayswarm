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
} });
const samples = Number(values.samples);
assert([2, 4, 6].includes(samples), "--samples must be 2, 4 or 6");
assert(!values["webtransport-binary"] || samples === 6, "The three-arm comparison requires six trials for balanced order");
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
};

function orderedArms(arms, trial) {
  if (arms.length === 2) return trial % 2 ? arms.toReversed() : arms;
  const offset = trial % arms.length;
  const rotated = [...arms.slice(offset), ...arms.slice(0, offset)];
  return Math.floor(trial / arms.length) % 2 ? rotated.reverse() : rotated;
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
  const arms = [
    { name: "chromeWebRtc", sample: ({ size, sha256 }) => benchmark.sample(size, sha256, deadlineMs) },
    { name: "chromeRawDataChannel", sample: ({ size, sha256 }) => benchmark.sample(size, sha256, deadlineMs, { rawDataChannel: true }) },
  ];
  if (values["webtransport-binary"]) {
    webTransport = await openWebTransportObjectBenchmark(values["webtransport-binary"], benchmark.origin,
      { peerSeat: true, donorCommand: room.donorCommand });
    assert.equal(await benchmark.verifyWebTransportPin(webTransport.endpoint), true, "Chrome accepted an incorrect certificate pin");
    receipt.webTransport = { version: webTransport.webTransportVersion, quicGoVersion: webTransport.quicGoVersion,
      goVersion: webTransport.goVersion, wrongCertificateRejected: true };
    arms.push({ name: "chromeWebTransport", sample: ({ size, sha256 }) => benchmark.sampleWebTransport(webTransport.endpoint, size, sha256, deadlineMs) });
  }

  for (const profileDelay of delayProfiles) {
    controller.signal.throwIfAborted();
    const qdisc = await room.setDelay(profileDelay);
    const udpRoundTripsMs = await room.udpRoundTrips();
    assert.equal(udpRoundTripsMs.length, 3);
    assert.ok(udpRoundTripsMs.every(ms => Number.isFinite(ms) && ms > 0));
    const profile = { delayMs: profileDelay, udpRoundTripsMs, qdisc, samples: [] };
    receipt.profiles.push(profile);
    for (const [sizeIndex, object] of objects.entries()) {
      for (let trial = 0; trial < samples; trial++) {
        const order = orderedArms(arms, trial + sizeIndex + receipt.profiles.length - 1);
        for (const arm of order) {
          controller.signal.throwIfAborted();
          const observation = { size: object.size, trial: trial + 1, arm: arm.name };
          profile.samples.push(observation);
          pending = observation;
          const before = await room.delaySnapshot();
          const sample = await arm.sample(object);
          observation.sample = sample;
          assert.equal(typeof sample.deadlineMet, "boolean");
          assert.ok(Number.isFinite(sample.readyMs) && sample.readyMs >= 0);
          assert.ok(Number.isFinite(sample.requestMs) && sample.requestMs >= 0);
          assert.equal(sample.verifiedBytes, sample.deadlineMet ? object.size : 0);
          assert.ok(!sample.deadlineMet || sample.requestMs <= deadlineMs);
          if (arm.name !== "chromeWebTransport") assert.ok(sample.path, "Missing reciprocal native ICE evidence");
          // Wait for bounded close traffic outside the renderer's timed interval.
          await delay(40, null, { signal: controller.signal });
          observation.traffic = attestTraffic(before, await room.delaySnapshot(), profileDelay, sample.verifiedBytes);
          pending = undefined;
        }
      }
    }
  }
  const zeroUpper = Math.max(...receipt.profiles.filter(profile => profile.delayMs === 0).map(profile => Math.min(...profile.udpRoundTripsMs)));
  const delayLower = Math.min(...receipt.profiles.filter(profile => profile.delayMs === 12).map(profile => Math.min(...profile.udpRoundTripsMs)));
  assert.ok(delayLower - zeroUpper >= 18, "UDP calibration did not establish the added two-seat RTT");
  const rows = receipt.profiles.flatMap(profile => profile.samples);
  assert.equal(rows.length, delayProfiles.length * objects.length * samples * arms.length);
  receipt.summary = { zeroUpperMs: zeroUpper, delayLowerMs: delayLower, measuredAttempts: rows.length,
    onTime: rows.filter(row => row.sample.deadlineMet).length };
} catch (error) {
  receipt.failures.push(error.phase ? `${error.phase}: ${error.message}` : error.message);
  if (pending) pending.failure = receipt.failures.at(-1);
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
