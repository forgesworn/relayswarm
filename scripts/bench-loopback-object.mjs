#!/usr/bin/env node
// Compare verified whole-object completion after each local transport is ready.
// This development benchmark starts no encoder and uses no external services.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { NativeDhtTransport } from "../src/native-dht-transport.mjs";
import { requestObject, serveAuthorizedObject, sha256Hex } from "../src/object-transfer.mjs";
import { startLocalDht } from "../test/support/local-dht.mjs";
import { openBrowserObjectBenchmark, rawDataChannelProfile } from "./bench-loopback-browser.mjs";
import { openQuicObjectBenchmark, openWebTransportObjectBenchmark } from "./bench-loopback-quic.mjs";
import { netemDelta, readNetem, transportRoute } from "./bench-loopback-netem.mjs";

const { values } = parseArgs({ options: {
  chrome: { type: "string", default: process.env.CHROME_PATH },
  "quic-binary": { type: "string" },
  "webtransport-binary": { type: "string" },
  "compare-chrome-drain": { type: "boolean" },
  "compare-chrome-raw-datachannel": { type: "boolean" },
  "trace-chrome-drain": { type: "boolean" },
  "linux-loopback-witness": { type: "boolean" },
  samples: { type: "string", default: "10" },
  "deadline-ms": { type: "string", default: "3000" },
} });
function integer(value, name, max) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(name + " must be an integer between 1 and " + max);
  return n;
}

const samples = integer(values.samples, "--samples", 30);
const deadlineMs = integer(values["deadline-ms"], "--deadline-ms", 30_000);
const compareChromeDrain = values["compare-chrome-drain"];
const compareRawDataChannel = values["compare-chrome-raw-datachannel"];
const compareWebTransport = values["webtransport-binary"];
const loopbackWitness = values["linux-loopback-witness"];
const traceChromeDrain = values["trace-chrome-drain"] === true;
const refillComparison = loopbackWitness && compareChromeDrain ? { chromeDrainTrace: traceChromeDrain } : {};
assert(!(compareChromeDrain && (values["quic-binary"] || compareWebTransport)), "--compare-chrome-drain compares Chrome thresholds only");
assert(!(compareWebTransport && values["quic-binary"]), "--webtransport-binary compares the two Chrome transports only");
assert(!compareRawDataChannel || !(compareChromeDrain || traceChromeDrain || compareWebTransport || values["quic-binary"]),
  "--compare-chrome-raw-datachannel compares Chrome WASM and raw DataChannel only");
assert(!loopbackWitness || process.platform === "linux" && (compareWebTransport || compareChromeDrain),
  "--linux-loopback-witness requires Linux and either the WebTransport or Chrome refill comparison");
const require = createRequire(import.meta.url);
const localAddresses = new Set(Object.values(networkInterfaces()).flat().map(({ address }) => address));
const sizes = [200_000, 670_000, 6 * 1024 * 1024];

async function openNativeBenchmark() {
  const dht = await startLocalDht();
  let holder, receiver;
  const objects = new Map();
  const close = async () => {
    await Promise.allSettled([holder?.close(), receiver?.close()]);
    await dht.close();
  };
  try {
    const options = { bootstrap: dht.bootstrap, connectionTimeoutMs: 5_000, transferTimeoutMs: deadlineMs + 5_000 };
    holder = new NativeDhtTransport(options);
    receiver = new NativeDhtTransport(options);
    await Promise.all([holder.ready(), receiver.ready()]);
    await holder.listen((stream, authorization) => serveAuthorizedObject(stream, authorization, () => objects.get(authorization.requestId)));
  } catch (error) {
    await close();
    throw error;
  }

  return { close, async sample(bytes, sha256) {
    const expected = { requestId: randomUUID(), size: bytes.length, sha256 };
    let stream, timeout;
    objects.set(expected.requestId, bytes);
    try {
      holder.authorize({ ...expected, transportPublicKey: receiver.publicKey, nostrPubkey: "0".repeat(64) });
      const dial = performance.now();
      stream = await receiver.connect(holder.publicKey);
      const readyMs = performance.now() - dial;
      assert(localAddresses.has(stream.rawStream?.remoteHost), "Native stream did not use an address on this host.");
      const started = performance.now();
      const received = await Promise.race([
        requestObject(stream, expected),
        new Promise(resolve => {
          timeout = setTimeout(() => resolve(null), Math.max(0, deadlineMs - (performance.now() - started)));
        }),
      ]);
      const requestMs = performance.now() - started;
      if (received) assert.equal(received.length, bytes.length); // requestObject already verified SHA-256.
      const deadlineMet = received !== null && requestMs <= deadlineMs;
      return { readyMs, requestMs, verifiedBytes: deadlineMet ? bytes.length : 0, deadlineMet };
    } finally {
      clearTimeout(timeout);
      stream?.destroy();
      objects.delete(expected.requestId);
    }
  } };
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(fraction * sorted.length) - 1].toFixed(2));
}

function summarise(rows) {
  const completed = rows.filter(row => row.deadlineMet);
  const ready = rows.map(row => row.readyMs);
  const request = completed.map(row => row.requestMs);
  return {
    attempts: rows.length,
    missedDeadlines: rows.length - completed.length,
    verifiedBytesBeforeDeadline: completed.reduce((total, row) => total + row.verifiedBytes, 0),
    readyMs: { p50: percentile(ready, 0.5), p90: percentile(ready, 0.9) },
    successfulRequestMs: { p50: percentile(request, 0.5), p90: percentile(request, 0.9) },
  };
}

let quic, native, browser, webTransport;
const loopbackSamples = [];
try {
  if (loopbackWitness) readNetem();
  if (values["quic-binary"]) quic = await openQuicObjectBenchmark(values["quic-binary"]);
  if (!compareChromeDrain && !compareRawDataChannel && !compareWebTransport) native = await openNativeBenchmark();
  browser = await openBrowserObjectBenchmark({ executablePath: values.chrome, traceDrain: traceChromeDrain, loopbackWitness });
  if (compareWebTransport) {
    webTransport = await openWebTransportObjectBenchmark(compareWebTransport, browser.origin);
    assert.equal(await browser.verifyWebTransportPin(webTransport.endpoint), true);
  }
  const measurements = [];
  for (const size of sizes) {
    const bytes = Buffer.alloc(size);
    for (let index = 0; index < size; index++) bytes[index] = (index * 31 + 7) & 255;
    const sha256 = sha256Hex(bytes);
    const modes = [{ name: "chromeWebRtc", measure: () => browser.sample(size, sha256, deadlineMs), rows: [] }];
    if (compareRawDataChannel) {
      modes.push({ name: "chromeRawDataChannel", measure: () => browser.sample(size, sha256, deadlineMs, { rawDataChannel: true }), rows: [] });
    } else if (compareChromeDrain) {
      modes.push({ name: "chromeEarlierRefill", measure: () => browser.sample(size, sha256, deadlineMs, { earlierRefill: true }), rows: [] });
    } else if (webTransport) {
      modes.push({ name: "chromeWebTransport", measure: () => browser.sampleWebTransport(webTransport.endpoint, size, sha256, deadlineMs), rows: [] });
    } else {
      modes.push({ name: "hyperDht", measure: () => native.sample(bytes, sha256), rows: [] });
    }
    if (quic) modes.push({ name: "nativeQuic", measure: () => quic.sample(size, sha256, deadlineMs), rows: [] });
    for (let index = 0; index < samples; index++) {
      // Each transport runs first once per cycle.
      const offset = index % modes.length;
      const order = [...modes.slice(offset), ...modes.slice(0, offset)];
      for (const { name, measure, rows } of order) {
        const observation = loopbackWitness ? { size, trial: index + 1, arm: name } : null;
        if (observation) loopbackSamples.push(observation);
        try {
          if (observation) observation.before = readNetem();
          const row = await measure();
          if (observation) {
            if (row.iceFailure) {
              observation.iceFailure = row.iceFailure;
              throw new Error(row.failure);
            }
            observation.sample = row;
            // Give trailing close packets time to leave the queue in both profiles.
            // This and both counter reads lie outside the browser's timed sample.
            await delay(35);
            observation.after = readNetem();
            observation.traffic = netemDelta(observation.before, observation.after, row.verifiedBytes);
            observation.route = transportRoute(name, row, webTransport?.endpoint);
          }
          assert.equal(row.verifiedBytes, row.deadlineMet ? size : 0);
          rows.push(row);
        } catch (error) {
          if (observation) {
            observation.failure = error.message;
            try { observation.after ??= readNetem(); }
            catch (counterError) { observation.counterFailure = counterError.message; }
          }
          throw new Error(name + " sample " + (index + 1) + " for " + size + " bytes failed", { cause: error });
        }
      }
    }
    measurements.push({ size, sha256, ...Object.fromEntries(modes.map(({ name, rows }) => [name, { summary: summarise(rows), rows }])) });
  }
  const receipt = {
    deadlineMs,
    node: process.version,
    host: { platform: process.platform, arch: process.arch },
    chrome: browser.version,
    ...(native ? { hyperDht: require("hyperdht/package.json").version } : {}),
    ...(quic ? { nativeQuic: { implementation: "quic-go", version: quic.version, goVersion: quic.goVersion } } : {}),
    ...(webTransport ? { chromeWebTransport: { implementation: "webtransport-go", version: webTransport.webTransportVersion,
      quicGoVersion: webTransport.quicGoVersion, goVersion: webTransport.goVersion, wrongCertificateHashRejected: true } } : {}),
    ...(compareRawDataChannel ? { chromeRawDataChannel: { ...rawDataChannelProfile, order: "alternating", ordered: true, reliable: true,
      scope: "Development-only comparison of WASM PeerLink and a minimal JS fixture on the same native Chrome WebRTC transport." } } : {}),
    scope: "One local host, fresh channel or stream per object. Setup excludes runtime launch, bootstrap and signalling service. Timed requests include normal receiver digest validation.",
    ...(loopbackWitness ? { syntheticMicrophoneGranted: true, loopbackSamples, ...refillComparison } : {}),
    measurements,
  };
  console.log(JSON.stringify(receipt, null, 2));
} catch (error) {
  if (loopbackWitness) console.log(JSON.stringify({ deadlineMs, chrome: browser?.version ?? null,
    syntheticMicrophoneGranted: Boolean(browser), loopbackSamples, ...refillComparison, failure: error.message }));
  throw error;
} finally {
  try { await Promise.all([native?.close(), browser?.close(), quic?.close()]); }
  finally { await webTransport?.close(); }
}
