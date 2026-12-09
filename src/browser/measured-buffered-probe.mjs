export const PROBE_SAMPLE_LIMIT = 8;
const MAX_SAMPLE_AGE_MS = 16_000;
const MIN_FLOW_MS = 300;
const MIN_SAMPLE_BYTES = 32 * 1024;
const MAX_PROBE_PIECES = 4;
const MAX_PROBE_BYTES = 512 * 1024;

// Previous short requests justify finite initial ownership, not a standing
// transfer rate. Include startup in the observed service rate as well as
// reserving the slowest observed first-byte delay for the new request.
export function measuredBufferedProbePieces(samples, { at, deadline, firstByteMs, pieceSize }) {
  if (!Number.isFinite(at) || !Number.isFinite(deadline) || deadline <= at ||
      !Number.isSafeInteger(pieceSize) || pieceSize <= 0) return undefined;

  const keys = new Set();
  let flowMs = 0, slowestRate = Infinity, startupMs = firstByteMs ?? 0;
  if (!Number.isFinite(startupMs) || startupMs < 0) return undefined;

  for (const sample of [...samples].sort((a, b) => b.at - a.at)) {
    const duration = sample.elapsedMs - sample.firstByteMs;
    if (typeof sample.key !== 'string' || !sample.key || keys.has(sample.key) ||
        !Number.isFinite(sample.at) || sample.at >= at || at - sample.at > MAX_SAMPLE_AGE_MS ||
        !Number.isFinite(sample.firstByteMs) || sample.firstByteMs < 0 || !Number.isFinite(sample.elapsedMs) ||
        !(duration > 0 && duration < MIN_FLOW_MS) ||
        !Number.isSafeInteger(sample.bytes) || sample.bytes < MIN_SAMPLE_BYTES) continue;
    keys.add(sample.key);
    flowMs += duration;
    slowestRate = Math.min(slowestRate, sample.bytes / sample.elapsedMs);
    startupMs = Math.max(startupMs, sample.firstByteMs);
    if (keys.size === PROBE_SAMPLE_LIMIT) break;
  }

  if (keys.size < 3 || flowMs < MIN_FLOW_MS) return undefined;
  const capacity = Math.max(0, deadline - at - startupMs) * (0.8 * slowestRate);
  const pieces = Math.min(MAX_PROBE_PIECES, Math.floor(Math.min(capacity, MAX_PROBE_BYTES) / pieceSize));
  return pieces >= 2 ? pieces : undefined;
}
