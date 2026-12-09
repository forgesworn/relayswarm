import assert from "node:assert/strict";

// Serialized into each independent fixture page. Only SDP crosses the Node
// control bridge. The request, chunks and digest stay inside the browsers.
export function createSplitObjectSeat(core, { role, address, peerAddress, bytesLength, sha256, rawDataChannel, objects }) {
  const donor = role === "donor";
  const pc = new RTCPeerConnection({ iceServers: [] });
  const label = "loopback-object";
  const nativeChannel = donor ? Promise.resolve(pc.createDataChannel(label, { ordered: true })) : new Promise(resolve => {
    pc.addEventListener("datachannel", ({ channel }) => resolve(channel), { once: true });
  });
  let channel, link, raw, failure, sawRequest = false;
  let wakeDrain, witnessedIce, witnessedPair, linkClosure, selectionChanges = 0;
  const donorRequests = [];
  const selectionChanged = () => { selectionChanges++; };
  const recordFailure = error => { failure ??= error; wakeDrain?.(); };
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
    const payload = size => Uint8Array.from({ length: size }, (_, index) => (index * 31 + 7) & 255);
    const source = donor && !objects ? payload(bytesLength) : null;
    if (rawDataChannel) {
      raw = donor ? prepareRawDonor(pc, channel, source, sha256, recordFailure) :
        prepareRawRecipient(pc, channel, bytesLength, sha256, recordFailure);
    } else {
      const sources = new Map();
      if (donor && objects) for (const { size, sha256: key } of objects) {
        if (!sources.has(key)) sources.set(key, payload(size));
      }
      link = core.peerLink({ pubkey: donor ? "audience" : "donor", pc, channel,
        maxSegmentBytes: objects ? Math.max(...objects.map(object => object.size)) : bytesLength,
        onRequest: (_link, key) => {
          sawRequest = true;
          if (!objects) return key === sha256 ? source : null;
          const object = objects[donorRequests.length];
          if (!donor || object?.sha256 !== key) {
            recordFailure(new Error("The donor saw an unexpected or out-of-order sequence request"));
            return null;
          }
          donorRequests.push(object);
          return sources.get(key);
        }, onClose: closed => {
          const error = new Error("WASM PeerLink closed: " + closed.closeReason);
          const currentIce = pc.sctp?.transport?.iceTransport;
          linkClosure ??= { reason: closed.closeReason, error,
            stablePath: Boolean(witnessedIce && selectionChanges === 0 && (!currentIce || currentIce === witnessedIce)) };
          recordFailure(error);
        },
        ...(objects && { onScheduleChange: current => { if (!current.busy) wakeDrain?.(); } }) });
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
        if (objects) {
          const ice = pc.sctp?.transport?.iceTransport;
          if (!ice) throw new Error("Missing native ICE transport for the reused channel");
          if (witnessedIce) {
            if (ice !== witnessedIce || pair.id !== witnessedPair || selectionChanges !== 0) {
              throw new Error("Selected ICE pair changed during the object sequence");
            }
          } else {
            witnessedIce = ice;
            witnessedPair = pair.id;
            ice.addEventListener("selectedcandidatepairchange", selectionChanged);
          }
        }
        return { local, remote };
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (performance.now() < expires);
    throw new Error("Chrome did not report a nominated direct UDP host pair");
  }

  async function request(deadlineMs, object = { size: bytesLength, sha256 }) {
    checkFailure();
    const controller = new AbortController();
    const at = performance.now();
    const timer = setTimeout(() => controller.abort(), Math.max(0, Math.ceil(deadlineMs - (performance.now() - at))));
    let report, bytes;
    try {
      if (raw) {
        report = await raw.request(at, controller.signal);
        bytes = report.body;
      } else {
        bytes = await link.request(object.sha256, deadlineMs, { signal: controller.signal, expectedSize: object.size,
          onResult: result => { report = result; } });
      }
      if (bytes === null) {
        if (report?.outcome !== "timeout" && !(report?.outcome === "abort" && controller.signal.aborted)) {
          throw new Error("Split object transfer failed: " + (report?.outcome ?? "missing outcome"));
        }
      } else if (report?.outcome !== "payload" || bytes.byteLength !== object.size || await digestObject(bytes) !== object.sha256) {
        throw new Error("Split object response failed the exact size or independent SHA-256 check");
      }
      const requestMs = performance.now() - at;
      checkFailure();
      const deadlineMet = bytes !== null && requestMs <= deadlineMs;
      return { requestMs, deadlineMet, verifiedBytes: deadlineMet ? object.size : 0,
        ...(!deadlineMet && { deadlineDiagnostics: { outcome: report.outcome, metadataReceived: report.metadataReceived,
          receivedBytes: report.receivedBytes, firstByteMs: report.firstByteMs } }) };
    } finally { clearTimeout(timer); }
  }

  async function sequence(deadlineMs) {
    const requests = [];
    for (const [index, object] of objects.entries()) {
      let stage = "request";
      try {
        const row = await request(deadlineMs, object);
        requests.push(row);
        // A cancelled receive may leave ordered payload on the channel. Wait
        // for the core's idle notification only after a genuine deadline miss.
        if (!link.busy) continue;
        stage = "drain";
        if (row.deadlineMet) throw new Error("A completed request left the reused receiver busy");
        const drainStarted = performance.now();
        let guard;
        try {
          await new Promise((resolve, reject) => {
            wakeDrain = resolve;
            guard = setTimeout(() => reject(new Error("Reused receiver did not complete its cancellation drain")), link.drainTimeoutMs + 250);
          });
        } finally { clearTimeout(guard); wakeDrain = undefined; }
        const drainMs = performance.now() - drainStarted;
        row.deadlineDiagnostics.drainMs = drainMs;
        const expectedReason = { abort: "request-abort", timeout: "request-timeout" }[row.deadlineDiagnostics.outcome];
        if (linkClosure && failure === linkClosure.error && expectedReason && linkClosure.reason === expectedReason &&
            row.verifiedBytes === 0) {
          return { requests, interruption: { afterPosition: index + 1, reason: expectedReason, drainMs } };
        }
        checkFailure();
        if (link.busy || channel.readyState !== "open") throw new Error("Reused receiver did not become idle on the same channel");
      } catch (error) {
        return { requests, failure: { index: index + 1, stage, message: error.message.slice(0, 200) } };
      }
    }
    return { requests };
  }

  async function sequenceTerminal(reason) {
    // The receiver's expected Core close may already have removed its stats.
    // Its terminal callback must attest the still-witnessed pre-request pair.
    const expected = donor ? ["channel-close", "native-closed"] : [reason];
    if (donor && !failure) {
      try { await path(); } catch (error) {
        if (!linkClosure || failure !== linkClosure.error) throw error;
      }
    }
    if (!donor || failure) {
      if (!linkClosure || failure !== linkClosure.error || !expected.includes(linkClosure.reason)) {
        checkFailure();
        throw new Error("The reused receiver did not witness the expected terminal close");
      }
      if (!linkClosure.stablePath) throw new Error("Selected ICE pair changed before the reused channel closed");
    }
    return { stableThroughClose: true, donorRequests };
  }

  return {
    offer: () => description(() => pc.createOffer()),
    async answer(offer) { await pc.setRemoteDescription(offer); return description(() => pc.createAnswer()); },
    accept: answer => pc.setRemoteDescription(answer),
    ready, prepare, path, request, sequence, sequenceTerminal,
    sawRequest: () => { checkFailure(); return raw?.sawRequest() ?? sawRequest; },
    sequenceRequests: () => { checkFailure(); return donorRequests; },
    close() {
      witnessedIce?.removeEventListener("selectedcandidatepairchange", selectionChanged);
      raw?.close();
      link?.close();
      pc.close();
    },
  };
}

async function runSplitObjectSession(pages, input, { addresses, bounded, readyTimeoutMs }) {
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
    return Object.assign(new Error("Split WebRTC sample failed during " + phase, { cause }), { phase, ...(partial && { partial }) });
  }

  let phase = "setup", sampleFailure, partial;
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
    let result;
    if (input.objects) {
      partial = { readyMs, senderLowThresholdBytes: sender.lowThresholdBytes, path: { before } };
      const { requests, failure, interruption } = await bounded(call("audience", "sequence", input.deadlineMs),
        input.objects.length * (input.deadlineMs + 3_250) + 5_000, "Split WebRTC request sequence");
      partial.requests = requests;
      if (failure) {
        partial.failure = failure;
        throw new Error(`Sequence request ${failure.index} ${failure.stage} failed: ${failure.message}`);
      }
      if (interruption) {
        partial.interruption = interruption;
        phase = "path-after";
        assert.ok(interruption.afterPosition >= 1 && interruption.afterPosition <= input.objects.length);
        assert.equal(requests.length, interruption.afterPosition, "Interrupted sequence did not retain its exact request prefix");
        const [donor, audience] = await bounded(both("sequenceTerminal", () => interruption.reason), readyTimeoutMs,
          "Split WebRTC interrupted path witness");
        partial.donorRequests = donor.donorRequests;
        assert.deepEqual(donor.donorRequests, input.objects.slice(0, interruption.afterPosition),
          "The reused donor did not see the exact interrupted request prefix");
        assert.ok(donor.stableThroughClose && audience.stableThroughClose, "Missing interrupted ICE path witness");
        partial.path.stableThroughClose = { donor: true, audience: true };
        return partial;
      }
      const donorRequests = await bounded(call("donor", "sequenceRequests"), readyTimeoutMs, "Split donor request sequence receipt");
      partial.donorRequests = donorRequests;
      assert.equal(requests.length, input.objects.length, "Missing request result on the reused audience link");
      assert.deepEqual(donorRequests, input.objects, "The reused donor link did not see every exact object request in order");
      result = { requests, donorRequests };
    } else {
      result = await bounded(call("audience", "request", input.deadlineMs), input.deadlineMs + 5_000, "Split WebRTC request");
      const holderSawRequestAfterRequest = await bounded(call("donor", "sawRequest"), readyTimeoutMs, "Split donor request receipt");
      if (result.deadlineDiagnostics) result.deadlineDiagnostics.holderSawRequestAfterRequest = holderSawRequestAfterRequest;
      else assert.equal(holderSawRequestAfterRequest, true, "The donor did not observe the verified request");
    }
    phase = "path-after";
    const after = await findPath();
    if (partial) partial.path.after = after;
    assert.deepEqual(after, before, "Selected UDP endpoints changed during the sample");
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

export function runSplitObjectSample(pages, input, options) {
  return runSplitObjectSession(pages, input, options);
}

export function runSplitObjectSequence(pages, { objects, deadlineMs }, options) {
  assert(Number.isSafeInteger(deadlineMs) && deadlineMs > 0 && deadlineMs <= 60_000, "Invalid sequence request deadline");
  assert(Array.isArray(objects) && objects.length === 6, "Expected six requests on the reused channel");
  const demand = objects.map(({ size, sha256 }) => {
    assert(Number.isSafeInteger(size) && size > 0 && size <= 6 * 1024 * 1024, "Invalid sequence object size");
    assert.match(sha256, /^[a-f0-9]{64}$/u);
    return { size, sha256 };
  });
  const distinct = new Map(demand.map(object => [object.sha256, object.size]));
  assert.equal(distinct.size, 3, "Expected three distinct objects on the reused channel");
  for (const [digest, size] of distinct) {
    const matching = demand.filter(object => object.sha256 === digest);
    assert(matching.length === 2 && matching.every(object => object.size === size), "Expected two requests per exact object");
  }
  return runSplitObjectSession(pages, { objects: demand, deadlineMs }, options);
}
