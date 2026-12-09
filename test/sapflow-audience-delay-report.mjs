import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { compareMatchedMedia } from "./playback-qualification-media.mjs";

const targets = [8, 11, 11, 8];
const roles = ["donor", "receiver"];
const modes = ["peer-first", "off"];
const columns = ["level", "sequence", "bytes", "sha256", "path", "discontinuity"];
const sha256 = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const finite = value => Number.isFinite(value);
const sum = values => values.reduce((total, value) => total + value, 0);
const status = ok => ok ? "pass" : "fail";
const combine = values => values.includes("fail") ? "fail" : values.every(value => value === "pass") ? "pass" : "incomplete";
const delta = (control, candidate) => ({ control, candidate, delta: candidate - control });

function provenance(receipt, target) {
  const { delay, relaySwarm, platform, binaries } = receipt ?? {};
  if (receipt?.version !== 2 || receipt.kind !== "relayswarm-sapflow-playback" || receipt.network !== "loopback" ||
      receipt.scenario !== "steady" || receipt.observationMs !== 30_000 || receipt.restart !== undefined ||
      relaySwarm?.dirty !== false || typeof relaySwarm.gitCommit !== "string" || !/^[0-9a-f]{40}$/u.test(relaySwarm.gitCommit) ||
      ![receipt.fixtureSha256, binaries?.sapflowSha256, binaries?.rtmpPublisherSha256].every(sha256) ||
      ![platform?.os, platform?.arch, platform?.node, receipt.chrome].every(value => typeof value === "string" && value.length > 0) ||
      delay?.receiverTargetSeconds !== target || !finite(delay.startEpochMs) || delay.startEpochMs <= 0 ||
      delay.cutoffEpochMs !== delay.startEpochMs + receipt.observationMs) return null;
  return [relaySwarm.gitCommit, receipt.fixtureSha256, binaries.sapflowSha256, binaries.rtmpPublisherSha256,
    platform.os, platform.arch, platform.node, receipt.chrome];
}

export function catalogue(media, shared) {
  if (!Array.isArray(media?.columns) || media.columns.length !== columns.length ||
      !columns.every((name, index) => media.columns[index] === name) || !Array.isArray(media.objects)) return null;
  const ids = [], coordinates = new Set(), paths = new Set();
  let hasInit = false;
  for (const row of media.objects) {
    if (!Array.isArray(row) || row.length !== columns.length) return null;
    const [level, sequence, bytes, digest, path, discontinuity] = row;
    const isInit = level === null && sequence === null && discontinuity === null;
    if ((!isInit && (level !== 0 || !count(sequence) || discontinuity !== 0)) || !count(bytes) || bytes === 0 ||
        !sha256(digest) || typeof path !== "string" || !/^\/media\/[a-z0-9_]+\.mp4$/u.test(path) || paths.has(path)) return null;
    hasInit ||= isInit;
    const coordinate = isInit ? "init" : `${level}/${sequence}/${discontinuity}`;
    const prior = shared.get(coordinate);
    if (coordinates.has(coordinate) || prior && (prior.bytes !== bytes || prior.digest !== digest)) return null;
    if (!prior) shared.set(coordinate, { id: shared.size, bytes, digest });
    ids.push(shared.get(coordinate).id);
    coordinates.add(coordinate);
    paths.add(path);
  }
  return hasInit && ids.length > 1 ? ids : null;
}

export function castRows(rows, ids, length) {
  if (!Array.isArray(rows) || rows.some(row => !Array.isArray(row) || row.length !== length ||
      !count(row[0]) || ids[row[0]] === undefined)) return null;
  return rows.map(([id, ...values]) => [ids[id], ...values]);
}

function selectRooms(receipt, ids) {
  if (!Array.isArray(receipt?.rooms) || receipt.rooms.length !== modes.length) return null;
  const rooms = new Map(receipt.rooms.map(room => [room?.mode, room]));
  if (!modes.every(mode => {
    const viewers = rooms.get(mode)?.viewers;
    return Array.isArray(viewers) && viewers.length === roles.length &&
      roles.every(role => viewers.some(viewer => viewer?.role === role));
  })) return null;
  return Object.fromEntries(modes.map(mode => {
    const viewers = roles.map(role => rooms.get(mode).viewers.find(viewer => viewer.role === role)).map(viewer => {
      const matchedMedia = viewer.matchedMedia;
      return { ...viewer, matchedMedia: { ...matchedMedia,
        accepted: ids ? castRows(matchedMedia?.accepted, ids, 2) : null,
        http: ids ? castRows(matchedMedia?.http, ids, 3) : null } };
    });
    return [mode, { viewers }];
  }));
}

function scoreQuality(viewer, { startEpochMs, cutoffEpochMs }) {
  const { droppedVideoFrames, stallEvents, stallMs, fatalErrors, firstFrameMs, qualitySampleEpochMs } = viewer;
  const qualitySampleAfterCutoffMs = finite(qualitySampleEpochMs) ? qualitySampleEpochMs - cutoffEpochMs : null;
  if (![droppedVideoFrames, stallEvents, fatalErrors].every(count) || !finite(stallMs) || stallMs < 0 ||
      !finite(viewer.start) || Math.abs(viewer.start - startEpochMs) > 250 || qualitySampleAfterCutoffMs === null ||
      qualitySampleAfterCutoffMs < 0 || qualitySampleAfterCutoffMs > 1000 ||
      ![viewer.firstFrameVisibility, viewer.terminalVisibility].every(sample => finite(sample?.intersection))) {
    return { status: "incomplete", qualitySampleAfterCutoffMs };
  }
  const visible = viewer.visible === true && [viewer.firstFrameVisibility, viewer.terminalVisibility].every(sample =>
    sample.state === "visible" && sample.intersection > 0 && sample.intersection <= 1);
  const passed = finite(firstFrameMs) && firstFrameMs >= 0 && firstFrameMs < 3000 && visible &&
    viewer.resolutions?.length === 1 && viewer.resolutions[0] === "1280x720" && viewer.isLive === true && viewer.paused === false &&
    viewer.nativeError === null && viewer.decodedAudioBytes > 0 && viewer.presented >= 500 &&
    viewer.lastMediaTime - viewer.firstMediaTime >= 26 && finite(viewer.lastFrameAgeMs) && viewer.lastFrameAgeMs < 1000 &&
    [droppedVideoFrames, stallEvents, stallMs, fatalErrors].every(value => value === 0);
  return { status: status(passed), qualitySampleAfterCutoffMs, firstFrameMs, droppedVideoFrames, stallEvents, stallMs, fatalErrors };
}

function scoreLag(rows, clickEpochMs, { startEpochMs, cutoffEpochMs }, target) {
  const firstPossible = clickEpochMs + 5000;
  if (!finite(clickEpochMs) || Math.abs(clickEpochMs - startEpochMs) > 250 ||
      !Array.isArray(rows) || rows.length < 24 || rows[0]?.[0] - firstPossible > 1500 ||
      cutoffEpochMs - rows.at(-1)?.[0] > 1500 || !rows.every((row, index) => {
        if (!Array.isArray(row) || row.length !== 3 || !row.every(finite)) return false;
        const [at, lag, observedTarget] = row;
        const gap = index ? at - rows[index - 1][0] : 1000;
        return at >= firstPossible && at <= cutoffEpochMs && lag > 0 && observedTarget > 0 && gap >= 500 && gap <= 1500;
      })) return { status: "incomplete" };
  const sorted = rows.map(row => row[1]).sort((a, b) => a - b);
  return { status: status(rows.every(row => row[2] === target)), samples: rows.length, expectedTargetSeconds: target,
    p50Seconds: sorted[Math.ceil(sorted.length * 0.5) - 1], p95Seconds: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

function armProof(receipt, rooms) {
  return Object.fromEntries(modes.map(mode => [mode, (rooms?.[mode]?.viewers ?? []).map(viewer => ({ role: viewer.role,
    quality: scoreQuality(viewer, receipt.delay),
    lag: scoreLag(viewer.liveLagSamples, viewer.start, receipt.delay, viewer.role === "donor" ? 8 : receipt.delay.receiverTargetSeconds),
    verifiedPeerBytes: count(viewer.peerBytes) ? viewer.peerBytes : null,
    uploadedReservationBytes: count(viewer.uploadedBytes) ? viewer.uploadedBytes : null,
  }))]));
}

function compareLag(control, candidate) {
  if (control.length !== roles.length || candidate.length !== roles.length) return { status: "incomplete" };
  const [controlDonor, controlReceiver] = control.map(viewer => viewer.lag);
  const [candidateDonor, candidateReceiver] = candidate.map(viewer => viewer.lag);
  const sampled = [controlDonor, controlReceiver, candidateDonor, candidateReceiver];
  if (sampled.some(row => row.status === "incomplete")) return { status: "incomplete" };
  const receiverP50 = delta(controlReceiver.p50Seconds, candidateReceiver.p50Seconds);
  const receiverP95 = delta(controlReceiver.p95Seconds, candidateReceiver.p95Seconds);
  const donorP50 = delta(controlDonor.p50Seconds, candidateDonor.p50Seconds);
  const adjustedReceiverP50Seconds = receiverP50.delta - donorP50.delta;
  const contrasts = [receiverP50.delta, adjustedReceiverP50Seconds];
  return { status: combine([...sampled.map(row => row.status), status(contrasts.every(seconds => seconds >= 2 && seconds <= 4))]),
    receiverP50, receiverP95, donorP50, adjustedReceiverP50Seconds };
}

function wholeHttp(control, candidate) {
  const [first, second] = [control, candidate].map(room => room?.viewers);
  if (!first || !second || [...first, ...second].some(viewer => !count(viewer.originBodyBytes) ||
      !count(viewer.originIncompleteBytes) || viewer.originIncompleteBytes > viewer.originBodyBytes)) return null;
  const viewers = roles.map((role, index) => ({ role,
    bodyBytes: delta(first[index].originBodyBytes, second[index].originBodyBytes),
    incompleteBodyBytes: delta(first[index].originIncompleteBytes, second[index].originIncompleteBytes) }));
  const total = key => delta(sum(viewers.map(viewer => viewer[key].control)), sum(viewers.map(viewer => viewer[key].candidate)));
  const bodyBytes = total("bodyBytes"), incompleteBodyBytes = total("incompleteBodyBytes");
  return count(bodyBytes.control) && count(bodyBytes.candidate) ? { viewers, bodyBytes, incompleteBodyBytes } : null;
}

function comparedWork(control, candidate, sizes, referenceOriginOnly) {
  const result = compareMatchedMedia(control, candidate, roles, sizes, { referenceOriginOnly });
  if (result.status !== "complete") return result;
  const totals = row => ({ commonObjects: row.commonObjects, commonAcceptedBytes: row.commonAcceptedBytes,
    commonBodyBytes: delta(row.originOnlyMatchedBytes, row.candidateMatchedBytes),
    residualBodyBytes: delta(row.originOnlyResidualBytes, row.candidateResidualBytes) });
  return { status: result.status, ...totals(result), viewers: result.viewers.map(row => ({ role: row.role, ...totals(row) })) };
}

export function summarizeSapflowAudienceDelay(receipts) {
  const plan = { order: targets, roles, observationMs: 30_000, receiverP50ContrastSeconds: [2, 4] };
  const proofs = { provenance: "incomplete", exposure: "incomplete", strictPlayback: "incomplete", quality: "incomplete", attribution: "incomplete",
    observedDelay: "incomplete", originHttp: "incomplete" };
  const report = { version: 1, kind: "relayswarm-sapflow-audience-delay", status: "incomplete", plan, proofs, pairs: [], issues: [],
    scope: "Loopback Chrome media and init response-body payloads observed through each arm's cutoff. Common work is the exact same accepted object in the same role. Residual includes init, non-common accepted and other media bodies. This measures browser origin bodies and upload reservations, independent of wire traffic or provider cost." };
  if (!Array.isArray(receipts) || receipts.length !== targets.length) {
    report.issues.push("Expected four receipts in order 8, 11, 11, 8.");
    return report;
  }
  const identity = receipts.map((receipt, index) => provenance(receipt, targets[index]));
  if (!identity.every((value, index) => value && JSON.stringify(value) === JSON.stringify(identity[0]) &&
      (index === 0 || receipts[index - 1].delay.cutoffEpochMs <= receipts[index].delay.startEpochMs))) {
    report.issues.push("Receipts lack the same clean source, binaries, fixture, Chrome and ordered non-overlapping windows.");
    return report;
  }
  proofs.provenance = "pass";
  report.identity = { commit: identity[0][0], fixtureSha256: identity[0][1], sapflowSha256: identity[0][2],
    rtmpPublisherSha256: identity[0][3], chrome: identity[0][7] };
  report.publication = receipts.map(({ liveSequenceStart, liveSequenceEnd }) => ({ liveSequenceStart, liveSequenceEnd }));
  if (report.publication.every(({ liveSequenceStart, liveSequenceEnd }) => count(liveSequenceStart) && count(liveSequenceEnd))) {
    const ends = report.publication.map(row => row.liveSequenceEnd);
    proofs.exposure = status(report.publication.every(({ liveSequenceStart, liveSequenceEnd }) =>
      liveSequenceStart === receipts[0].liveSequenceStart && liveSequenceEnd - liveSequenceStart >= 28) &&
      Math.max(...ends) - Math.min(...ends) <= 1);
  }

  const shared = new Map();
  const catalogues = receipts.map(receipt => catalogue(receipt.media, shared));
  const sizes = catalogues.every(Boolean) ? [...shared.values()].map(item => item.bytes) : null;
  if (!sizes) report.issues.push("The published object catalogue is missing, invalid or differs at a common coordinate.");
  const rooms = receipts.map((receipt, index) => selectRooms(receipt, catalogues[index]));
  const arms = receipts.map((receipt, index) => armProof(receipt, rooms[index]));
  const localAttribution = rooms.map(room => compareMatchedMedia(room?.off, room?.["peer-first"], roles, sizes).status);
  const quality = arms.flatMap(arm => modes.map(mode => arm[mode].length === roles.length
    ? combine(arm[mode].map(viewer => viewer.quality.status)) : "incomplete"));
  proofs.quality = combine(quality);
  proofs.strictPlayback = combine(receipts.map(receipt => typeof receipt.ok === "boolean" ? status(receipt.ok) : "incomplete"));
  report.pairs = [[0, 1], [3, 2]].map(([first, second], index) => ({ pair: index + 1,
    receiptPositions: { control: first + 1, candidate: second + 1 },
    modes: Object.fromEntries(modes.map(mode => [mode, {
      control: arms[first][mode], candidate: arms[second][mode],
      lag: compareLag(arms[first][mode], arms[second][mode]),
      wholeHttp: wholeHttp(rooms[first]?.[mode], rooms[second]?.[mode]),
      matchedMedia: comparedWork(rooms[first]?.[mode], rooms[second]?.[mode], sizes, mode === "off"),
    }])) }));
  const modePairs = report.pairs.flatMap(pair => modes.map(mode => pair.modes[mode]));
  if (localAttribution.every(value => value === "complete") && modePairs.every(pair => pair.wholeHttp && pair.matchedMedia.status === "complete")) {
    proofs.attribution = "pass";
  }
  const peerPairs = report.pairs.map(pair => pair.modes["peer-first"]);
  proofs.observedDelay = combine(modePairs.map(pair => pair.lag.status));
  if (proofs.attribution === "pass") proofs.originHttp = combine(peerPairs.map(pair =>
    status(pair.wholeHttp.bodyBytes.delta < 0 && pair.matchedMedia.commonBodyBytes.delta < 0)));
  report.status = combine(Object.values(proofs));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  const loaded = files.length === targets.length ? await Promise.allSettled(files.map(async path => JSON.parse(await readFile(path, "utf8")))) : [];
  const report = summarizeSapflowAudienceDelay(loaded.every(result => result.status === "fulfilled") ? loaded.map(result => result.value) : []);
  const unreadable = loaded.flatMap((result, index) => result.status === "rejected" ? [index + 1] : []);
  if (unreadable.length) report.issues.push(`Unreadable or malformed receipt positions: ${unreadable.join(", ")}.`);
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== "pass") process.exitCode = 1;
}
