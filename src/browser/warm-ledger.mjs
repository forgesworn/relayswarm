// The warm-ahead engine's ledger: which fragments are cached or have a job,
// the bytes each holds or reserves, the active and promoted jobs, the
// authority pins and the limits that decide admission. Plain data keyed by
// fragment key and numeric job ID: no payload, loader, timer, promise or host
// call. warm-ahead.mjs keeps those beside it, and keeps the order of every
// host call, and asks this for each accounting decision. This is the
// reference the job lifecycle's port to the Rust core will be checked against.

export const MAX_BYTES = 24 * 1024 * 1024;
export const MAX_OBJECTS = 3;
export const MAX_STARTUP_OBJECTS = 4;
export const DEADLINE_MS = 8_000;
export const STARTUP_DEADLINE_MS = 12_000;
export const STARTUP_POLL_MS = 100;

/** A signed size that may be fetched: a safe integer from 1 byte to MAX_BYTES. */
export const validPermitSize = (size) => Number.isSafeInteger(size) && size >= 1 && size <= MAX_BYTES;

/** Twelve seconds from `at`, or the parent load deadline when that is shorter (a positive finite ms). */
export const startupDeadline = (at, parentMs) =>
  at + Math.min(STARTUP_DEADLINE_MS, Number.isFinite(parentMs) && parentMs > 0 ? parentMs : STARTUP_DEADLINE_MS);

/**
 * `startupMaxBytes` is the startup reservoir's byte allowance. `buffering`,
 * where a method takes it, says whether the startup reservoir is buffering:
 * it selects the startup limits.
 */
export function createWarmLedger(startupMaxBytes) {
  // Insertion order matters: eviction takes the oldest cached fragment and
  // cancellation walks jobs in the order they started.
  const cache = new Map(); // fragment key -> { bytes, permitKey }
  const jobs = new Map(); // fragment key -> job ID
  const rows = new Map(); // job ID -> { key, reserved, cancelled, validating, aborted, revision }
  const promoted = new Set(); // job IDs, in promotion order
  const pins = new Map(); // permit key -> count
  let nextId = 1, active = null, cacheBytes = 0, startupReserved = 0, closed = false, generation = 0;
  // The latest genuine demand: payload-free metadata, the owning load and any rolling plan.
  let demand = null, demandId = null, nextDemandId = 1;
  // The future queue as item IDs, in order. Its epoch is its identity: every
  // replacement is a new queue, while shift, unshift, push and an index write
  // change the same queue. A JavaScript array, so an index write past the end
  // leaves holes as the engine's array did.
  const queue = [];
  let queueEpoch = 0, nextItemId = 1;
  // The current rendition's scope, and the wrapped loaders with an origin load in flight, in start order.
  let scope = null;
  const loads = new Set();

  const owns = (id) => rows.has(id) && jobs.get(rows.get(id).key) === id;
  const futureReserved = () => [...jobs.values()].reduce((sum, id) => sum + rows.get(id).reserved, 0);
  const reserved = () => startupReserved + futureReserved();
  const live = (id) => owns(id) && !rows.get(id).cancelled;
  // A job the ledger no longer holds either finished after its run, when
  // nothing asks, or was cancelled first, and cancelling aborts it.
  const aborted = (id) => rows.get(id)?.aborted ?? true;
  const byteLimit = (buffering) => buffering ? startupMaxBytes : MAX_BYTES;

  return {
    get closed() { return closed; },
    /** Closes the engine for good. No job is current afterwards. */
    close() { closed = true; },
    get generation() { return generation; },
    /** A clear: work started before it stops being current. */
    advanceGeneration() { generation++; },

    /** The latest genuine demand record, or null. */
    get demand() { return demand; },
    /** Its identity: fresh on every set and null without a demand, so clearing an absent demand changes nothing. */
    get demandId() { return demandId; },
    setDemand(record) { demand = record; demandId = nextDemandId++; },
    clearDemand() { demand = null; demandId = null; },
    /** Attaches the startup plan to the current demand; the demand keeps its identity. */
    setRolling(plan) { demand.rolling = plan; },

    get scope() { return scope; },
    set scope(value) { scope = value; },
    /** A wrapped loader's origin load starts; a loader already loading stays once. */
    startLoad(id) { loads.add(id); },
    endLoad(id) { loads.delete(id); },
    get loadCount() { return loads.size; },
    /** Loader IDs with an origin load in flight, in start order, as a copy. */
    loadIds: () => [...loads],

    get queueLength() { return queue.length; },
    get queueHead() { return queue[0]; },
    get queueEpoch() { return queueEpoch; },
    /** The queued item IDs in order, as a copy (holes kept). */
    queueIds: () => queue.slice(),
    /** A new queue of `count` new items, even when empty; returns their IDs. */
    replaceQueue(count) {
      queue.length = 0;
      for (let i = 0; i < count; i++) queue.push(nextItemId++);
      queueEpoch++;
      return queue.slice();
    },
    /** A new queue of only the items in `kept`, which keep their IDs and order; returns the dropped IDs. */
    retainQueue(kept) {
      const dropped = queue.filter(id => !kept.has(id)), survivors = queue.filter(id => kept.has(id));
      queue.length = 0; queue.push(...survivors);
      queueEpoch++;
      return dropped;
    },
    pushQueue() { const id = nextItemId++; queue.push(id); return id; },
    unshiftQueue() { const id = nextItemId++; queue.unshift(id); return id; },
    shiftQueue: () => queue.shift(),
    /** A new item in place of whatever was at `index`; returns `{ removed, id }`. */
    replaceQueueAt(index) { const removed = queue[index], id = nextItemId++; queue[index] = id; return { removed, id }; },

    get cacheBytes() { return cacheBytes; },
    get cacheSize() { return cache.size; },
    cached: (key) => cache.has(key),
    /** Cached fragment keys, oldest first; a live iterator, safe to drop from while walking. */
    cacheKeys: () => cache.keys(),
    oldestCached: () => cache.keys().next().value,
    addCached(key, bytes, permitKey) { cache.set(key, { bytes, permitKey }); cacheBytes += bytes; },
    /** `bytes` is the body's length now, which the engine reads when it drops it. */
    dropCached(key, bytes) {
      if (!cache.has(key)) return false;
      cacheBytes -= bytes; cache.delete(key);
      return true;
    },

    get jobCount() { return jobs.size; },
    jobFor: (key) => jobs.get(key),
    /** Job IDs in the order they started. */
    jobIds: () => [...jobs.values()],
    /** Starts a job for `key` and makes it the active one; returns its ID. */
    startJob(key) {
      const id = nextId++;
      jobs.set(key, id); rows.set(id, { key, reserved: 0, cancelled: false, validating: false, aborted: false, revision: generation });
      active = id;
      return id;
    },
    owns,
    live,
    /** The generation the job started in. */
    revision: (id) => rows.get(id)?.revision,
    /** Marks the job's work aborted: it was cancelled, or its body outgrew its permit. */
    abort(id) { const row = rows.get(id); if (row) row.aborted = true; },
    aborted,
    /** Whether the job's work may go on: not aborted, not closed, started in this generation and still live. */
    jobCurrent: (id) => !aborted(id) && !closed && rows.get(id)?.revision === generation && live(id),
    /** Ends an owned job: it leaves the active slot, the promoted set and its reservation. False if not owned. */
    finish(id) {
      if (!owns(id)) return false;
      jobs.delete(rows.get(id).key); rows.delete(id); promoted.delete(id);
      if (active === id) active = null;
      return true;
    },
    /** Marks a live job cancelled. False if it was not live. */
    cancel(id) {
      if (!owns(id) || rows.get(id).cancelled) return false;
      rows.get(id).cancelled = true;
      return true;
    },
    /** An awaited validator may still own the job's body; a cancelled job keeps its slot until it settles. */
    validating: (id) => rows.get(id)?.validating === true,
    setValidating(id, validating) { const row = rows.get(id); if (row) row.validating = validating; },
    setReserved(id, bytes) { const row = rows.get(id); if (row) row.reserved = bytes; },

    get active() { return active; },
    /** Moves the active job to the promoted set (a genuine load now waits on it). */
    promote(id) { if (active === id) active = null; promoted.add(id); },
    isPromoted: (id) => promoted.has(id),
    get promotedCount() { return promoted.size; },
    /** Promoted job IDs in promotion order; a live iterator, as the engine walks it across host calls. */
    promotedIds: () => promoted.values(),

    // The pump's guards over ledger state. Its host calls (allowed(), the
    // headroom budget) and the startup conditions stay between them in the shell.
    /** Before the pump's first allowed(): closed, or a job is active. */
    pumpBusy: () => closed || active !== null,
    /** After it: nothing queued, or more than one genuine origin load or promoted job contends. */
    pumpStarved: () => !queue.length || loads.size + promoted.size > 1,
    /** After headroom and the second allowed(): anything that makes the admission captured at `revision` and `demand` stale. */
    admissionStale: (revision, demand) => closed || active !== null || revision !== generation || demand !== demandId || !queue.length,
    /** After a timed item's re-parse: the same without the queue length, and with the queue's identity. */
    reparseStale: (revision, demand, epoch) => closed || active !== null || revision !== generation || demand !== demandId || epoch !== queueEpoch,
    /** Promoted headroom, inside its loop and at its end: closed, a clear or a new demand. */
    headroomStale: (revision, demand) => closed || revision !== generation || demand !== demandId,

    get startupReserved() { return startupReserved; },
    set startupReserved(bytes) { startupReserved = bytes; },
    reserved,
    byteLimit,
    objectLimit: (buffering) => buffering ? MAX_STARTUP_OBJECTS : MAX_OBJECTS,
    /** Whether `size` more bytes fit both the future cap and the current byte limit. */
    bytesFit: (size, buffering) => cacheBytes + futureReserved() + size <= MAX_BYTES &&
      cacheBytes + reserved() + size <= byteLimit(buffering),
    /** Distinct fragments held: cached, with a job, or `ownKey` (the startup's own fragment) when not null. */
    tracked: (ownKey) => new Set([...cache.keys(), ...jobs.keys(), ...(ownKey !== null ? [ownKey] : [])]).size,

    pin(permitKey) { pins.set(permitKey, (pins.get(permitKey) ?? 0) + 1); },
    unpin(permitKey) {
      const count = (pins.get(permitKey) ?? 0) - 1;
      if (count > 0) pins.set(permitKey, count); else pins.delete(permitKey);
    },
    pinned: (permitKey) => pins.has(permitKey),
  };
}
