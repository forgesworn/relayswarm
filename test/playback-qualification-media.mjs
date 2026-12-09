const count = value => Number.isSafeInteger(value) && value >= 0;
const bytes = value => count(value) && value > 0;
const sum = values => values.reduce((total, value) => total + value, 0);

export function projectAcceptedMedia(before, after, { media, objectIdsByFragment }, { cutoffEpochMs } = {}) {
  if (!count(before?.count) || !Array.isArray(before.fragments) || before.count !== before.fragments.length ||
      !count(after?.count) || !Number.isFinite(before.timeOrigin) || before.timeOrigin !== after.timeOrigin) return null;
  let fragments = before.fragments;
  if (cutoffEpochMs === undefined) {
    if (before.count !== after.count) return null;
  } else {
    // A complete post-cutoff snapshot from the same document can contain new
    // callbacks. They must not expand the accepted work in the HTTP window.
    if (!Number.isFinite(cutoffEpochMs) || !Number.isFinite(before.capturedEpochMs) ||
        !Number.isFinite(after.capturedEpochMs) || before.timeOrigin > cutoffEpochMs ||
        before.capturedEpochMs < cutoffEpochMs || before.capturedEpochMs > after.capturedEpochMs ||
        before.count > after.count || fragments.some((fragment, index) => {
          const time = fragment?.acceptedEpochMs;
          return !Number.isFinite(time) || time < (index ? fragments[index - 1].acceptedEpochMs : before.timeOrigin) ||
            time > before.capturedEpochMs;
        })) return null;
    fragments = fragments.filter(fragment => fragment.acceptedEpochMs <= cutoffEpochMs);
  }
  const accepted = new Map();
  for (const fragment of fragments) {
    if (fragment?.mediaType !== "main" || fragment.discontinuity !== 0 || fragment.part !== null ||
        fragment.rangeStart !== null || fragment.rangeEnd !== null) return null;
    const id = objectIdsByFragment.get(JSON.stringify([fragment.playlist, fragment.level, fragment.sequence]));
    if (id === undefined || accepted.has(id) || media.objects[id][2] !== fragment.size) return null;
    accepted.set(id, fragment.size);
  }
  return [...accepted];
}

export function matchedMediaCatalogue(media) {
  if (!/^[0-9a-f]{64}$/u.test(media?.sha256) || !Array.isArray(media.objects) || !media.objects.length) return null;
  const members = new Set(), sizes = [];
  for (const entry of media.objects) {
    if (!Array.isArray(entry) || entry.length !== 3) return null;
    const [level, sequence, size] = entry;
    const identity = JSON.stringify([level, sequence]);
    if (!count(level) || !count(sequence) || !bytes(size) || members.has(identity)) return null;
    members.add(identity);
    sizes.push(size);
  }
  return sizes;
}

function viewerMedia(viewer, sizes, originOnly) {
  const { accepted, acceptedBefore, acceptedAfter, http } = viewer?.matchedMedia ?? {};
  if (!Array.isArray(accepted) || !count(acceptedBefore) || accepted.length !== acceptedBefore ||
      acceptedBefore !== acceptedAfter) return { reason: "invalid-acceptance" };
  const acceptedIds = new Map();
  for (const entry of accepted) {
    if (!Array.isArray(entry) || entry.length !== 2) return { reason: "invalid-acceptance" };
    const [id, size] = entry;
    if (!count(id) || !bytes(size) || sizes[id] !== size || acceptedIds.has(id)) return { reason: "invalid-acceptance" };
    acceptedIds.set(id, size);
  }

  if (!Array.isArray(http)) return { reason: "invalid-attribution" };
  const httpBytes = new Map();
  let requestCount = 0;
  for (const entry of http) {
    if (!Array.isArray(entry) || entry.length !== 3) return { reason: "invalid-attribution" };
    const [id, bodyBytes, requests] = entry;
    if (!count(id) || sizes[id] === undefined || !count(bodyBytes) || !bytes(requests) || httpBytes.has(id)) {
      return { reason: "invalid-attribution" };
    }
    httpBytes.set(id, bodyBytes);
    requestCount += requests;
  }
  if (sum([...httpBytes.values()]) !== viewer.originBodyBytes || requestCount !== viewer.originRequests ||
      originOnly && [...acceptedIds].some(([id, size]) => (httpBytes.get(id) ?? 0) < size)) {
    return { reason: "invalid-attribution" };
  }
  return { accepted: acceptedIds, http: httpBytes, total: viewer.originBodyBytes };
}

function publicationCohorts(common, control, candidate, sizes, { media, phase, observationMs }) {
  const intervalMs = 60_000;
  const [firstSequence, lastPrimedSequence] = phase.sequenceWindows[0];
  const [, lastPublishedSequence] = phase.sequenceWindows.at(-1);
  const cohorts = Array.from({ length: Math.ceil(observationMs / intervalMs) }, (_, index) => ({
    startMs: index * intervalMs, endMs: Math.min(observationMs, (index + 1) * intervalMs),
    commonObjects: 0, commonAcceptedBytes: 0, controlBodyBytes: 0, candidateBodyBytes: 0,
  }));
  for (const id of common) {
    const [, sequence] = media.objects[id];
    const availableMs = Math.max(0, (sequence - lastPrimedSequence) * phase.segmentMs);
    if (sequence < firstSequence || sequence > lastPublishedSequence || availableMs > observationMs) return null;
    const cohort = cohorts[Math.min(cohorts.length - 1, Math.floor(availableMs / intervalMs))];
    cohort.commonObjects++;
    cohort.commonAcceptedBytes += sizes[id];
    cohort.controlBodyBytes += control.http.get(id) ?? 0;
    cohort.candidateBodyBytes += candidate.http.get(id) ?? 0;
  }
  return cohorts.map(cohort => ({ ...cohort, deltaBytes: cohort.candidateBodyBytes - cohort.controlBodyBytes }));
}

export function compareMatchedMedia(reference, candidate, roles, sizes, { referenceOriginOnly = true, nominalPublication } = {}) {
  if (!sizes) return { status: "incomplete", reason: "invalid-fixture" };
  if (!reference || !candidate) return { status: "incomplete", reason: "missing-room" };
  const referenceByRole = new Map(reference.viewers.map(viewer => [viewer.role, viewer]));
  const candidateByRole = new Map(candidate.viewers.map(viewer => [viewer.role, viewer]));
  const cohortsByRole = [];
  const viewers = roles.map(role => {
    const origin = viewerMedia(referenceByRole.get(role), sizes, referenceOriginOnly);
    const peer = viewerMedia(candidateByRole.get(role), sizes, false);
    if (origin.reason || peer.reason) return { role, status: "incomplete",
      ...(origin.reason && { originReason: origin.reason }), ...(peer.reason && { candidateReason: peer.reason }) };
    const common = [...origin.accepted.keys()].filter(id => peer.accepted.has(id));
    if (!common.length) return { role, status: "incomplete", reason: "no-common-accepted-objects" };
    if (nominalPublication?.phase) {
      const cohorts = publicationCohorts(common, origin, peer, sizes, nominalPublication);
      if (!cohorts) return { role, status: "incomplete", reason: "outside-publication-window" };
      cohortsByRole.push({ role, cohorts });
    }
    const originOnlyMatchedBytes = sum(common.map(id => origin.http.get(id) ?? 0));
    const candidateMatchedBytes = sum(common.map(id => peer.http.get(id) ?? 0));
    const originOnlyResidualBytes = origin.total - originOnlyMatchedBytes, candidateResidualBytes = peer.total - candidateMatchedBytes;
    return { role, status: "complete", commonObjects: common.length, commonAcceptedBytes: sum(common.map(id => sizes[id])),
      originOnlyMatchedBytes, candidateMatchedBytes, matchedDeltaBytes: candidateMatchedBytes - originOnlyMatchedBytes,
      originOnlyResidualBytes, candidateResidualBytes, residualDeltaBytes: candidateResidualBytes - originOnlyResidualBytes };
  });
  if (viewers.some(viewer => viewer.status !== "complete")) return { status: "incomplete", viewers };
  const sums = Object.fromEntries(["commonObjects", "commonAcceptedBytes", "originOnlyMatchedBytes", "candidateMatchedBytes",
    "matchedDeltaBytes", "originOnlyResidualBytes", "candidateResidualBytes", "residualDeltaBytes"].map(field => [field, sum(viewers.map(viewer => viewer[field]))]));
  if (!Object.values(sums).every(Number.isSafeInteger)) return { status: "incomplete", reason: "invalid-room-totals" };
  const result = { status: "complete", viewers, ...sums };
  if (nominalPublication !== undefined) {
    result.publicationCohorts = nominalPublication.phase
      ? { timeBasis: "nominal-publication", viewers: cohortsByRole } : null;
  }
  return result;
}
