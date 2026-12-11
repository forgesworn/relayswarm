import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createBroadcastRetainedFiles } from "./broadcast-retained-files.mjs";
import { acquireExclusiveStateLease } from "./exclusive-state-lease.mjs";
import { parseSapflowMaster, parseSapflowMedia, readSapflowFile, readSapflowPlaylist, validateSapflowOrigin, writeSapflowFile } from "./sapflow-hls.mjs";

const PLAYLIST_BYTES = 64 * 1024;
const ASSET_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_BYTES = 512 * 1024 * 1024;
const CACHE_BYTES = 2 * SNAPSHOT_BYTES;
const CACHE_FILES = 1024;
const GRACE_MS = 120_000;
const RETIREMENT_BYTES = 256 * 1024;
const FRESHNESS_TARGET_DURATIONS = 6;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const assetName = /^[a-f0-9]{12}_(?:init\d*|seg\d+)\.mp4$/u;
const positionPattern = /^# relayswarm-sapflow:([a-f0-9]{12}):(-?\d+):(-?\d+)$/mu;
const safeIndex = value => Number.isSafeInteger(value) && value >= 0;

async function replaceFile(path, bytes) {
  const pending = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(pending, bytes, { mode: 0o600, flag: "wx" });
    await rename(pending, path);
  } catch (error) {
    await rm(pending, { force: true }).catch(() => {});
    throw error;
  }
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

function publishedHolds(snapshot) {
  const holds = new Map();
  if (!snapshot) return holds;
  const windowMs = snapshot.segments.reduce((total, record) => total + record.duration * 1000, 0);
  let longestHold = 0;
  for (const { path, map, duration } of snapshot.segments) {
    const holdMs = Math.ceil(windowMs + duration * 1000);
    longestHold = Math.max(longestHold, holdMs);
    for (const uri of [path, map]) {
      const name = uri.slice("/media/".length);
      holds.set(name, Math.max(holds.get(name) ?? 0, holdMs));
    }
  }
  // A declared init map can be replaced before the first segment uses it.
  for (const name of snapshot.files) if (!holds.has(name)) holds.set(name, longestHold);
  return holds;
}

/** Materialise complete Sapflow objects for the ordinary file-backed HLS publisher. */
export async function startSapflowBroadcastPipeline({ origin, mediaDir, publicationIntervalMs = 250, publicationNow = () => performance.now() } = {}) {
  const upstream = validateSapflowOrigin(origin);
  if (!mediaDir || typeof publicationNow !== "function" ||
      !Number.isSafeInteger(publicationIntervalMs) || publicationIntervalMs < 20 || publicationIntervalMs > 5000) {
    throw new Error("Invalid Sapflow publication settings.");
  }
  const root = resolve(mediaDir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const leaseName = ".broadcast-lease.sqlite";
  const lease = await acquireExclusiveStateLease(join(root, leaseName));
  const marker = ".sapflow-origin";
  const retirementName = ".sapflow-retained-files.json";
  const retirementPath = join(root, retirementName);
  const manifest = "master.m3u8", mediaPath = join(root, "stream.m3u8"), masterPath = join(root, manifest);
  const identity = createHash("sha256").update(upstream.href).digest("hex") + "\n";
  const cached = new Map();
  let present, master, retainedFiles, cachedBytes = 0, lastPublishedAt = null;
  try {
    const owner = await readStored(join(root, marker), 65);
    if (owner !== null && owner !== identity) throw new Error("Use a separate broadcaster state directory for a different Sapflow origin.");
    for (const name of await readdir(root)) {
      if ([leaseName, `${leaseName}-journal`, marker].includes(name)) continue;
      if (owner === null) throw new Error("Use an empty, dedicated Sapflow broadcast media directory.");
      if ([manifest, "stream.m3u8", retirementName].includes(name)) continue;
      const temporary = /^(.*)\.[a-f0-9]{16}\.tmp$/u.exec(name);
      if (temporary && (assetName.test(temporary[1]) || [manifest, "stream.m3u8", retirementName].includes(temporary[1]))) {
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
    const checkpoint = await readStored(retirementPath, RETIREMENT_BYTES);
    retainedFiles = await createBroadcastRetainedFiles({
      load: () => checkpoint,
      save: value => replaceFile(retirementPath, value),
      isAssetName: name => typeof name === "string" && assetName.test(name),
      maxEntries: CACHE_FILES,
    });
    const holds = publishedHolds(present);
    if (checkpoint === null && present) {
      // An older mirror did not record every retired file's last listing.
      const legacyHold = Math.max(GRACE_MS, ...holds.values());
      for (const name of cached.keys()) if (!holds.has(name)) holds.set(name, legacyHold);
    }
    await retainedFiles.beforePublish(holds);
    retainedFiles.observePublished(present?.files ?? []);
    for (const name of present?.files ?? []) cached.get(name).retainedAt = Date.now();
  } catch (error) { lease.close(); throw error; }

  const abort = new AbortController();
  const { signal } = abort;
  let sourceValidated = false, publications = 0, status = present && master ? "holding-publication" : "waiting-for-media", closing;
  let pendingPublication = null, lastCompletePublication = null;
  let nextReload = null, lastRequestedReload = null;
  const readyWaiters = new Set();

  function hasFreshPublication() {
    if (signal.aborted || lastCompletePublication === null) return false;
    const ageMs = publicationNow() - lastCompletePublication.atMs;
    return ageMs >= 0 && ageMs < lastCompletePublication.freshnessMs;
  }

  async function prune(pinned, extraBytes = 0) {
    const now = Date.now();
    const evictable = [...cached].filter(([name]) => !pinned.has(name) && retainedFiles.mayRemove(name))
      .sort((a, b) => a[1].retainedAt - b[1].retainedAt);
    for (const [name, file] of evictable) {
      if (now - file.retainedAt < GRACE_MS && cachedBytes + extraBytes <= CACHE_BYTES && cached.size + Number(extraBytes > 0) <= CACHE_FILES) break;
      await rm(join(root, name));
      cached.delete(name); cachedBytes -= file.bytes;
    }
    if (cachedBytes + extraBytes > CACHE_BYTES || cached.size + Number(extraBytes > 0) > CACHE_FILES) {
      throw new Error("Sapflow publication exceeds the available cache.");
    }
  }

  async function cacheAsset(name, pinned, snapshotBytes, attempt) {
    const path = join(root, name);
    const pending = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    const output = await open(pending, "wx", 0o600);
    let installed = false;
    try {
      // Stage one bounded asset at a time. A failed response must not evict
      // retained assets or become visible at its final path.
      const bytes = await writeSapflowFile(upstream, name, output, { signal: attempt, maxBytes: ASSET_BYTES });
      if (bytes === null) return null;
      if (snapshotBytes + bytes > SNAPSHOT_BYTES) throw new Error("Sapflow publication exceeds the snapshot limit.");
      await prune(pinned, bytes);
      attempt.throwIfAborted();
      await rename(pending, path);
      installed = true;
      cached.set(name, { bytes, retainedAt: Date.now() });
      cachedBytes += bytes;
      return bytes;
    } finally {
      if (!installed) {
        try { await output.close(); }
        finally { await rm(pending, { force: true }); }
      }
    }
  }

  async function publish() {
    const reload = nextReload;
    nextReload = null;
    if (reload) lastRequestedReload = reload;
    const publicationAttempt = () => AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const fetchSignal = reload ? signal : publicationAttempt();
    const playlist = await readSapflowPlaylist(upstream, { signal: fetchSignal, maxBytes: PLAYLIST_BYTES }, reload);
    if (reload && !playlist?.canBlockWhole) return;
    if (!playlist) { status = present ? "upstream-unavailable" : "waiting-for-media"; return; }
    const source = parseSapflowMedia(playlist.body.toString("utf8"));
    if (reload && (source.prefix !== reload.prefix || source.lastSequence < reload.msn)) return;
    const next = nextPosition(source, present);
    const advanced = !present || next.lastSequence !== present.lastSequence;
    const needsValidation = !sourceValidated || advanced;
    if (needsValidation) {
      // A parked playlist fetch has its own deadline. Begin the asset budget after it completes.
      const attempt = reload ? publicationAttempt() : fetchSignal;
      const readOptions = { signal: attempt, maxBytes: PLAYLIST_BYTES };
      const masterBytes = playlist.attachedMaster ?? await readSapflowFile(upstream, "index.m3u8", readOptions);
      if (!masterBytes) { status = present ? "upstream-unavailable" : "waiting-for-media"; return; }
      const nextMaster = parseSapflowMaster(masterBytes.toString("utf8"));
      // Older origins can switch publications between the media and master reads.
      if (!playlist.attachedMaster && (master !== nextMaster || present?.prefix !== source.prefix ||
          present?.segments.at(-1).map !== source.segments.at(-1).map)) {
        const confirmed = await readSapflowPlaylist(upstream, readOptions);
        if (!confirmed?.body.equals(playlist.body) ||
            (confirmed.attachedMaster && !confirmed.attachedMaster.equals(masterBytes))) {
          throw new Error("Sapflow media playlist changed during master validation.");
        }
      }
      const pinned = new Set([...(present?.files ?? []), ...next.files]);
      let snapshotBytes = 0;
      for (const name of next.files) {
        const bytes = cached.get(name)?.bytes ?? await cacheAsset(name, pinned, snapshotBytes, attempt);
        if (bytes === null) { status = "upstream-unavailable"; return; }
        snapshotBytes += bytes;
        if (snapshotBytes > SNAPSHOT_BYTES) throw new Error("Sapflow publication exceeds the snapshot limit.");
      }
      // Both old and candidate assets stay pinned until the playlist switches.
      attempt.throwIfAborted();
      if (advanced) {
        if (Buffer.byteLength(next.text) > PLAYLIST_BYTES) throw new Error("Sapflow publication exceeds playlist limits.");
        await retainedFiles.beforePublish(publishedHolds(next));
        try {
          attempt.throwIfAborted();
          await replaceFile(mediaPath, next.text);
          present = next;
        } finally {
          retainedFiles.observePublished(present?.files ?? []);
        }
        const publishedAt = Date.now();
        pendingPublication = {
          atMs: publicationNow(),
          freshnessMs: FRESHNESS_TARGET_DURATIONS * 1000 * next.targetDuration,
        };
        for (const name of pinned) cached.get(name).retainedAt = publishedAt;
        publications++; lastPublishedAt = new Date(publishedAt).toISOString();
      }
      if (master !== nextMaster) { await replaceFile(masterPath, nextMaster); master = nextMaster; }
      // Retry a failed master rename without treating restored media as an advance.
      if (pendingPublication) {
        lastCompletePublication = pendingPublication;
        pendingPublication = null;
      }
      sourceValidated = true;
    }
    status = hasFreshPublication() ? "publishing" : "holding-publication";
    if (needsValidation) for (const wake of readyWaiters) wake();
    await prune(new Set(present.files));
    const msn = source.lastSequence + 1;
    // Reacquire through paced plain reads after a refused or ineffective wait.
    if (playlist.canBlockWhole && safeIndex(msn) &&
        (lastRequestedReload?.prefix !== source.prefix || lastRequestedReload?.msn !== msn)) {
      nextReload = { prefix: source.prefix, msn, targetDuration: source.targetDuration };
    }
  }

  const worker = (async () => {
    while (!signal.aborted) {
      try { await publish(); } catch { if (!signal.aborted) { status = "publication-error"; sourceValidated = false; } }
      if (!signal.aborted && !nextReload) await pause(publicationIntervalMs, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  })();

  return {
    mediaDir: root, manifest,
    hasFreshPublication,
    failure: worker.then(() => new Error("Sapflow publication stopped."), () => new Error("Sapflow publication failed.")),
    metrics() {
      return { v: 1, source: "sapflow", hls: { state: status }, forward: { state: "disabled" }, publications,
        lastPublishedAt, cachedBytes, cachedAssets: cached.size };
    },
    async ready({ timeoutMs = 120_000, allowHeldPublication = false } = {}) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw new Error("Invalid broadcast startup timeout.");
      if (typeof allowHeldPublication !== "boolean") throw new Error("Invalid held-publication policy.");
      const hasPublication = () => hasFreshPublication() || (allowHeldPublication && present && master);
      if (signal.aborted) throw new Error("Sapflow broadcast pipeline stopped.");
      if (hasPublication()) return;
      const startedAt = performance.now();
      await new Promise((resolve, reject) => {
        let timer;
        function finish(error) {
          readyWaiters.delete(wake);
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        }
        function wake() {
          if (signal.aborted) finish(new Error("Sapflow broadcast pipeline stopped."));
          else if (hasPublication()) finish();
        }
        function waitForDeadline() {
          const remaining = timeoutMs - (performance.now() - startedAt);
          if (remaining <= 0) finish(new Error("Sapflow did not publish playable media before the startup deadline."));
          else timer = setTimeout(waitForDeadline, Math.min(remaining, MAX_TIMER_DELAY_MS));
        }
        readyWaiters.add(wake);
        if (timeoutMs) waitForDeadline();
      });
    },
    close() {
      if (closing) return closing;
      abort.abort();
      for (const wake of readyWaiters) wake();
      closing = worker.finally(() => { status = "stopped"; lease.close(); });
      return closing;
    },
  };
}
