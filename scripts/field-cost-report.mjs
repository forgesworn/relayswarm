import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const arms = ["originOnly", "peerFirst"];
const boundaries = ["origin", "turn", "signalling"];
const whole = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => whole(value) && value > 0;
const label = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/u.test(value);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const onlyKeys = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));

function requireValid(condition, message) {
  if (!condition) throw new TypeError(message);
}

function safeNumber(value) {
  const number = Number(value);
  requireValid(Number.isSafeInteger(number), "Report exceeds the safe integer range");
  return number;
}

function readWindow(window, arm, quality) {
  requireValid(positive(window?.startMs) && positive(window.endMs) && window.endMs > window.startMs &&
    Array.isArray(window.viewers) && window.viewers.length > 0, `Invalid ${arm} window`);
  requireValid(typeof window.mediaSha256 === "string" && /^[a-f0-9]{64}$/u.test(window.mediaSha256),
    `Expected a SHA-256 input media digest for ${arm}`);
  const durationMs = window.endMs - window.startMs;
  const viewers = new Map();
  for (const viewer of window.viewers) {
    requireValid(label(viewer?.role) && !viewers.has(viewer.role), `Invalid or duplicate ${arm} viewer role`);
    const { viewerMs, qualitySampleMs, atTargetMs, liveLagP95Ms } = viewer;
    requireValid(positive(viewerMs) && viewerMs <= durationMs && qualitySampleMs === viewerMs && whole(atTargetMs) &&
      atTargetMs <= qualitySampleMs && whole(liveLagP95Ms) && liveLagP95Ms <= quality.maxLiveLagP95Ms &&
      BigInt(atTargetMs) * 1000n >= BigInt(viewerMs) * BigInt(quality.minTargetPermille), `Unusable ${arm} quality or lag witness`);
    viewers.set(viewer.role, viewer);
  }
  return { startMs: window.startMs, endMs: window.endMs, durationMs, mediaSha256: window.mediaSha256, viewers };
}

function readPair(windows, quality) {
  requireValid(onlyKeys(windows, arms), "Expected origin-only and peer-first windows");
  const origin = readWindow(windows.originOnly, "originOnly", quality);
  const peer = readWindow(windows.peerFirst, "peerFirst", quality);
  requireValid(origin.mediaSha256 === peer.mediaSha256, "Unmatched input media digest");
  requireValid(origin.durationMs === peer.durationMs && (origin.endMs <= peer.startMs || peer.endMs <= origin.startMs),
    "Playback windows must be equally long and disjoint");
  requireValid(origin.viewers.size === peer.viewers.size, "Unmatched viewer roles");
  let viewerMs = 0n;
  for (const [role, baseline] of origin.viewers) {
    const candidate = peer.viewers.get(role);
    requireValid(candidate?.viewerMs === baseline.viewerMs, "Unmatched viewer roles or exposure");
    requireValid(Math.abs(candidate.liveLagP95Ms - baseline.liveLagP95Ms) <= quality.maxLiveLagDeltaMs &&
      BigInt(Math.abs(candidate.atTargetMs - baseline.atTargetMs)) * 1000n <= BigInt(baseline.viewerMs) * BigInt(quality.maxTargetDeltaPermille),
    "Unmatched displayed quality or live lag");
    viewerMs += BigInt(baseline.viewerMs);
  }
  return { originOnly: origin, peerFirst: peer, viewerMs };
}

function readTariff(tariff) {
  if (tariff == null) return null;
  requireValid(typeof tariff.currency === "string" && /^[A-Z]{3}$/u.test(tariff.currency) &&
    positive(tariff.unitBytes) && whole(tariff.referenceBytes) && Array.isArray(tariff.tiers) && tariff.tiers.length > 0,
  "Invalid incremental tariff");
  let last = 0;
  for (const [index, tier] of tariff.tiers.entries()) {
    requireValid(whole(tier?.microsPerUnit) && (index === tariff.tiers.length - 1 ? tier.throughBytes === null :
      positive(tier.throughBytes) && tier.throughBytes > last), "Invalid incremental tariff tier bounds or rate");
    last = tier.throughBytes;
  }
  return tariff;
}

function readCounterPair(snapshots, windows) {
  if (snapshots == null) return null;
  requireValid(onlyKeys(snapshots, arms), "Invalid provider snapshot windows");
  const ordered = [];
  const bytes = {};
  for (const arm of arms) {
    const snapshot = snapshots[arm];
    if (snapshot == null) continue;
    const { start, end } = snapshot;
    for (const [point, bound] of [[start, "startMs"], [end, "endMs"]]) {
      requireValid(point?.atMs === windows[arm][bound] && whole(point.egressBytes) && label(point.generation),
        "Provider snapshots must cover the complete playback window");
      ordered.push(point);
    }
    bytes[arm] = end.egressBytes - start.egressBytes;
  }
  ordered.sort((a, b) => a.atMs - b.atMs || a.egressBytes - b.egressBytes);
  for (const [index, point] of ordered.entries()) {
    const prior = ordered[index - 1];
    requireValid(!prior || point.generation === prior.generation && point.egressBytes >= prior.egressBytes &&
      (point.atMs !== prior.atMs || point.egressBytes === prior.egressBytes), "Provider counter reset or inconsistent snapshots");
  }
  return arms.every(arm => whole(bytes[arm])) ? bytes : null;
}

function readBoundaries(input, windows) {
  requireValid(input == null || onlyKeys(input, boundaries), "Invalid provider boundary roles");
  const meters = new Set();
  return boundaries.map(role => {
    const boundary = input?.[role];
    if (role === "signalling" && boundary === "includedInOrigin") return { role, bundled: true };
    if (boundary == null) return { role, bytes: null, tariff: null };
    requireValid(boundary?.audience === "exclusive" && label(boundary.meterId), "Expected an exclusive provider billing meter");
    requireValid(!meters.has(boundary.meterId), "A provider billing meter is counted more than once");
    meters.add(boundary.meterId);
    return { role, bytes: readCounterPair(boundary.snapshots, windows), tariff: readTariff(boundary.tariff) };
  });
}

function tariffNumerator(tariff, bytes) {
  let cursor = BigInt(tariff.referenceBytes);
  const end = cursor + bytes;
  let micros = 0n;
  for (const { throughBytes, microsPerUnit } of tariff.tiers) {
    const limit = throughBytes === null ? end : BigInt(throughBytes);
    if (limit <= cursor) continue;
    const next = limit < end ? limit : end;
    micros += (next - cursor) * BigInt(microsPerUnit);
    cursor = next;
    if (cursor === end) break;
  }
  return micros;
}

function compare(originOnly, peerFirst) {
  return { originOnly: safeNumber(originOnly), peerFirst: safeNumber(peerFirst), delta: safeNumber(peerFirst - originOnly) };
}

function estimateCost(boundaryRows, viewerMs) {
  const denominator = boundaryRows.reduce((product, row) => product * BigInt(row.tariff.unitBytes), 1n);
  const totals = arms.map(arm => boundaryRows.reduce((sum, { bytes, tariff }) =>
    sum + tariffNumerator(tariff, BigInt(bytes[arm])) * (denominator / BigInt(tariff.unitBytes)), 0n));
  const rounded = (value, divisor) => value < 0n ? -rounded(-value, divisor) : (value * 2n + divisor) / (divisor * 2n);
  const metric = (scale, divisor) => ({ originOnly: safeNumber(rounded(totals[0] * scale, divisor)),
    peerFirst: safeNumber(rounded(totals[1] * scale, divisor)), delta: safeNumber(rounded((totals[1] - totals[0]) * scale, divisor)) });
  return { status: "assessed", currency: boundaryRows[0].tariff.currency, estimatedMicros: metric(1n, denominator),
    estimatedMicrosPerViewerHour: metric(3600000n, denominator * viewerMs) };
}

export function reportFieldCost(receipt) {
  requireValid(receipt?.version === 1 && typeof receipt.revision === "string" && /^[a-f0-9]{40}$/u.test(receipt.revision),
    "Expected a v1 field receipt with an exact source revision");
  const quality = receipt.quality;
  requireValid(positive(quality?.width) && positive(quality.height) && whole(quality.minTargetPermille) &&
    quality.minTargetPermille >= 900 && quality.minTargetPermille <= 1000 && whole(quality.maxTargetDeltaPermille) &&
    quality.maxTargetDeltaPermille <= 100 && positive(quality.maxLiveLagP95Ms) && whole(quality.maxLiveLagDeltaMs) &&
    quality.maxLiveLagDeltaMs <= quality.maxLiveLagP95Ms, "Invalid matched playback quality envelope");
  const windows = readPair(receipt.windows, quality);
  const rows = readBoundaries(receipt.boundaries, windows);
  const independent = rows.filter(row => !row.bundled);
  const missingCounters = independent.filter(row => !row.bytes).map(row => row.role);
  const missingTariffs = independent.filter(row => !row.tariff).map(row => row.role);
  const currencies = new Set(independent.flatMap(row => row.tariff ? [row.tariff.currency] : []));
  requireValid(currencies.size <= 1, "Provider tariffs must use a single currency");
  const perBoundary = Object.fromEntries(rows.map(row => [row.role, row.bundled ? { includedIn: "origin" } :
    row.bytes ? compare(BigInt(row.bytes.originOnly), BigInt(row.bytes.peerFirst)) : null]));
  const totalBytes = arm => independent.reduce((sum, row) => sum + BigInt(row.bytes[arm]), 0n);
  const providerEgress = missingCounters.length ? { status: "unassessed", missingCounters, perBoundary } :
    { status: "assessed", perBoundary, totalBytes: compare(totalBytes("originOnly"), totalBytes("peerFirst")) };
  const incrementalCost = missingCounters.length || missingTariffs.length ? { status: "unassessed", missingCounters, missingTariffs } :
    estimateCost(independent, windows.viewerMs);
  return { version: 1, revision: receipt.revision, matchedViewerMs: safeNumber(windows.viewerMs), providerEgress, incrementalCost,
    scope: "Operator-attested provider egress and modelled incremental traffic tariff for one matched pair" };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) {
    console.error("Usage: node scripts/field-cost-report.mjs FIELD-RECEIPT.json");
    process.exitCode = 1;
  } else {
    try {
      const raw = await readFile(process.argv[2], "utf8");
      let receipt;
      try { receipt = JSON.parse(raw); } catch { throw new TypeError("Invalid JSON receipt"); }
      console.log(JSON.stringify(reportFieldCost(receipt), null, 2));
    } catch (error) {
      console.error(error instanceof TypeError ? error.message : "Could not read field receipt");
      process.exitCode = 1;
    }
  }
}
