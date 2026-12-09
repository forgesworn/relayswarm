import assert from "node:assert/strict";

// Serialized into each independent fixture page. Only SDP crosses the Node
// control bridge. The request, chunks and digest stay inside the browsers.
export function createSplitObjectSeat(core, { role, address, peerAddress, bytesLength, sha256, rawDataChannel }) {
  const donor = role === "donor";
  const pc = new RTCPeerConnection({ iceServers: [] });
  const label = "loopback-object";
  const nativeChannel = donor ? Promise.resolve(pc.createDataChannel(label, { ordered: true })) : new Promise(resolve => {
    pc.addEventListener("datachannel", ({ channel }) => resolve(channel), { once: true });
  });
  let channel, link, raw, failure, sawRequest = false;
  const recordFailure = error => { failure ??= error; };
  const checkFailure = () => { if (failure) throw failure; };

  async function description(makeDescription) {
    await pc.setLocalDescription(await makeDescription());
    // All candidates are exchanged with the SDP. There is no ICE server or
    // dependency on another origin for trickle signalling.
    if (pc.iceGatheringState !== "complete") await new Promise(resolve => {
      const changed = () => {
        if (pc.iceGatheringState !== "complete") return;
        pc.removeEventListener("icegatheringstatechange", changed);
        resolve();
      };
      pc.addEventListener("icegatheringstatechange", changed);
    });
    return pc.localDescription.toJSON();
  }

  async function ready() {
    channel = await nativeChannel;
    if (channel.readyState !== "open") await new Promise(resolve => channel.addEventListener("open", resolve, { once: true }));
    if (channel.label !== label || !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      throw new Error("The split fixture channels were not ordered and reliable");
    }
  }

  function prepare() {
    const source = donor ? Uint8Array.from({ length: bytesLength }, (_, index) => (index * 31 + 7) & 255) : null;
    if (rawDataChannel) {
      raw = donor ? prepareRawDonor(pc, channel, source, sha256, recordFailure) :
        prepareRawRecipient(pc, channel, bytesLength, sha256, recordFailure);
    } else {
      link = core.peerLink({ pubkey: donor ? "audience" : "donor", pc, channel, maxSegmentBytes: bytesLength,
        onRequest: (_link, key) => {
          sawRequest = true;
          return key === sha256 ? source : null;
        }, onClose: closed => recordFailure(new Error("WASM PeerLink closed: " + closed.closeReason)) });
      if (link.kind !== "wasm" || link.closed) throw new Error("WASM PeerLink failed to initialise");
    }
    const lowThresholdBytes = channel.bufferedAmountLowThreshold;
    if (donor && lowThresholdBytes !== rawDataChannelProfile.lowThresholdBytes) throw new Error("Unexpected native low threshold");
    return { lowThresholdBytes };
  }

  async function path() {
    const expires = performance.now() + 3_000;
    do {
      checkFailure();
      const stats = await pc.getStats();
      const transports = [...stats.values()].filter(row => row.type === "transport" && row.selectedCandidatePairId);
      const pair = transports.length === 1 ? stats.get(transports[0].selectedCandidatePairId) : null;
      if (pair?.type === "candidate-pair" && pair.state === "succeeded" && pair.nominated === true) {
        const endpoints = [[pair.localCandidateId, "local-candidate", address], [pair.remoteCandidateId, "remote-candidate", peerAddress]];
        const [local, remote] = endpoints.map(([id, type, fixtureAddress]) => {
          const row = stats.get(id);
          if (row?.type !== type || row.protocol !== "udp" || row.candidateType !== "host" || row.address !== fixtureAddress ||
              !Number.isSafeInteger(row.port) || row.port < 1 || row.port > 65_535) {
            throw new Error("Selected ICE candidate differs from the expected direct UDP fixture endpoint");
          }
          return { address: row.address, port: row.port };
        });
        if (channel.readyState !== "open") throw new Error("DataChannel did not stay open through route observation");
        return { local, remote };
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (performance.now() < expires);
    throw new Error("Chrome did not report a nominated direct UDP host pair");
  }

  async function request(deadlineMs) {
    checkFailure();
    const controller = new AbortController();
    const at = performance.now();
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadlineMs - (performance.now() - at)));
    let report, bytes;
    try {
      if (raw) {
        report = await raw.request(at, controller.signal);
        bytes = report.body;
      } else {
        bytes = await link.request(sha256, deadlineMs, { signal: controller.signal, expectedSize: bytesLength,
          onResult: result => { report = result; } });
      }
      if (bytes === null) {
        if (report?.outcome !== "timeout" && !(report?.outcome === "abort" && controller.signal.aborted)) {
          throw new Error("Split object transfer failed: " + (report?.outcome ?? "missing outcome"));
        }
      } else if (report?.outcome !== "payload" || bytes.byteLength !== bytesLength || await digestObject(bytes) !== sha256) {
        throw new Error("Split object response failed the exact size or independent SHA-256 check");
      }
      const requestMs = performance.now() - at;
      checkFailure();
      const deadlineMet = bytes !== null && requestMs <= deadlineMs;
      return { requestMs, deadlineMet, verifiedBytes: deadlineMet ? bytesLength : 0,
        ...(!deadlineMet && { deadlineDiagnostics: { outcome: report.outcome, metadataReceived: report.metadataReceived,
          receivedBytes: report.receivedBytes, firstByteMs: report.firstByteMs } }) };
    } finally { clearTimeout(timer); }
  }

  return {
    offer: () => description(() => pc.createOffer()),
    async answer(offer) { await pc.setRemoteDescription(offer); return description(() => pc.createAnswer()); },
    accept: answer => pc.setRemoteDescription(answer),
    ready, prepare, path, request,
    sawRequest: () => { checkFailure(); return raw?.sawRequest() ?? sawRequest; },
    close() { raw?.close(); link?.close(); pc.close(); },
  };
}

export async function runSplitObjectSample(pages, input, { addresses, bounded, readyTimeoutMs }) {
  const roles = ["donor", "audience"];
  const call = (role, method, argument) => pages[role].evaluate(({ method, argument }) =>
    window.splitObjectSeat(method, argument), { method, argument });
  const both = (method, argument = () => undefined) => Promise.all(roles.map(role => call(role, method, argument(role))));
  async function findPath() {
    const [donor, audience] = await bounded(both("path"), 3_500, "Split WebRTC path witness");
    assert.deepEqual(donor.local, audience.remote, "Selected donor endpoint is not reciprocal");
    assert.deepEqual(donor.remote, audience.local, "Selected audience endpoint is not reciprocal");
    return { donor, audience };
  }
  function sampleError(phase, cause) {
    return Object.assign(new Error("Split WebRTC sample failed during " + phase, { cause }), { phase });
  }

  let phase = "setup", sampleFailure;
  try {
    await bounded(both("start", role => ({ role, address: addresses[role],
      peerAddress: addresses[role === "donor" ? "audience" : "donor"], ...input })), readyTimeoutMs, "Split WebRTC setup");
    const readyAt = performance.now();
    await bounded((async () => {
      phase = "signalling";
      const offer = await call("donor", "offer");
      const answer = await call("audience", "answer", offer);
      await call("donor", "accept", answer);
      phase = "ready";
      await both("ready");
    })(), readyTimeoutMs, "Split WebRTC signalling and native opens");
    const readyMs = performance.now() - readyAt;
    phase = "setup";
    const [sender] = await bounded(both("prepare"), readyTimeoutMs, "Split WebRTC transfer setup");
    phase = "path-before";
    const before = await findPath();
    phase = "request";
    const result = await bounded(call("audience", "request", input.deadlineMs), input.deadlineMs + 5_000, "Split WebRTC request");
    const holderSawRequestAfterRequest = await bounded(call("donor", "sawRequest"), readyTimeoutMs, "Split donor request receipt");
    phase = "path-after";
    const after = await findPath();
    assert.deepEqual(after, before, "Selected UDP endpoints changed during the sample");
    if (result.deadlineDiagnostics) result.deadlineDiagnostics.holderSawRequestAfterRequest = holderSawRequestAfterRequest;
    else assert.equal(holderSawRequestAfterRequest, true, "The donor did not observe the verified request");
    return { ...result, readyMs, senderLowThresholdBytes: sender.lowThresholdBytes, path: { before, after } };
  } catch (error) {
    sampleFailure = sampleError(phase, error);
    throw sampleFailure;
  } finally {
    const settled = await Promise.allSettled(roles.map(role => bounded(call(role, "close"), 2_000, "Split WebRTC sample cleanup")));
    const failure = settled.find(result => result.status === "rejected");
    if (failure) {
      if (!sampleFailure) throw sampleError("cleanup", failure.reason);
      sampleFailure.cleanupFailed = true;
    }
  }
}
