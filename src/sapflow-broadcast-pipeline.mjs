import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { acquireExclusiveStateLease } from "./exclusive-state-lease.mjs";
import { parseSapflowMaster, parseSapflowMedia, readSapflowFile, validateSapflowOrigin } from "./sapflow-hls.mjs";

const PLAYLIST_BYTES = 64 * 1024;
const ASSET_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_BYTES = 512 * 1024 * 1024;
const CACHE_BYTES = 2 * SNAPSHOT_BYTES;
const CACHE_FILES = 1024;
const GRACE_MS = 120_000;
const assetName = /^[a-f0-9]{12}_(?:init\d*|seg\d+)\.mp4$/u;
const positionPattern = /^# relayswarm-sapflow:([a-f0-9]{12}):(-?\d+):(-?\d+)$/mu;
const safeIndex = value => Number.isSafeInteger(value) && value >= 0;

async function replaceFile(path, bytes) {
  const pending = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(pending, bytes, { mode: 0o600, flag: "wx" });
    await rename(pending, path);
  } finally { await rm(pending, { force: true }); }
}

async function readStored(path, limit) {
  let stat;
  try { stat = await lstat(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error("Invalid Sapflow broadcast state.");
  return readFile(path, "utf8");
}

function restorePosition(text) {
  if (text === null) return null;
  const stamp = positionPattern.exec(text);
  if (!stamp) throw new Error("Missing Sapflow publication position.");
  const media = parseSapflowMedia(text.replace(`${stamp[0]}\n`, ""));
  const snOffset = Number(stamp[2]), ccOffset = Number(stamp[3]);
  if (stamp[1] !== media.prefix || !Number.isSafeInteger(snOffset) || !Number.isSafeInteger(ccOffset) ||
      !safeIndex(media.firstSequence - snOffset) || !safeIndex(media.firstDiscontinuity - ccOffset)) {
    throw new Error("Invalid Sapflow publication position.");
  }
  return { ...media, snOffset, ccOffset };
}

function nextPosition(source, previous) {
  const rollover = previous && previous.prefix !== source.prefix;
  const snOffset = rollover ? previous.lastSequence + 1 - source.firstSequence : previous?.snOffset ?? 0;
  const ccOffset = rollover ? previous.lastDiscontinuity + 1 - source.segments[0].discontinuity : previous?.ccOffset ?? 0;
  const firstSequence = source.firstSequence + snOffset, lastSequence = source.lastSequence + snOffset;
  const firstDiscontinuity = source.firstDiscontinuity + ccOffset, lastDiscontinuity = source.lastDiscontinuity + ccOffset;
  if (![firstSequence, lastSequence, firstDiscontinuity, lastDiscontinuity].every(safeIndex) ||
      previous && (firstSequence < previous.firstSequence || firstDiscontinuity < previous.firstDiscontinuity ||
        lastSequence < previous.lastSequence || lastDiscontinuity < previous.lastDiscontinuity)) {
    throw new Error("Sapflow publication position regressed.");
  }
  const segments = source.segments.map(record => ({ ...record, sequence: record.sequence + snOffset,
    discontinuity: record.discontinuity + ccOffset }));
  // Keep the identity of each still-published sequence stable as the window moves.
  if (previous && !rollover) {
    const earlier = new Map(previous.segments.map(record => [record.sequence, record]));
    for (const record of segments) {
      const old = earlier.get(record.sequence);
      if (old && (old.path !== record.path || old.map !== record.map || old.duration !== record.duration ||
          old.discontinuity !== record.discontinuity)) throw new Error("Sapflow changed a published segment context.");
    }
  }
  const text = source.text.replace(/^#EXT-X-MEDIA-SEQUENCE:\d+$/mu, `#EXT-X-MEDIA-SEQUENCE:${firstSequence}`)
    .replace(/^#EXT-X-DISCONTINUITY-SEQUENCE:\d+$/mu, `#EXT-X-DISCONTINUITY-SEQUENCE:${firstDiscontinuity}`)
    .replace("#EXTM3U\n", `#EXTM3U\n# relayswarm-sapflow:${source.prefix}:${snOffset}:${ccOffset}\n`);
  return { ...source, text, segments, snOffset, ccOffset, firstSequence, lastSequence, firstDiscontinuity, lastDiscontinuity };
}

/** Materialise complete Sapflow objects for the ordinary file-backed HLS publisher. */
export async function startSapflowBroadcastPipeline({ origin, mediaDir, publicationIntervalMs = 250 } = {}) {
  const upstream = validateSapflowOrigin(origin);
  if (!mediaDir || !Number.isSafeInteger(publicationIntervalMs) || publicationIntervalMs < 20 || publicationIntervalMs > 5000) {
    throw new Error("Invalid Sapflow publication settings.");
  }
  const root = resolve(mediaDir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const leaseName = ".broadcast-lease.sqlite";
  const lease = await acquireExclusiveStateLease(join(root, leaseName));
  const marker = ".sapflow-origin";
  const manifest = "master.m3u8", mediaPath = join(root, "stream.m3u8"), masterPath = join(root, manifest);
  const identity = createHash("sha256").update(upstream.href).digest("hex") + "\n";
  const cached = new Map();
  let present, master, cachedBytes = 0, lastPublishedAt = null;
  try {
    const owner = await readStored(join(root, marker), 65);
    if (owner !== null && owner !== identity) throw new Error("Use a separate broadcaster state directory for a different Sapflow origin.");
    for (const name of await readdir(root)) {
      if ([leaseName, `${leaseName}-journal`, marker].includes(name)) continue;
      if (owner === null) throw new Error("Use an empty, dedicated Sapflow broadcast media directory.");
      if (name === manifest || name === "stream.m3u8") continue;
      const temporary = /^(.*)\.[a-f0-9]{16}\.tmp$/u.exec(name);
      if (temporary && (assetName.test(temporary[1]) || [manifest, "stream.m3u8"].includes(temporary[1]))) {
        await rm(join(root, name));
        continue;
      }
      if (!assetName.test(name)) throw new Error("Unexpected file in Sapflow broadcast media directory.");
      const stat = await lstat(join(root, name));
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > ASSET_BYTES) throw new Error("Invalid cached Sapflow asset.");
      cached.set(name, { bytes: stat.size, retainedAt: stat.mtimeMs });
      cachedBytes += stat.size;
    }
    if (cachedBytes > CACHE_BYTES || cached.size > CACHE_FILES) throw new Error("Sapflow cache exceeds its limits.");
    if (owner === null) await writeFile(join(root, marker), identity, { mode: 0o600, flag: "wx" });
    present = restorePosition(await readStored(mediaPath, PLAYLIST_BYTES));
    if (present && !present.files.every(name => cached.has(name))) throw new Error("Published Sapflow assets are missing.");
    if (present) lastPublishedAt = (await lstat(mediaPath)).mtime.toISOString();
    const storedMaster = await readStored(masterPath, PLAYLIST_BYTES);
    master = storedMaster === null ? null : parseSapflowMaster(storedMaster);
    for (const name of present?.files ?? []) cached.get(name).retainedAt = Date.now();
  } catch (error) { lease.close(); throw error; }

  const abort = new AbortController();
  const { signal } = abort;
  let fresh = false, publications = 0, status = "waiting-for-media", closing;

  async function prune(pinned, extraBytes = 0) {
    const now = Date.now();
    const evictable = [...cached].filter(([name]) => !pinned.has(name)).sort((a, b) => a[1].retainedAt - b[1].retainedAt);
    for (const [name, file] of evictable) {
      if (now - file.retainedAt < GRACE_MS && cachedBytes + extraBytes <= CACHE_BYTES && cached.size + Number(extraBytes > 0) <= CACHE_FILES) break;
      await rm(join(root, name));
      cached.delete(name); cachedBytes -= file.bytes;
    }
    if (cachedBytes + extraBytes > CACHE_BYTES || cached.size + Number(extraBytes > 0) > CACHE_FILES) {
      throw new Error("Sapflow publication exceeds the available cache.");
    }
  }

  async function publish() {
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const bytes = await readSapflowFile(upstream, "stream.m3u8", { signal: attempt, maxBytes: PLAYLIST_BYTES });
    if (!bytes) { status = present ? "upstream-unavailable" : "waiting-for-media"; return; }
    const next = nextPosition(parseSapflowMedia(bytes.toString("utf8")), present);
    if (!fresh || next.lastSequence !== present.lastSequence) {
      const masterBytes = await readSapflowFile(upstream, "index.m3u8", { signal: attempt, maxBytes: PLAYLIST_BYTES });
      if (!masterBytes) { status = present ? "upstream-unavailable" : "waiting-for-media"; return; }
      const nextMaster = parseSapflowMaster(masterBytes.toString("utf8"));
      const pinned = new Set([...(present?.files ?? []), ...next.files]);
      let snapshotBytes = 0;
      for (const name of next.files) {
        const existing = cached.get(name);
        if (existing) snapshotBytes += existing.bytes;
        else {
          const media = await readSapflowFile(upstream, name, { signal: attempt, maxBytes: ASSET_BYTES });
          if (!media) { status = "upstream-unavailable"; return; }
          snapshotBytes += media.length;
          if (snapshotBytes > SNAPSHOT_BYTES) throw new Error("Sapflow publication exceeds the snapshot limit.");
          await prune(pinned, media.length);
          await replaceFile(join(root, name), media);
          cached.set(name, { bytes: media.length, retainedAt: Date.now() });
          cachedBytes += media.length;
        }
        if (snapshotBytes > SNAPSHOT_BYTES) throw new Error("Sapflow publication exceeds the snapshot limit.");
      }
      // Both old and candidate assets stay pinned until the playlist switches.
      attempt.throwIfAborted();
      if (!present || next.lastSequence !== present.lastSequence) {
        if (Buffer.byteLength(next.text) > PLAYLIST_BYTES) throw new Error("Sapflow publication exceeds playlist limits.");
        await replaceFile(mediaPath, next.text);
        const publishedAt = Date.now();
        for (const name of pinned) cached.get(name).retainedAt = publishedAt;
        present = next;
        publications++; lastPublishedAt = new Date(publishedAt).toISOString();
      }
      if (master !== nextMaster) { await replaceFile(masterPath, nextMaster); master = nextMaster; }
      fresh = true;
    }
    status = Date.now() - Date.parse(lastPublishedAt) > 2000 * present.targetDuration ? "holding-publication" : "publishing";
    await prune(new Set(present.files));
  }

  const worker = (async () => {
    while (!signal.aborted) {
      try { await publish(); } catch { if (!signal.aborted) { status = "publication-error"; fresh = false; } }
      if (!signal.aborted) await pause(publicationIntervalMs, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  })();

  return {
    mediaDir: root, manifest,
    failure: worker.then(() => new Error("Sapflow publication stopped."), () => new Error("Sapflow publication failed.")),
    metrics() {
      return { v: 1, source: "sapflow", hls: { state: status }, forward: { state: "disabled" }, publications,
        lastPublishedAt, cachedBytes, cachedAssets: cached.size };
    },
    async ready({ timeoutMs = 120_000 } = {}) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw new Error("Invalid broadcast startup timeout.");
      const deadline = timeoutMs ? Date.now() + timeoutMs : Infinity;
      while (!fresh && !signal.aborted && Date.now() < deadline) {
        await pause(Math.min(publicationIntervalMs, deadline - Date.now()), undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
      }
      if (signal.aborted) throw new Error("Sapflow broadcast pipeline stopped.");
      if (!fresh) throw new Error("Sapflow did not publish playable media before the startup deadline.");
    },
    close() {
      if (closing) return closing;
      abort.abort();
      closing = worker.finally(() => { status = "stopped"; lease.close(); });
      return closing;
    },
  };
}
