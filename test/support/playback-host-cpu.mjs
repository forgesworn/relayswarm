import { readFile } from "node:fs/promises";

const intervalMs = 1000;
const maxGapMs = 1.5 * intervalMs;
const now = () => performance.timeOrigin + performance.now();

// Linux PSI reports cumulative microseconds with at least one runnable task
// stalled for CPU. The read bracket bounds the time of the kernel snapshot.
export function startPlaybackHostCpu({ publicationEpochMs, cutoffEpochMs }, { sustained = false } = {}) {
  const maxSamples = sustained ? 302 : 32;
  const samples = [];
  let pending = false, stopped = false, timer, failure, receipt;

  async function sample() {
    const startedAtEpochMs = now();
    if (stopped || failure || startedAtEpochMs >= cutoffEpochMs) {
      clearInterval(timer);
      return;
    }
    if (pending || startedAtEpochMs < publicationEpochMs) return;
    if (samples.length >= maxSamples) {
      failure = "sample-limit";
      clearInterval(timer);
      return;
    }

    pending = true;
    try {
      const pressure = await readFile("/proc/pressure/cpu", "utf8");
      const finishedAtEpochMs = now();
      if (stopped || finishedAtEpochMs > cutoffEpochMs) return;
      const match = /^some(?=[ \t])[^\r\n]*[ \t]total=(\d+)[ \t]*\r?$/mu.exec(pressure);
      const someTotalUs = Number(match?.[1]);
      if (!Number.isSafeInteger(someTotalUs)) failure = "invalid-counter";
      else if (samples.length && someTotalUs < samples.at(-1).someTotalUs) failure = "counter-reset";
      else samples.push({ startedAtEpochMs, finishedAtEpochMs, someTotalUs });
    } catch {
      if (!stopped && now() <= cutoffEpochMs) failure = "read-failed";
    } finally {
      pending = false;
      if (failure) clearInterval(timer);
    }
  }

  if (process.platform !== "linux") failure = "unsupported-platform";
  else if (!Number.isFinite(publicationEpochMs) || !Number.isFinite(cutoffEpochMs) || cutoffEpochMs <= publicationEpochMs) {
    failure = "invalid-window";
  } else {
    timer = setInterval(sample, intervalMs).unref();
    void sample();
  }

  return function stop() {
    if (receipt) return receipt;
    stopped = true;
    clearInterval(timer);
    const coversWindow = samples.length >= 2 && samples[0].startedAtEpochMs - publicationEpochMs <= maxGapMs &&
      cutoffEpochMs - samples.at(-1).finishedAtEpochMs <= maxGapMs && samples.every((row, index) =>
        row.finishedAtEpochMs - row.startedAtEpochMs <= maxGapMs &&
        (index === 0 || row.startedAtEpochMs - samples[index - 1].startedAtEpochMs <= maxGapMs));
    const reason = failure ?? (now() < cutoffEpochMs ? "stopped-before-cutoff" : coversWindow ? null : "sample-gap");
    receipt = { status: samples.length === 0 ? "unavailable" : reason ? "partial" : "complete", reason, intervalMs, samples };
    return receipt;
  };
}
