import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { createSplitObjectSeat, runSplitObjectSample, runSplitObjectSequence } from "./bench-loopback-browser-seats.mjs";
import { launchPeerEgressRoom, peerAddresses } from "../test/support/peer-egress-browser-room.mjs";

const fixtureRoot = fileURLToPath(new URL("../", import.meta.url));
const readyTimeoutMs = 10_000;
export const rawDataChannelProfile = Object.freeze({ chunkBytes: 16 * 1024, highWaterBytes: 128 * 1024, lowThresholdBytes: 32 * 1024 });

async function digestObject(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// Serialized into the two fixtures so the same raw sender and receiver can
// share a renderer or run in independent browser seats.
function rawChannelEvents(pc, channel, onFailure) {
  const listeners = new AbortController();
  function listen(target, name, handler) {
    target.addEventListener(name, event => {
      try { handler(event); }
      catch (error) { onFailure(error); }
    }, { signal: listeners.signal });
  }
  listen(channel, "error", () => { throw new Error("Raw DataChannel raised an error"); });
  listen(channel, "close", () => { throw new Error("Raw DataChannel closed during the sample"); });
  listen(pc, "connectionstatechange", () => {
    if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
      throw new Error("Raw DataChannel native connection was " + pc.connectionState);
    }
  });
  return { listen, close: () => listeners.abort() };
}

function prepareRawDonor(pc, donor, source, sha256, onFailure) {
  const { chunkBytes, highWaterBytes, lowThresholdBytes } = rawDataChannelProfile;
  const id = 1;
  donor.bufferedAmountLowThreshold = lowThresholdBytes;
  const { listen, close } = rawChannelEvents(pc, donor, onFailure);
  let sent = 0, holderSawRequest = false;
  function pump() {
    if (!holderSawRequest || sent === source.length) return;
    // Like the core, stop before the next chunk when already over high water.
    while (sent < source.length && donor.bufferedAmount <= highWaterBytes) {
      const end = Math.min(sent + chunkBytes, source.length);
      donor.send(source.subarray(sent, end));
      sent = end;
    }
    if (sent === source.length) donor.send(JSON.stringify({ t: "eof", id }));
  }
  listen(donor, "message", ({ data }) => {
    const request = typeof data === "string" ? JSON.parse(data) : null;
    if (holderSawRequest || request?.t !== "want" || request.id !== id || request.k !== sha256) {
      throw new Error("Raw DataChannel received an invalid object request");
    }
    holderSawRequest = true;
    donor.send(JSON.stringify({ t: "meta", id, size: source.length }));
    pump();
  });
  listen(donor, "bufferedamountlow", pump);
  return { sawRequest: () => holderSawRequest, close };
}

function prepareRawRecipient(pc, recipient, size, sha256, onFailure) {
  const { chunkBytes } = rawDataChannelProfile;
  const id = 1;
  recipient.binaryType = "arraybuffer";
  const { promise, resolve, reject } = Promise.withResolvers();
  // The channel can fail before request() starts in split mode. Retain the
  // original rejected promise without an unhandled rejection in the renderer.
  promise.catch(() => {});
  const { listen, close } = rawChannelEvents(pc, recipient, error => {
    onFailure(error);
    reject(error);
  });
  let requestAt, body;
  let receivedBytes = 0, firstByteMs = null, metadataReceived = false, ended = false;
  function settle(outcome) {
    resolve({ outcome, receivedBytes, firstByteMs, metadataReceived, body: outcome === "payload" ? body : null });
  }
  listen(recipient, "message", ({ data }) => {
    if (ended) throw new Error("Raw DataChannel received a message after the object ended");
    if (typeof data === "string") {
      const response = JSON.parse(data);
      if (response?.id === id && response.t === "meta" && !metadataReceived && response.size === size) {
        metadataReceived = true;
      } else if (response?.id === id && response.t === "eof" && metadataReceived && receivedBytes === size) {
        ended = true;
        settle("payload");
      } else {
        throw new Error("Raw DataChannel received invalid object metadata or EOF");
      }
      return;
    }
    if (!metadataReceived || !(data instanceof ArrayBuffer) || receivedBytes >= size ||
        data.byteLength !== Math.min(chunkBytes, size - receivedBytes)) {
      throw new Error("Raw DataChannel received an invalid object chunk");
    }
    firstByteMs ??= performance.now() - requestAt;
    body ??= new Uint8Array(size);
    body.set(new Uint8Array(data), receivedBytes);
    receivedBytes += data.byteLength;
  });
  return {
    request(at, signal) {
      requestAt = at;
      listen(signal, "abort", () => {
        if (ended) return; // Finish authenticating an already complete body.
        ended = true;
        close();
        settle("abort");
      });
      recipient.send(JSON.stringify({ t: "want", id, k: sha256 }));
      return promise;
    },
    close,
  };
}

// Serialized into the fixture. Keep only states, counts and fixture classes.
async function describeIceFailure(pcs, ice, phase, donorChannel, recipientChannel) {
  function sdpSummary(description) {
    const sdp = description?.sdp ?? "";
    return { type: description?.type ?? null, dataChannel: /^m=application /mu.test(sdp),
      candidates: (sdp.match(/^a=candidate:/gmu) ?? []).length };
  }

  async function readStats(pc) {
    let timer;
    try {
      return await Promise.race([pc.getStats().catch(() => null), new Promise(resolve => {
        // Bound diagnostics independently of the measured readiness watchdog.
        timer = setTimeout(() => resolve(null), 250);
      })]);
    } finally { clearTimeout(timer); }
  }

  const peers = await Promise.all(pcs.map(async (pc, index) => {
    const snapshot = {
      signalling: pc.signalingState, gathering: pc.iceGatheringState, ice: pc.iceConnectionState,
      connection: pc.connectionState, localDescription: sdpSummary(pc.localDescription),
      remoteDescription: sdpSummary(pc.remoteDescription), candidates: { ...ice[index] },
    };
    const report = await readStats(pc);
    if (report) {
      const rows = [...report.values()];
      const pairs = rows.filter(row => row.type === "candidate-pair");
      snapshot.checks = {
        localUdpHost: rows.filter(row => row.type === "local-candidate" && row.candidateType === "host" && row.protocol === "udp").length,
        remoteUdpHost: rows.filter(row => row.type === "remote-candidate" && row.candidateType === "host" && row.protocol === "udp").length,
        pairs: pairs.length, succeeded: pairs.filter(row => row.state === "succeeded").length,
        failed: pairs.filter(row => row.state === "failed").length,
        selected: rows.filter(row => row.type === "transport" && row.selectedCandidatePairId).length,
        requestsSent: pairs.reduce((total, row) => total + (row.requestsSent ?? 0), 0),
        responsesReceived: pairs.reduce((total, row) => total + (row.responsesReceived ?? 0), 0),
      };
    }
    return snapshot;
  }));
  return { phase, channels: [donorChannel?.readyState ?? null, recipientChannel?.readyState ?? null], peers };
}

// Serialized into the loopback page by esbuild. All measured times use the
// same renderer's monotonic clock. Compilation and payload creation are outside.
async function browserSample(cores, { bytesLength, sha256, deadlineMs, readyTimeoutMs, traceDrain, earlierRefill, loopbackWitness, rawDataChannel }) {
  const check = (condition, reason) => { if (!condition) throw new Error(reason); };
  const source = Uint8Array.from({ length: bytesLength }, (_, index) => (index * 31 + 7) & 255);
  const pcs = [new RTCPeerConnection({ iceServers: [] }), new RTCPeerConnection({ iceServers: [] })];
  const failures = [];
  const ice = loopbackWitness ? pcs.map(() => ({ hostUdp: 0, fixtureUdp: 0, mdnsUdp: 0, other: 0,
    complete: false, offered: 0, accepted: 0, rejected: 0 })) : null;
  const readyFailure = "Native Chrome DataChannels did not open within the readiness watchdog";
  let rtcPhase = "creating-channels", donorChannel, recipientChannel;
  let holder, receiver, rawDonor, rawRecipient, readyTimer, requestTimer;
  let holderSawRequest = false;

  function forwardIce(from, to, witness) {
    const pending = [];
    function flush() {
      if (!to.remoteDescription) return;
      for (const candidate of pending.splice(0)) {
        if (witness) witness.offered++;
        to.addIceCandidate(candidate).then(() => {
          if (witness) witness.accepted++;
        }, error => {
          if (witness) witness.rejected++;
          failures.push("ICE: " + error.name);
        });
      }
    }
    from.addEventListener("icecandidate", ({ candidate }) => {
      if (witness) {
        if (!candidate) witness.complete = true;
        else if (candidate.type === "host" && candidate.protocol === "udp") {
          witness.hostUdp++;
          if (candidate.address === "192.0.2.1" || candidate.address === "127.0.0.1") witness.fixtureUdp++;
          if (candidate.address?.endsWith(".local")) witness.mdnsUdp++;
        } else if (candidate.candidate) witness.other++;
      }
      if (candidate) pending.push(candidate);
      flush();
    });
    return flush;
  }

  async function checkPath(pc) {
    // Chrome can publish its final ICE statistics shortly after a channel
    // completes a fast transfer. Allow the witness to settle after timing.
    const expires = performance.now() + 3_000;
    let witness;
    do {
      const stats = await pc.getStats();
      const selected = [...stats.values()].filter(row => row.type === "transport" && row.selectedCandidatePairId);
      const pair = selected.length === 1 ? stats.get(selected[0].selectedCandidatePairId) : null;
      witness = { connection: pc.connectionState, ice: pc.iceConnectionState, selected: selected.length,
        state: pair?.state ?? null, nominated: pair?.nominated ?? null };
      if (pair?.type === "candidate-pair" && pair.state === "succeeded" && pair.nominated === true) {
        const endpoints = [];
        for (const id of [pair.localCandidateId, pair.remoteCandidateId]) {
          const candidate = stats.get(id);
          check(candidate?.candidateType === "host" && candidate.protocol === "udp",
            "Selected WebRTC path was not direct UDP host-to-host");
          if (loopbackWitness) {
            check((candidate.address === "192.0.2.1" || candidate.address === "127.0.0.1") &&
              Number.isSafeInteger(candidate.port) && candidate.port > 0,
            "Chrome did not expose a selected UDP endpoint inside the fixture");
            endpoints.push({ address: candidate.address, port: candidate.port });
          }
        }
        return loopbackWitness ? { local: endpoints[0], remote: endpoints[1] } : undefined;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (performance.now() < expires);
    throw new Error("Chrome did not report a nominated direct ICE pair: " + JSON.stringify(witness));
  }

  try {
    const [donorPC, recipientPC] = pcs;
    const toRecipient = forwardIce(donorPC, recipientPC, ice?.[0]);
    const toDonor = forwardIce(recipientPC, donorPC, ice?.[1]);
    donorChannel = donorPC.createDataChannel("loopback-object", { ordered: true });
    const isOpen = channel => channel.readyState === "open" ? Promise.resolve() :
      new Promise(resolve => channel.addEventListener("open", resolve, { once: true }));
    const bothOpen = Promise.all([isOpen(donorChannel), new Promise(resolve => {
      recipientPC.addEventListener("datachannel", async ({ channel }) => {
        recipientChannel = channel;
        await isOpen(channel);
        resolve(channel);
      }, { once: true });
    })]);
    const readyAt = performance.now();
    const negotiate = async () => {
      rtcPhase = "creating-offer";
      await donorPC.setLocalDescription(await donorPC.createOffer());
      rtcPhase = "applying-offer";
      await recipientPC.setRemoteDescription(donorPC.localDescription);
      toRecipient();
      rtcPhase = "creating-answer";
      await recipientPC.setLocalDescription(await recipientPC.createAnswer());
      rtcPhase = "applying-answer";
      await donorPC.setRemoteDescription(recipientPC.localDescription);
      toDonor();
      rtcPhase = "waiting-for-channels";
      const [, channel] = await bothOpen;
      return channel;
    };
    recipientChannel = await Promise.race([negotiate(), new Promise((_, reject) => {
      readyTimer = setTimeout(() => reject(new Error(readyFailure)), readyTimeoutMs);
    })]);
    const readyMs = performance.now() - readyAt;
    clearTimeout(readyTimer);
    check(!failures.length, failures.join(", "));
    rtcPhase = null;
    if (rawDataChannel) {
      check([donorChannel, recipientChannel].every(channel =>
        channel.ordered && channel.maxRetransmits === null && channel.maxPacketLifeTime === null),
      "Raw DataChannel did not negotiate an ordered reliable channel");
      const failure = error => failures.push(error.message);
      rawDonor = prepareRawDonor(donorPC, donorChannel, source, sha256, failure);
      rawRecipient = prepareRawRecipient(recipientPC, recipientChannel, source.length, sha256, failure);
    }
    // Register before the WASM callbacks so observations use the native queue
    // and message event before the core can refill the queue or handle the frame.
    let requestAt;
    let drain, recordLowRefill;
    if (traceDrain) {
      const sender = { queuedBinaryBytes: 0, lastEnqueueMs: null, lastEnqueueBufferedBytes: null,
        peakBufferedAfterBinaryBytes: 0,
        lowEvents: 0, lastLowMs: null, lastLowBufferedBytes: null, lowEventsWithRefill: 0,
        lastLowRefillMs: null };
      const recipient = { deliveredBinaryBytes: 0, lastBinaryMs: null, maxBinaryGapMs: null };
      let queuedBeforeLow;
      const nativeSend = donorChannel.send.bind(donorChannel);
      donorChannel.send = data => {
        nativeSend(data);
        if (typeof data === "string") return;
        sender.queuedBinaryBytes += data.byteLength;
        sender.lastEnqueueMs = performance.now() - requestAt;
        sender.lastEnqueueBufferedBytes = donorChannel.bufferedAmount;
        sender.peakBufferedAfterBinaryBytes = Math.max(sender.peakBufferedAfterBinaryBytes, sender.lastEnqueueBufferedBytes);
      };
      donorChannel.addEventListener("bufferedamountlow", () => {
        sender.lowEvents++;
        sender.lastLowMs = performance.now() - requestAt;
        sender.lastLowBufferedBytes = donorChannel.bufferedAmount;
        queuedBeforeLow = sender.queuedBinaryBytes;
      });
      recordLowRefill = () => {
        if (sender.queuedBinaryBytes === queuedBeforeLow) return;
        sender.lowEventsWithRefill++;
        sender.lastLowRefillMs = sender.lastLowMs;
      };
      recipientChannel.addEventListener("message", ({ data }) => {
        if (typeof data === "string") return;
        const at = performance.now() - requestAt;
        if (recipient.lastBinaryMs !== null) {
          recipient.maxBinaryGapMs = Math.max(recipient.maxBinaryGapMs ?? 0, at - recipient.lastBinaryMs);
        }
        recipient.deliveredBinaryBytes += data.byteLength;
        recipient.lastBinaryMs = at;
      });
      drain = () => ({
        resultMs: performance.now() - requestAt,
        sender: { ...sender, bufferedAtResultBytes: donorChannel.bufferedAmount,
          lowThresholdBytes: donorChannel.bufferedAmountLowThreshold, uploadsAtResult: holder.outboundInFlight,
          channelState: donorChannel.readyState },
        receiver: { ...recipient, channelState: recipientChannel.readyState },
      });
    }
    if (!rawRecipient) {
      const onClose = link => failures.push(link.closeReason);
      holder = cores[0].peerLink({ pubkey: "recipient", pc: donorPC, channel: donorChannel,
        maxSegmentBytes: source.length, onRequest: (_link, key) => {
          holderSawRequest = true;
          return key === sha256 ? source : null;
        }, onClose });
      if (recordLowRefill) donorChannel.addEventListener("bufferedamountlow", recordLowRefill);
      receiver = cores[1].peerLink({ pubkey: "holder", pc: recipientPC, channel: recipientChannel,
        maxSegmentBytes: source.length, onClose });
      check([holder, receiver].every(link => link.kind === "wasm" && !link.closed), "WASM peer links did not initialise");
    }
    // The experiment changes only the native wakeup threshold. CorePeerLink
    // sets the normal threshold in its constructor, before any upload starts.
    if (earlierRefill) donorChannel.bufferedAmountLowThreshold = 96 * 1024;
    const senderLowThresholdBytes = donorChannel.bufferedAmountLowThreshold;
    check(senderLowThresholdBytes === (earlierRefill ? 96 : 32) * 1024, "Unexpected native sender low-buffer threshold");

    const controller = new AbortController();
    let report, drainTrace;
    requestAt = performance.now();
    const transfer = async () => {
      let bytes;
      if (rawRecipient) {
        report = await rawRecipient.request(requestAt, controller.signal);
        holderSawRequest = rawDonor.sawRequest();
        bytes = report.body;
      } else {
        bytes = await receiver.request(sha256, deadlineMs, { signal: controller.signal,
          expectedSize: source.length, onResult: result => {
            report = result;
            drainTrace = drain?.();
          } });
      }
      if (bytes === null) {
        check(report?.outcome === "timeout" || report?.outcome === "abort" && controller.signal.aborted,
          "Whole-object transfer failed: " + (report?.outcome ?? "missing result"));
        return false;
      }
      check(report?.outcome === "payload" && bytes.byteLength === source.length, "Whole-object framing returned the wrong size or outcome");
      check(await digestObject(bytes) === sha256, "Received object does not match the independent SHA-256");
      return true;
    };
    // Abort a still-pending receive at the absolute deadline. If bytes already
    // arrived, finish authenticating them so a late hash mismatch stays fatal.
    // That late completion receives no deadline or byte credit.
    requestTimer = setTimeout(() => controller.abort(), Math.max(0, deadlineMs - (performance.now() - requestAt)));
    const verified = await transfer();
    const requestMs = performance.now() - requestAt;
    clearTimeout(requestTimer);
    rtcPhase = "selected-path";
    const selectedHostUdp = await Promise.all(pcs.map(checkPath));
    rtcPhase = null;
    check(!failures.length, failures.join(", "));
    const deadlineMet = verified && requestMs <= deadlineMs;
    const sample = { readyMs, requestMs, verifiedBytes: deadlineMet ? source.length : 0, deadlineMet, senderLowThresholdBytes };
    if (loopbackWitness) sample.selectedHostUdp = selectedHostUdp;
    if (traceDrain) {
      check(drainTrace && drainTrace.sender.queuedBinaryBytes <= source.length &&
        drainTrace.receiver.deliveredBinaryBytes <= drainTrace.sender.queuedBinaryBytes &&
        drainTrace.receiver.deliveredBinaryBytes === report.receivedBytes,
        "Native send, delivery and framed receive byte counters disagree");
      if (verified) check(report.receivedBytes === source.length, "Trace did not capture the complete verified response");
      sample.drainTrace = drainTrace;
    }
    if (!deadlineMet) sample.deadlineDiagnostics = {
      holderSawRequest,
      outcome: report?.outcome ?? null,
      metadataReceived: report?.metadataReceived ?? null,
      receivedBytes: report?.receivedBytes ?? null,
      firstByteMs: report?.firstByteMs ?? null,
    };
    return sample;
  } catch (error) {
    if (!ice || !rtcPhase) throw error;
    const failure = rtcPhase === "selected-path" ? "Chrome did not prove a selected direct UDP host path" :
      error.message === readyFailure ? readyFailure : "Native Chrome ICE negotiation failed";
    return { failure, iceFailure: await describeIceFailure(pcs, ice, rtcPhase, donorChannel, recipientChannel) };
  } finally {
    clearTimeout(readyTimer);
    clearTimeout(requestTimer);
    rawDonor?.close();
    rawRecipient?.close();
    holder?.close();
    receiver?.close();
    for (const pc of pcs) pc.close();
  }
}

// Timed in the audience renderer, including stream open, FIN and digest.
async function webTransportRequest(transport, { size, sha256, deadlineMs }, reuse) {
  const requestAt = performance.now();
  const cancellation = new AbortController();
  let receivedBytes = 0, firstByteMs = null, ended = false;
  let requestTimer, streamCancelled;
  async function transfer() {
    const { readable, writable } = await transport.createBidirectionalStream(
      reuse ? { waitUntilAvailable: true } : undefined);
    const writer = writable.getWriter();
    const reader = readable.getReader();
    const cancel = () => { streamCancelled ??= Promise.allSettled([writer.abort(), reader.cancel()]); };
    cancellation.signal.addEventListener("abort", cancel, { once: true });
    if (cancellation.signal.aborted) cancel();
    try {
      cancellation.signal.throwIfAborted();
      const request = new Uint8Array(4);
      new DataView(request.buffer).setUint32(0, size);
      await writer.write(request);
      await writer.close();

      const body = new Uint8Array(size);
      for (;;) {
        const { done, value } = await reader.read();
        if (cancellation.signal.aborted) return false;
        if (done) break;
        if (firstByteMs === null && value.byteLength > 0) firstByteMs = performance.now() - requestAt;
        if (receivedBytes + value.byteLength > size) throw new Error("WebTransport returned extra object bytes");
        body.set(value, receivedBytes);
        receivedBytes += value.byteLength;
      }
      if (receivedBytes !== size) throw new Error("WebTransport returned an incomplete object before FIN");
      ended = true;
      if (await digestObject(body) !== sha256) throw new Error("WebTransport object does not match the independent SHA-256");
      return true;
    } catch (error) {
      if (!cancellation.signal.aborted) throw error;
      return false;
    } finally {
      cancellation.signal.removeEventListener("abort", cancel);
    }
  }

  try {
    const operation = transfer();
    const expired = new Promise(resolve => {
      requestTimer = setTimeout(() => {
        // Once FIN arrives, finish the integrity check even if it runs late.
        if (ended) return;
        if (reuse) cancellation.abort();
        resolve(false);
      }, Math.max(0, deadlineMs - (performance.now() - requestAt)));
    });
    const verified = await Promise.race([operation, expired]);
    const requestMs = performance.now() - requestAt;
    // Let the aborted request settle before opening a stream on this session.
    // The controller watchdog also bounds a stalled stream-credit wait.
    let drainMs;
    if (reuse && !verified) {
      const drainAt = performance.now();
      await operation;
      await streamCancelled;
      drainMs = performance.now() - drainAt;
    }
    const deadlineMet = verified && requestMs <= deadlineMs;
    return { requestMs, verifiedBytes: deadlineMet ? size : 0, deadlineMet,
      ...(!deadlineMet && { deadlineDiagnostics: { receivedBytes, firstByteMs, drainMs } }) };
  } finally { clearTimeout(requestTimer); }
}

// One dedicated transport per sample or sequence. The Go fixture enforces
// one session per fresh connection and bounds the number of accepted streams.
async function webTransportSample({ url, certSha256, bytesLength, sha256, deadlineMs, readyTimeoutMs, rejectPin, objects }) {
  if (typeof WebTransport !== "function") throw new Error("Chrome did not expose WebTransport in the fixture");
  const certificate = Uint8Array.from(certSha256.match(/../gu), byte => Number.parseInt(byte, 16));
  const readyAt = performance.now();
  const transport = new WebTransport(url, { allowPooling: false,
    serverCertificateHashes: [{ algorithm: "sha-256", value: certificate }] });
  const closed = transport.closed.catch(() => {});
  let readyTimer;
  try {
    const ready = rejectPin ? transport.ready.then(() => true, () => false) : transport.ready;
    const connected = await Promise.race([ready, new Promise((_, reject) => {
      readyTimer = setTimeout(() => reject(new Error("Chrome WebTransport readiness watchdog expired")), readyTimeoutMs);
    })]);
    const readyMs = performance.now() - readyAt;
    clearTimeout(readyTimer);
    if (rejectPin) {
      if (connected) throw new Error("Chrome accepted the wrong WebTransport certificate hash");
      return true;
    }
    if (!objects) {
      return { readyMs, ...await webTransportRequest(transport, { size: bytesLength, sha256, deadlineMs }, false) };
    }
    const requests = [];
    try {
      for (const object of objects) requests.push(await webTransportRequest(transport, { ...object, deadlineMs }, true));
      return { readyMs, requests };
    } catch (error) {
      return { readyMs, requests, failure: error.message };
    }
  } finally {
    clearTimeout(readyTimer);
    transport.close();
    await closed;
  }
}

async function bounded(operation, ms, label) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " exceeded its watchdog")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

const browserRuntime = `
  import { loadCore } from "./src/browser/core-wasm.mjs";
  const digestObject = ${digestObject.toString()};
  const rawDataChannelProfile = ${JSON.stringify(rawDataChannelProfile)};
  const rawChannelEvents = ${rawChannelEvents.toString()};
  const prepareRawDonor = ${prepareRawDonor.toString()};
  const prepareRawRecipient = ${prepareRawRecipient.toString()};
  const webTransportRequest = ${webTransportRequest.toString()};
  window.sampleWebTransportBenchmark = ${webTransportSample.toString()};
`;

async function startObjectFixture(program) {
  const wasm = await readFile(new URL("../src/browser/relayswarm-core.wasm", import.meta.url));
  const bundle = await build({ stdin: { contents: browserRuntime + program, resolveDir: fixtureRoot },
    bundle: true, platform: "browser", format: "esm", write: false });
  const server = createServer((req, res) => {
    if (req.url === "/") res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><script type="module" src="/fixture.mjs"></script>');
    else if (req.url === "/fixture.mjs") res.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0].contents);
    else if (req.url === "/core.wasm") res.writeHead(200, { "content-type": "application/wasm" }).end(wasm);
    else res.writeHead(404).end();
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

async function prepareObjectPage(browser, origin, syntheticMicrophone) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin + "/", { timeout: readyTimeoutMs });
  if (syntheticMicrophone) {
    // A fake microphone grant permits host ICE gathering with no default
    // route. Stop it outside the measured intervals and never send media.
    const microphoneGranted = await bounded(page.evaluate(async () => {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      const granted = media.getAudioTracks().length === 1;
      for (const track of media.getTracks()) track.stop();
      return granted;
    }), readyTimeoutMs, "Synthetic microphone permission");
    assert.equal(microphoneGranted, true, "Chrome did not grant the synthetic microphone");
  }
  await bounded(page.evaluate(() => window.objectBenchmarkReady()), readyTimeoutMs, "Browser WASM initialisation");
  assert.deepEqual(errors, []);
  return { page, errors };
}

function validateObject(bytesLength, sha256, deadlineMs) {
  assert.ok(Number.isSafeInteger(bytesLength) && bytesLength > 0, "Invalid object size");
  assert.match(sha256, /^[a-f0-9]{64}$/u);
  assert.ok(Number.isInteger(deadlineMs) && deadlineMs > 0 && deadlineMs <= 60_000, "Invalid request deadline");
}

function wrongCertificateHash(certSha256) {
  return (certSha256.startsWith("0") ? "1" : "0") + certSha256.slice(1);
}

const rtcBrowserArgs = ["--disable-features=WebRtcHideLocalIpsWithMdns"];
const syntheticMicrophoneArgs = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"];

export async function openBrowserObjectBenchmark({ executablePath, traceDrain = false, loopbackWitness = false }) {
  const fixture = await startObjectFixture(`
    const cores = Promise.all([loadCore("/core.wasm"), loadCore("/core.wasm")]);
    const describeIceFailure = ${describeIceFailure.toString()};
    window.objectBenchmarkReady = async () => { await cores; };
    window.sampleObjectBenchmark = async input => (${browserSample.toString()})(await cores, input);
  `);
  let browser, closing, active = false;
  function close() {
    return closing ??= (async () => {
      try { await browser?.close(); }
      finally { await fixture.close(); }
    })();
  }

  try {
    const args = loopbackWitness ? [...rtcBrowserArgs, ...syntheticMicrophoneArgs] : rtcBrowserArgs;
    browser = await chromium.launch({ executablePath, headless: true, timeout: readyTimeoutMs,
      args });
    const { page, errors } = await prepareObjectPage(browser, fixture.origin, loopbackWitness);
    async function evaluateSample(name, input, deadlineMs) {
      assert.ok(!closing && !active, "Browser samples must run serially in the open fixture");
      active = true;
      try {
        const result = await bounded(page.evaluate(({ name, input }) => window[name](input), { name, input }),
          readyTimeoutMs + deadlineMs + 5_000, "Browser object sample");
        assert.deepEqual(errors, []);
        return result;
      } catch (error) {
        await close().catch(() => {});
        throw error;
      } finally {
        active = false;
      }
    }
    return {
      origin: fixture.origin,
      version: browser.version(),
      async sample(bytesLength, sha256, deadlineMs, { earlierRefill = false, rawDataChannel = false } = {}) {
        validateObject(bytesLength, sha256, deadlineMs);
        assert(!rawDataChannel || !earlierRefill && !traceDrain, "Raw DataChannel requires the stock queue profile without drain tracing");
        return evaluateSample("sampleObjectBenchmark", { bytesLength, sha256, deadlineMs, readyTimeoutMs,
          traceDrain, earlierRefill, loopbackWitness, rawDataChannel }, deadlineMs);
      },
      async sampleWebTransport(endpoint, bytesLength, sha256, deadlineMs) {
        validateObject(bytesLength, sha256, deadlineMs);
        return evaluateSample("sampleWebTransportBenchmark", { ...endpoint, bytesLength, sha256, deadlineMs, readyTimeoutMs }, deadlineMs);
      },
      async verifyWebTransportPin({ url, certSha256 }) {
        return evaluateSample("sampleWebTransportBenchmark", { url, certSha256: wrongCertificateHash(certSha256), readyTimeoutMs, rejectPin: true }, 0);
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

function validateSequence(objects, deadlineMs) {
  assert.equal(objects.length, 6, "A split transport sequence requires six requests");
  for (const { size, sha256 } of objects) validateObject(size, sha256, deadlineMs);
}

export async function openSplitBrowserObjectBenchmark({ executablePath, signal = new AbortController().signal }) {
  assert.equal(process.platform, "linux", "Split browser object benchmark requires Linux network namespaces");
  signal.throwIfAborted();
  const fixture = await startObjectFixture(`
    const core = loadCore("/core.wasm");
    const createSeat = ${createSplitObjectSeat.toString()};
    let seat;
    window.objectBenchmarkReady = async () => { await core; };
    window.splitObjectSeat = async (method, input) => {
      if (method === "start") {
        if (seat) throw new Error("The prior split browser seat was not closed");
        seat = createSeat(await core, input);
        return;
      }
      if (method === "close") {
        try { seat?.close(); } finally { seat = null; }
        return;
      }
      return seat[method](input);
    };
  `);
  let room, closing, active = false, failed = false;
  const close = () => closing ??= (async () => {
    try { return await room?.close(); }
    finally { await fixture.close(); }
  })();

  try {
    room = await launchPeerEgressRoom({ executablePath, signal, loopbackUrls: [fixture.origin],
      browserArgs: [...rtcBrowserArgs, ...syntheticMicrophoneArgs], symmetricDelay: true });
    const seats = await Promise.allSettled(Object.entries(room.browsers).map(async ([role, browser]) =>
      [role, await prepareObjectPage(browser, fixture.origin, true)]));
    const failure = seats.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    const prepared = Object.fromEntries(seats.map(result => result.value));
    const pages = Object.fromEntries(Object.entries(prepared).map(([name, { page }]) => [name, page]));
    async function serial(operation) {
      assert.ok(!closing && !active && !failed, "Split browser samples require an idle fixture without a fatal error");
      signal.throwIfAborted();
      active = true;
      try {
        const result = await operation();
        for (const { errors } of Object.values(prepared)) assert.deepEqual(errors, []);
        return result;
      } catch (error) {
        // The orchestrator closes the optional donor helper before removing
        // the room. Reject further samples if a watchdog left work pending.
        failed = true;
        throw error;
      } finally { active = false; }
    }
    function webTransport(endpoint, input) {
      const url = new URL(endpoint.url);
      assert.ok(url.protocol === "https:" && url.hostname === peerAddresses.donor && Number(url.port) > 1023 &&
        url.pathname === "/object" && !url.username && !url.password && !url.search && !url.hash,
        "Split WebTransport requires the expected private HTTPS donor endpoint");
      assert.match(endpoint.certSha256, /^[a-f0-9]{64}$/u);
      return serial(async () => {
        let partial;
        try {
          const result = await bounded(pages.audience.evaluate(args => window.sampleWebTransportBenchmark(args), {
            ...endpoint, ...input, readyTimeoutMs,
          }), readyTimeoutMs + (input.deadlineMs ?? 0) * (input.objects?.length ?? 1) + 5_000, "Split browser WebTransport sample");
          if (result.failure) {
            partial = { readyMs: result.readyMs, requests: result.requests };
            throw new Error(result.failure);
          }
          return result;
        } catch (cause) {
          const phase = input.rejectPin ? "webtransport-pin" : "webtransport";
          throw Object.assign(new Error("Split browser WebTransport failed", { cause }), { phase, partial });
        }
      });
    }
    return {
      origin: fixture.origin,
      room,
      version: room.browserVersions.audience,
      sample(bytesLength, sha256, deadlineMs, { rawDataChannel = false } = {}) {
        validateObject(bytesLength, sha256, deadlineMs);
        return serial(() => runSplitObjectSample(pages, { bytesLength, sha256, deadlineMs, rawDataChannel },
          { addresses: peerAddresses, bounded, readyTimeoutMs }));
      },
      sampleWebTransport(endpoint, bytesLength, sha256, deadlineMs) {
        validateObject(bytesLength, sha256, deadlineMs);
        return webTransport(endpoint, { bytesLength, sha256, deadlineMs });
      },
      sampleSequence(objects, deadlineMs) {
        validateSequence(objects, deadlineMs);
        return serial(() => runSplitObjectSequence(pages, { objects, deadlineMs },
          { addresses: peerAddresses, bounded, readyTimeoutMs }));
      },
      sampleWebTransportSequence(endpoint, objects, deadlineMs) {
        validateSequence(objects, deadlineMs);
        return webTransport(endpoint, { objects, deadlineMs });
      },
      verifyWebTransportPin(endpoint) {
        return webTransport(endpoint, { certSha256: wrongCertificateHash(endpoint.certSha256), rejectPin: true });
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
