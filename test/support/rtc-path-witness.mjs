// Self-contained for Playwright's addInitScript. The witness never consumes
// channel payload, and raw stats identifiers and addresses stay in the page.
export function installRtcPathWitness({ localAddress, remoteAddress, sustained = false }) {
  const name = "__relaySwarmRtcPathWitness";
  if (globalThis[name]) return;
  const Native = globalThis.RTCPeerConnection;
  const mirroredAddress = address => address === "192.0.2.1" || address === "192.0.2.2";
  const supported = typeof Native === "function" && mirroredAddress(localAddress) &&
    mirroredAddress(remoteAddress) && localAddress !== remoteAddress;
  const now = () => performance.timeOrigin + performance.now();
  const limit = { connections: 64, channels: 16, observations: sustained ? 1024 : 384 };
  const records = [], observations = [];
  let constructed = 0, dropped = 0, gaps = 0, stopped = false, sealed = false, timer, terminal;
  const validCount = value => Number.isSafeInteger(value) && value >= 0;
  const counts = () => ({ sent: 0, received: 0 });
  const totals = () => ({ expected: counts(), alternate: counts(), unknown: counts() });
  const add = (target, sent, received) => { target.sent += sent; target.received += received; };
  const allBytes = totals();

  function endpoint(row, type, address) {
    if (row?.type !== type) return { matches: null, host: null, udp: null };
    return {
      matches: typeof row.address === "string" && row.address.length && !row.address.toLowerCase().endsWith(".local") ? row.address === address : null,
      host: typeof row.candidateType === "string" && row.candidateType.length ? row.candidateType === "host" : null,
      udp: typeof row.protocol === "string" && row.protocol.length ? row.protocol === "udp" : null,
    };
  }

  function selected(stats) {
    const transports = [...stats.values()].filter(row => row.type === "transport");
    const transport = transports.length === 1 ? transports[0] : null;
    const id = transport?.selectedCandidatePairId;
    const pair = typeof id === "string" && id.length ? stats.get(id) : null;
    if (pair?.type !== "candidate-pair" || pair.state !== "succeeded" || pair.nominated !== true ||
        (pair.transportId !== undefined && pair.transportId !== transport.id)) return { path: "unknown" };
    const local = endpoint(stats.get(pair.localCandidateId), "local-candidate", localAddress);
    const remote = endpoint(stats.get(pair.remoteCandidateId), "remote-candidate", remoteAddress);
    const values = [...Object.values(local), ...Object.values(remote)];
    const path = values.includes(false) ? "alternate" : values.includes(null) ? "unknown" : "expected";
    return { id, path, local, remote };
  }

  function channelDelta(record, stats) {
    const seen = new Set(), delta = counts();
    for (const [id, row] of stats) {
      if (row.type !== "data-channel") continue;
      if (!validCount(row.bytesSent) || !validCount(row.bytesReceived)) { gaps++; continue; }
      const previous = record.channels.get(id) ?? counts();
      if (!record.channels.has(id) && record.channels.size >= limit.channels) { dropped++; continue; }
      seen.add(id);
      if (row.bytesSent < previous.sent || row.bytesReceived < previous.received) gaps++;
      const sent = Math.max(row.bytesSent, previous.sent), received = Math.max(row.bytesReceived, previous.received);
      add(delta, sent - previous.sent, received - previous.received);
      record.channels.set(id, { sent, received });
    }
    if ([...record.channels.keys()].some(id => !seen.has(id))) gaps++;
    return delta;
  }

  function inspect(record, reason) {
    if (record.inFlight) return record.inFlight;
    const startedAtEpochMs = now(), generation = record.generation;
    record.inFlight = Promise.resolve().then(() => record.pc.getStats()).then(stats => {
      if (sealed) return;
      const selectedNow = selected(stats), previous = record.previous;
      const { sent, received } = channelDelta(record, stats);
      const stableRead = generation === record.generation && record.ice === record.pc.sctp?.transport?.iceTransport;
      const stablePath = stableRead && Boolean(record.ice) && previous?.id === selectedNow.id && previous?.generation === generation &&
        previous?.path === selectedNow.path;
      const path = stablePath ? selectedNow.path : "unknown";
      add(allBytes[path], sent, received);
      const alternateWithData = Boolean((sent || received) && (previous?.path === "alternate" || selectedNow.path === "alternate"));
      record.alternateWithData ||= alternateWithData;
      if (sent || received || !stablePath || reason === "cutoff") {
        const { local, remote } = selectedNow;
        if (observations.length < limit.observations) observations.push({ connection: record.number, reason, startedAtEpochMs,
          endedAtEpochMs: now(), selection: selectedNow.path, ...(local && { local, remote }), path, sent, received, alternateWithData });
        else dropped++;
      }
      record.previous = stableRead ? { ...selectedNow, generation } : null;
    }).catch(() => { if (!sealed) { gaps++; record.previous = null; } }).finally(() => { record.inFlight = null; });
    return record.inFlight;
  }

  function monitor(record, reason) {
    if (stopped) return;
    const { pc } = record;
    const ice = pc.sctp?.transport?.iceTransport;
    if (ice !== record.ice) {
      record.ice?.removeEventListener("selectedcandidatepairchange", record.changed);
      if (record.previous || record.ice) record.generation++;
      ice?.addEventListener("selectedcandidatepairchange", record.changed);
      record.ice = ice;
    }
    record.active ||= reason === "selection" || pc.connectionState === "connected" ||
      ["connected", "completed"].includes(pc.iceConnectionState);
    if (record.active && pc.connectionState !== "closed") inspect(record, reason);
  }

  if (supported) globalThis.RTCPeerConnection = new Proxy(Native, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget);
      if (stopped) return pc;
      constructed++;
      if (records.length >= limit.connections) { dropped++; return pc; }
      const record = { pc, number: constructed, active: false, generation: 0, channels: new Map() };
      records.push(record);
      record.changed = () => { record.generation++; monitor(record, "selection"); };
      record.stateChanged = () => monitor(record, "state");
      for (const event of ["connectionstatechange", "iceconnectionstatechange", "signalingstatechange"]) {
        pc.addEventListener(event, record.stateChanged);
      }
      timer ??= setInterval(() => { for (const entry of records) monitor(entry, "sample"); }, 500);
      return pc;
    },
  });

  globalThis[name] = {
    snapshot(cutoffEpochMs) {
      terminal ??= (async () => {
        const startedAtEpochMs = now();
        stopped = true;
        clearInterval(timer);
        const active = records.filter(record => record.active || record.pc.connectionState === "connected");
        let guard;
        const sampled = await Promise.race([
          Promise.all(records.map(async record => { await record.inFlight; if (!sealed) await inspect(record, "cutoff"); })).then(() => true),
          new Promise(resolve => { guard = setTimeout(resolve, 1000, false); }),
        ]);
        sealed = true;
        clearTimeout(guard);
        for (const record of records) {
          record.ice?.removeEventListener("selectedcandidatepairchange", record.changed);
          for (const event of ["connectionstatechange", "iceconnectionstatechange", "signalingstatechange"]) {
            record.pc.removeEventListener(event, record.stateChanged);
          }
        }
        const beforeCutoff = totals(), rows = observations.slice();
        const validCutoff = Number.isFinite(cutoffEpochMs) && cutoffEpochMs <= startedAtEpochMs;
        if (validCutoff) for (const row of rows) {
          if (row.endedAtEpochMs <= cutoffEpochMs) add(beforeCutoff[row.path], row.sent, row.received);
        }
        const alternateWithData = records.some(record => record.alternateWithData);
        const unknownWithData = allBytes.unknown.sent > 0 || allBytes.unknown.received > 0;
        const expectedByCutoff = beforeCutoff.expected.sent > 0 || beforeCutoff.expected.received > 0;
        const sawBytes = Object.values(allBytes).some(({ sent, received }) => sent > 0 || received > 0);
        const complete = supported && validCutoff && sampled && !dropped && !gaps;
        const status = !complete ? "unassessed" : !constructed ? "no-connection" : !sawBytes ? "no-data" :
          expectedByCutoff && !alternateWithData && !unknownWithData ? "expected" : "unassessed";
        return { v: 1, status, supported, constructed, active: active.length, limit, dropped, gaps, alternateWithData,
          unknownWithData, beforeCutoff, throughTerminalRead: structuredClone(allBytes), observations: rows,
          terminalRead: { cutoffEpochMs: Number.isFinite(cutoffEpochMs) ? cutoffEpochMs : null,
            startedAtEpochMs, endedAtEpochMs: now(), sampled } };
      })();
      return terminal;
    },
  };
}

export function readRtcPathWitness(page, cutoffEpochMs) {
  return page.evaluate(cutoff => globalThis.__relaySwarmRtcPathWitness?.snapshot(cutoff) ?? null, cutoffEpochMs);
}
