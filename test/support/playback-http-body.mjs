import assert from "node:assert/strict";

const MEDIA_BODY = /\/media\/[^?]+\.(?:ts|m4s|mp4)(?:\?|$)/u;
export const isOriginMediaBody = (url, origin) => url.startsWith(origin + "/media/") && MEDIA_BODY.test(url);

export async function measureHttp(context, page, origin, pacing, getHeldPath, objectIdsByPath, windowEnd) {
  const client = await context.newCDPSession(page);
  const loads = new Map();
  const appliedRules = new Map();
  let pacingRule, attributable = true, rangesAttributable = true;
  const afterWindow = (load, timestamp) => windowEnd && load.requestEpochMs + (timestamp - load.timestamp) * 1000 > windowEnd();
  if (pacing) client.on("Network.requestWillBeSentExtraInfo", ({ requestId, appliedNetworkConditionsId }) => {
    if (appliedNetworkConditionsId) appliedRules.set(requestId, appliedNetworkConditionsId);
  });
  client.on("Network.requestWillBeSent", ({ requestId, request, timestamp, wallTime, redirectResponse }) => {
    if (loads.has(requestId)) attributable = false;
    if (isOriginMediaBody(request.url, origin) && !(windowEnd && wallTime * 1000 > windowEnd())) {
      const url = new URL(request.url), id = objectIdsByPath.get(url.pathname);
      if (redirectResponse || request.method !== "GET" || id === undefined || url.search || url.hash) attributable = false;
      loads.set(requestId, { path: url.pathname, id, timestamp, requestEpochMs: wallTime * 1000,
        responseEpochMs: null, status: null, range: null, byteOffset: null, bodyBytes: 0, complete: false, failed: false });
    }
  });
  client.on("Network.requestServedFromCache", ({ requestId }) => {
    if (loads.has(requestId)) attributable = false;
  });
  client.on("Network.responseReceived", ({ requestId, response, timestamp }) => {
    const load = loads.get(requestId);
    if (!load || afterWindow(load, timestamp)) return;
    if (response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache) attributable = false;
    if (load.responseEpochMs !== null) rangesAttributable = false;
    const responseMs = (timestamp - load.timestamp) * 1000;
    load.responseEpochMs = load.requestEpochMs + responseMs;
    load.status = response.status;
    if (pacing) load.responseMs = responseMs;
    if (response.status === 200) load.byteOffset = 0;
    if (response.status === 206) {
      const range = response.headers["Content-Range"] ?? response.headers["content-range"];
      const start = /^bytes (\d+)-/u.exec(range)?.[1];
      if (start !== undefined) load.byteOffset = Number(start);
      load.range = parseContentRange(response.headers);
      if (!load.range) rangesAttributable = false;
    }
  });
  client.on("Network.dataReceived", ({ requestId, dataLength, timestamp }) => {
    const load = loads.get(requestId);
    if (!load || afterWindow(load, timestamp)) return;
    load.bodyBytes += dataLength;
    if (pacing && dataLength > 0 && load.firstDataMs === undefined) {
      load.firstDataMs = (timestamp - load.timestamp) * 1000;
      load.firstChunkBytes = dataLength;
    }
  });
  client.on("Network.loadingFinished", ({ requestId, timestamp }) => {
    const load = loads.get(requestId);
    if (!load || afterWindow(load, timestamp)) return;
    load.complete = true;
    if (pacing) load.completeMs = (timestamp - load.timestamp) * 1000;
  });
  client.on("Network.loadingFailed", ({ requestId, timestamp }) => {
    const load = loads.get(requestId);
    if (load && !afterWindow(load, timestamp)) load.failed = true;
  });
  await client.send("Network.enable");
  await client.send("Network.setCacheDisabled", { cacheDisabled: true });
  if (pacing) {
    const { ruleIds } = await client.send("Network.emulateNetworkConditionsByRule", { matchedNetworkConditions: [{
      urlPattern: origin + pacing.path, latency: pacing.latencyMs, downloadThroughput: pacing.downloadBytesPerSecond,
      uploadThroughput: -1,
    }] });
    assert.ok(ruleIds.length === 1 && ruleIds[0], "Chrome did not report a single media pacing rule.");
    [pacingRule] = ruleIds;
  }
  return (startEpochMs, includeObjects = false, { ranges = false } = {}) => {
    const rangesByPath = new Map();
    const objects = includeObjects && attributable ? new Map() : null;
    let firstOriginRequestMs = null, firstOriginResponseMs = null;
    let originBodyBytes = 0, originIncompleteBytes = 0, originUnlocatedBodyBytes = 0, originIncompleteRequests = 0, originFailedRequests = 0;
    let pacedBodyRequests = 0, missingRuleRequests = 0, largestCompleted = null, witness = null;
    const heldPath = getHeldPath();
    for (const [requestId, load] of loads) {
      if (startEpochMs !== undefined) {
        firstOriginRequestMs ??= load.requestEpochMs - startEpochMs;
        if (load.responseEpochMs !== null) {
          const elapsedMs = load.responseEpochMs - startEpochMs;
          firstOriginResponseMs = Math.min(firstOriginResponseMs ?? elapsedMs, elapsedMs);
        }
      }
      if (load.byteOffset !== null && load.bodyBytes > 0) {
        if (!rangesByPath.has(load.path)) rangesByPath.set(load.path, []);
        rangesByPath.get(load.path).push({ start: load.byteOffset, end: load.byteOffset + load.bodyBytes });
      }
      if (load.byteOffset === null) originUnlocatedBodyBytes += load.bodyBytes;
      originBodyBytes += load.bodyBytes;
      if (objects) {
        const row = objects.get(load.id) ?? [load.id, 0, 0];
        row[1] += load.bodyBytes;
        row[2]++;
        objects.set(load.id, row);
      }
      if (!load.complete) {
        originIncompleteRequests++;
        originIncompleteBytes += load.bodyBytes;
      }
      if (load.failed) originFailedRequests++;
      if (pacing && load.bodyBytes > 0) {
        if (appliedRules.get(requestId) === pacingRule) {
          pacedBodyRequests++;
          if (load.complete && load.byteOffset !== null) {
            const { bodyBytes, firstChunkBytes, responseMs, firstDataMs, completeMs } = load;
            const sample = { bodyBytes, firstChunkBytes, responseMs, firstDataMs, completeMs };
            if (bodyBytes > (largestCompleted?.bodyBytes ?? 0)) largestCompleted = sample;
            // Exclude the held object and its retries from the latency witness.
            if (!witness && !load.failed && load.path !== heldPath && hasPacingWitness(sample, pacing)) witness = sample;
          }
        } else missingRuleRequests++;
      }
    }
    let originOverlappingBodyBytes = 0;
    for (const ranges of rangesByPath.values()) {
      ranges.sort((left, right) => left.start - right.start);
      let coveredTo = 0;
      for (const { start, end } of ranges) {
        originOverlappingBodyBytes += Math.max(0, Math.min(coveredTo, end) - start);
        coveredTo = Math.max(coveredTo, end);
      }
    }
    const result = { originBodyBytes, originIncompleteBytes, originOverlappingBodyBytes, originUnlocatedBodyBytes, originRequests: loads.size,
      originIncompleteRequests, originFailedRequests, firstOriginRequestMs, firstOriginResponseMs };
    if (includeObjects) result.matchedMedia = { http: objects ? [...objects.values()] : null };
    if (ranges) result.httpRanges = attributable && rangesAttributable ? physicalRanges(loads.values()) : null;
    if (pacing) {
      const otherRuleRequests = [...appliedRules].filter(([requestId, rule]) => !loads.has(requestId) || rule !== pacingRule).length;
      result.originMediaPacing = { pacedBodyRequests, missingRuleRequests, otherRuleRequests, largestCompleted, witness };
    }
    return result;
  };
}

function parseContentRange(headers) {
  const entries = Object.entries(headers);
  const fields = entries.filter(([name]) => name.toLowerCase() === "content-range");
  if (fields.length !== 1 || entries.some(([name, value]) => name.toLowerCase() === "content-type" &&
      /^[ \t]*multipart\/byteranges(?:[ \t]*;|[ \t]*$)/iu.test(value))) return null;
  const value = fields[0][1];
  if (typeof value !== "string" || /[\r\n]/u.test(value)) return null;
  const match = /^[ \t]*bytes (\d+)-(\d+)\/(\d+)[ \t]*$/iu.exec(value);
  if (!match) return null;
  const [start, last, objectBytes] = match.slice(1).map(Number);
  return [start, last, objectBytes].every(Number.isSafeInteger) && start <= last && last < objectBytes
    ? { start, end: last + 1, objectBytes } : null;
}

function physicalRanges(loads) {
  const result = [], pathsById = new Map(), idsByPath = new Map();
  for (const { id, path, status, range, bodyBytes, requestEpochMs, responseEpochMs, complete, failed } of loads) {
    if (!Number.isSafeInteger(id) || id < 0 || (pathsById.get(id) ?? path) !== path || (idsByPath.get(path) ?? id) !== id ||
        !Number.isSafeInteger(bodyBytes) || bodyBytes < 0 || !Number.isFinite(requestEpochMs) || (complete && failed) ||
        (status !== null && (!Number.isInteger(status) || status < 100 || status > 599 ||
          !Number.isFinite(responseEpochMs) || responseEpochMs < requestEpochMs))) return null;
    pathsById.set(id, path);
    idsByPath.set(path, id);
    const { start = null, end = null, objectBytes = null } = range ?? {};
    result.push({ id, status, start, end, objectBytes, bodyBytes, requestEpochMs, responseEpochMs, complete, failed });
  }
  return result;
}

function hasPacingWitness({ bodyBytes, firstChunkBytes, responseMs, firstDataMs, completeMs }, { latencyMs, downloadBytesPerSecond }) {
  const remainingBytes = bodyBytes - firstChunkBytes;
  const drainMs = completeMs - firstDataMs;
  // CDP events can group bytes. Require a sizeable transfer after the first data event as a separate throughput witness.
  return [responseMs, firstDataMs, completeMs].every(Number.isFinite) && responseMs >= latencyMs * 0.75 &&
    firstDataMs >= responseMs && remainingBytes >= 500_000 &&
    drainMs >= remainingBytes * 500 / downloadBytesPerSecond;
}
