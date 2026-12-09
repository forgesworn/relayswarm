import { matchedMediaCatalogue } from "./playback-qualification-media.mjs";

const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const single = rows => rows.length === 1 ? rows[0] : null;
const byRole = (rows, role) => Array.isArray(rows) ? single(rows.filter(row => row?.role === role)) : null;
const prefix = [0, 1];
const sameRange = (left, right) => Array.isArray(left) && left.length === 2 && left[0] === right[0] && left[1] === right[1];
const clockToleranceMs = 5;

export function inspectAdaptivePeerRepair(row, media, { refuse } = {}) {
  const incomplete = reason => ({ status: "incomplete", ok: false, reason });
  const start = row?.publication?.publicationEpochMs, cutoff = row?.cutoffEpochMs;
  if (typeof refuse !== "boolean" || !Number.isFinite(start) || start <= 0 || !Number.isFinite(cutoff) || cutoff <= start) {
    return incomplete("invalid-window-or-arm");
  }
  const inWindow = at => Number.isFinite(at) && at >= start && at <= cutoff;
  const donor = byRole(row.viewers, "donor"), audience = byRole(row.viewers, "audience");
  const http = byRole(row.roomHttp?.viewers, "audience");
  if (!donor || !audience || !http) return incomplete("missing-or-ambiguous-role");

  const witness = donor.peerRepairWitness;
  if (!witness || !count(witness.id) || !sameRange(witness.range, prefix) || !inWindow(witness.atEpochMs) || witness.refused !== refuse) {
    return incomplete("invalid-donor-want-witness");
  }
  const { id, atEpochMs: donorWantAtEpochMs } = witness;
  const sizes = matchedMediaCatalogue(media);
  if (!sizes || sizes[id] === undefined || media.objects[id][0] !== 1 || !count(media.objects[id][1])) {
    return incomplete("unknown-uhd-object");
  }
  const [, sequence, size] = media.objects[id];
  const accepted = http.matchedMedia?.accepted;
  const acceptedObject = Array.isArray(accepted) ? single(accepted.filter(entry => entry?.[0] === id)) : null;
  if (!sameRange(acceptedObject, [id, size])) return incomplete("object-not-accepted-exactly-once");

  const trace = audience.swarmTrace;
  if (trace?.v !== 1 || !Number.isFinite(trace.epochAtBaseMs) || !positive(trace.capacity) ||
      trace.capacity > 32_768 || trace.dropped !== 0 || !Array.isArray(trace.rows) || trace.rows.length > trace.capacity) {
    return incomplete("missing-or-dropped-transfer-trace");
  }
  const epoch = time => trace.epochAtBaseMs + time;
  const timed = event => count(event?.at) && inWindow(epoch(event.at));
  const load = single(trace.rows.filter(event => event?.k === "load" && event.level === 1 && event.sn === sequence && event.cc === 0));
  if (!timed(load) || !positive(load.load) || !Number.isFinite(load.budgetMs) || load.budgetMs <= 0) {
    return incomplete("missing-or-ambiguous-bounded-load");
  }
  const events = trace.rows.filter(event => event?.load === load.load);
  const transfers = events.filter(event => event.k === "xfer");
  const plan = single(transfers.filter(event => event.op === "start"));
  const { pieceSize, pieces, deadline, qualificationAdaptivePeerWindowMs: windowMs } = plan ?? {};
  const duration = load.budgetGeometry?.durationMs;
  if (!timed(plan) || plan.size !== size || !positive(pieceSize) || pieceSize >= size || pieces !== Math.ceil(size / pieceSize) ||
      !Number.isFinite(duration) || !positive(windowMs) || windowMs > duration / 2 - 99 || !Number.isFinite(load.limitMs) ||
      windowMs >= load.limitMs || !count(deadline) || plan.at < load.at || plan.at >= deadline || deadline - load.at > windowMs + 2 ||
      epoch(plan.at) > donorWantAtEpochMs + clockToleranceMs || plan.out?.finished !== false) return incomplete("invalid-bounded-plan");

  const first = plan.out.c;
  const want = Array.isArray(first) ? single(first.filter(command => command?.t === "request")) : null;
  const initialOrigin = Array.isArray(first) ? single(first.filter(command => command?.t === "origin")) : null;
  const validPieceRange = value => Array.isArray(value) && value.length === 2 && value.every(count) && value[0] < value[1] && value[1] <= pieces;
  const holder = Array.isArray(plan.holders) ? single(plan.holders.filter(entry => entry?.[0] === want?.peer))?.[1] : null;
  if (first?.length !== 2 || !sameRange(want?.p, prefix) || !positive(want.peer) || !positive(holder) ||
      !validPieceRange(initialOrigin?.p) || initialOrigin.p[0] !== 1) return incomplete("invalid-initial-singleton-or-origin-tail");

  const requests = events.filter(event => event.k === "request");
  const request = single(requests.filter(event => sameRange(event.range, prefix)));
  if (!timed(request) || request.at < plan.at || epoch(request.at) + clockToleranceMs < donorWantAtEpochMs ||
      request.holder !== holder || request.level !== 1 || request.cc !== 0 || request.expectedBytes !== pieceSize ||
      request.outcome !== (refuse ? "none" : "payload") || request.receivedBytes !== (refuse ? 0 : pieceSize) ||
      requests.some(other => other !== request && (!["abort", "abandoned"].includes(other.outcome) || other.receivedBytes !== 0))) {
    return incomplete("unexpected-peer-request-result");
  }
  const failed = single(transfers.filter(event => event.op === "failed" && event.source === want.peer));
  if (refuse && (!timed(failed) || failed.at < request.at)) return incomplete("missing-refused-peer-settlement");

  const responseRows = http.httpRanges;
  if (!Array.isArray(responseRows) || responseRows.some(response => !count(response?.id) || sizes[response.id] === undefined)) {
    return incomplete("missing-physical-http-ranges");
  }
  const responses = responseRows.filter(response => response.id === id).sort((left, right) => left.start - right.start);
  let next = refuse ? 0 : pieceSize;
  for (const response of responses) {
    const { status, start: from, end: to, objectBytes, bodyBytes, requestEpochMs, responseEpochMs, complete, failed } = response;
    if (status !== 206 || complete !== true || failed !== false || objectBytes !== size ||
        !count(from) || !count(to) || from !== next || to <= from || to > size || bodyBytes !== to - from ||
        !inWindow(requestEpochMs) || !inWindow(responseEpochMs) || responseEpochMs < requestEpochMs) {
      return incomplete("invalid-or-overlapping-physical-http-ranges");
    }
    next = to;
  }
  if (next !== size) return incomplete("incomplete-physical-http-coverage");
  const originBytes = size - (refuse ? 0 : pieceSize);
  if (http.matchedMedia.http !== undefined) {
    const ledger = http.matchedMedia.http;
    const object = Array.isArray(ledger) ? single(ledger.filter(entry => entry?.[0] === id)) : null;
    if (!Array.isArray(object) || object.length !== 3 || object[1] !== originBytes || object[2] !== responses.length) {
      return incomplete("physical-http-ledger-mismatch");
    }
  }

  const commands = [];
  for (const event of transfers) {
    if (!timed(event) || !Array.isArray(event.out?.c) || event.out.c.some(command => !command || ["ban", "fail"].includes(command.t))) {
      return incomplete("invalid-transfer-command-trace");
    }
    for (const command of event.out.c.filter(command => command.t === "origin")) {
      if (!validPieceRange(command.p)) return incomplete("invalid-origin-command-geometry");
      commands.push({ event, range: command.p, from: command.p[0] * pieceSize, to: Math.min(command.p[1] * pieceSize, size) });
    }
  }
  commands.sort((left, right) => left.from - right.from);
  if (commands.length !== responses.length || commands.some(({ from, to, event }, index) =>
    from !== responses[index].start || to !== responses[index].end || epoch(event.at) > responses[index].requestEpochMs + clockToleranceMs)) {
    return incomplete("origin-command-http-mismatch");
  }
  const initialIndex = refuse ? 1 : 0;
  const initialRequestAtEpochMs = responses[initialIndex]?.requestEpochMs;
  if (commands[initialIndex]?.event !== plan || initialRequestAtEpochMs > donorWantAtEpochMs + clockToleranceMs) {
    return incomplete("initial-origin-not-before-donor-want");
  }
  const repairRequestAtEpochMs = refuse ? responses[0].requestEpochMs : null;
  if (refuse && (!sameRange(commands[0].range, prefix) || commands[0].event.at < failed.at ||
      repairRequestAtEpochMs < donorWantAtEpochMs || repairRequestAtEpochMs + clockToleranceMs < epoch(request.at))) {
    return incomplete("invalid-or-premature-singleton-repair");
  }

  const verified = transfers.filter(event => event.op === "delivered");
  const peers = verified.filter(event => event.source !== "origin");
  const peer = single(peers);
  const verifiedOrigin = verified.filter(event => event.source === "origin");
  if (verifiedOrigin.length !== commands.length || commands.some(({ event, range, from, to }, index) => {
    const delivery = single(verifiedOrigin.filter(item => sameRange(item.p, range)));
    return !delivery || delivery.bytes !== to - from || delivery.at < event.at ||
      epoch(delivery.at) + clockToleranceMs < responses[index].responseEpochMs;
  }) || (refuse ? peers.length !== 0 : !peer || peer.source !== want.peer || !sameRange(peer.p, prefix) || peer.bytes !== pieceSize ||
      peer.at < request.at || peer.at >= deadline)) return incomplete("verified-delivery-does-not-match-lanes");
  const terminal = single(transfers.filter(event => event.out.c.some(command => command.t === "deliver")));
  const finish = single(events.filter(event => event.k === "xferFinish"));
  if (terminal !== verified.at(-1) || terminal?.out.finished !== true || terminal.out.c.filter(command => command.t === "deliver").length !== 1 ||
      !timed(finish) || finish.at < terminal.at || finish.delivered !== true || finish.reason !== "delivered" ||
      finish.verifiedBytes !== size || finish.originBytes !== originBytes) return incomplete("missing-or-inconsistent-terminal-delivery");

  return { status: "pass", ok: true, id, sequence, objectBytes: size, pieceSize, refused: refuse,
    originBytes, verifiedPeerBytes: refuse ? 0 : pieceSize, httpRequests: responses.length, boundedPeerWindowMs: windowMs,
    donorWantAtEpochMs, initialRequestAtEpochMs, repairRequestAtEpochMs, deliveredAtEpochMs: epoch(finish.at) };
}
