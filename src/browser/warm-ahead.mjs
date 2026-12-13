// Optional, bounded work for the same visible player's next parsed fragments.
// A bounded poll exists only while the first genuine startup terminal waits;
// no media clock, playback command, background holder or alternate rendition
// is created here. The supplied loader remains the SDK's loader.
import * as startupReference from './startup-policy.mjs';
import { DEADLINE_MS, MAX_BYTES, MAX_OBJECTS, MAX_STARTUP_OBJECTS, STARTUP_DEADLINE_MS, STARTUP_POLL_MS, createWarmLedger,
  startupDeadline, validPermitSize } from './warm-ledger.mjs';

export const WARM_AHEAD = Symbol('relayswarm-warm-ahead');
const validInterval = item => {
  const { start, duration } = item?.context?.frag ?? {};
  return Number.isFinite(start) && start >= 0 && Number.isFinite(duration) && duration > 0 && Number.isFinite(start + duration);
};
const inside = (item, time) => validInterval(item) && item.context.frag.start <= time && time < item.context.frag.start + item.context.frag.duration;
// Allow bounded floating-point roundoff when Hls refreshes parsed geometry.
const sameTime = (a, b) => a === b || Math.abs(a - b) <= Math.min(1e-9,
  32 * Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b)));
const samePosition = (a, b) => a?.key === b?.key && a?.scope === b?.scope && validInterval(a) && validInterval(b) &&
  sameTime(a.context.frag.start, b.context.frag.start) && sameTime(a.context.frag.duration, b.context.frag.duration);
const futureServiceTime = (stats, size, entry, success) => {
  try {
    const { start, end } = stats.loading;
    return stats.aborted !== true && stats.loaded === size &&
      [entry, success, start, end].every(Number.isFinite) && entry >= 0 &&
      entry <= start && start < end && end <= success ? end - start : null;
  } catch { return null; }
};
// Same-origin source service evidence for size-aware startup admission: one
// complete, unaborted HTTP body whose first byte arrived strictly after the
// request started and strictly before it ended. Peer-delivered bytes, cached
// same-instant replies, partial or redirected different-origin responses and
// mutated stats prove no source capacity and yield null. The result is a
// frozen scalar snapshot taken before any loader reuse can mutate stats.
const sourceServiceProfile = (stats, size, entry, success, response, context, peerBytes = 0) => {
  try {
    const { start, first, end } = stats.loading;
    if (peerBytes !== 0 || response?.code !== 200 || typeof response.url !== 'string') return null;
    const origin = new URL(context.url).origin;
    if (new URL(response.url).origin !== origin || stats.aborted === true || stats.loaded !== size ||
        !Number.isSafeInteger(size) || size < 1 ||
        ![entry, success, start, first, end].every(value => Number.isFinite(value) && value > 0) ||
        entry > start || start >= first || first >= end || end > success) return null;
    return Object.freeze({ size, origin, ttfbMs: first - start, bodyMs: end - first });
  } catch { return null; }
};

export function warmContext(context) {
  try {
    const frag = context?.frag;
    if (!frag || frag.sn === 'initSegment' || !Number.isSafeInteger(frag.sn) || frag.sn < 0 ||
        context.part || frag.gap ||
        [context.rangeStart, context.rangeEnd, frag.byteRangeStartOffset, frag.byteRangeEndOffset].some(value => value !== undefined && value !== 0) ||
        frag.type !== 'main' || !Number.isSafeInteger(frag.level) || frag.level < 0 ||
        !Number.isSafeInteger(frag.cc ?? 0) || (frag.decryptdata?.method && frag.decryptdata.method !== 'NONE')) return null;
    const url = new URL(context.url ?? frag.url), baseurl = frag.baseurl ?? frag.base?.url;
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || typeof baseurl !== 'string') return null;
    const snapshot = { ...context, url: url.href, frag: { sn: frag.sn, cc: frag.cc ?? 0, type: frag.type, level: frag.level,
      url: url.href, baseurl, start: frag.start, duration: frag.duration,
      byteRangeStartOffset: frag.byteRangeStartOffset, byteRangeEndOffset: frag.byteRangeEndOffset }, part: null, responseType: 'arraybuffer' };
    return { context: snapshot, key: JSON.stringify([url.href, baseurl, frag.type, frag.level, frag.sn, frag.cc ?? 0,
      0, 0]), scope: JSON.stringify([baseurl, frag.type, frag.level]) };
  } catch { return null; }
}

export function createWarmAhead({ Loader, next, authorise, verify, reserve = () => true, onVerified, onReuse,
  reuseBudget = () => 0, allowed = () => true, prefetch = () => true, onLeaseYield = null, steady = true, startupTarget = null, startupCommit = null, startupMaxBytes = MAX_BYTES, startupPolicy = () => startupReference, startupRecovery = () => 2_000 }) {
  if (!Number.isSafeInteger(startupMaxBytes) || startupMaxBytes < MAX_BYTES || startupMaxBytes > 32 * 1024 * 1024 ||
      startupMaxBytes !== MAX_BYTES && typeof startupTarget !== 'function') throw new RangeError('Invalid startup byte budget');
  if (typeof startupPolicy !== 'function') throw new TypeError('Invalid startup policy');
  let config, loaderConfig, loadId = 0, loaderCount = 0;
  // The ledger decides membership, bytes, jobs and pins. Beside it, in lockstep, `cache` holds each
  // cached fragment's payload by key and `rows` each job's runtime (loader, timer, promise) by ID.
  const ledger = createWarmLedger(startupMaxBytes), cache = new Map(), rows = new Map(), reuseWaiters = new Set();
  // Wrapped loaders with an origin load in flight, by loader ID; the ledger keeps the IDs.
  const loading = new Map();
  // The ledger keeps the queue's order and identity; each item, with any host
  // context it carries, stays here under its item ID while it is queued.
  const queueItems = new Map();
  const queuedItems = () => ledger.queueIds().map(id => queueItems.get(id));
  const setQueue = items => {
    for (const id of ledger.queueIds()) queueItems.delete(id);
    ledger.replaceQueue(items.length).forEach((id, i) => queueItems.set(id, items[i]));
  };
  // A filter keeps the surviving items and their IDs but is still a new queue.
  const filterQueue = keep => {
    const kept = new Set(ledger.queueIds().filter(id => keep(queueItems.get(id))));
    for (const id of ledger.retainQueue(kept)) queueItems.delete(id);
  };
  const pushQueue = item => { queueItems.set(ledger.pushQueue(), item); };
  const unshiftQueue = item => { queueItems.set(ledger.unshiftQueue(), item); };
  const shiftQueue = () => { const id = ledger.shiftQueue(), item = queueItems.get(id); queueItems.delete(id); return item; };
  const setQueueAt = (index, item) => { const { removed, id } = ledger.replaceQueueAt(index); queueItems.delete(removed); queueItems.set(id, item); };
  // Payload-free routes for at most the current parsed next two futures.
  const declined = new Map();
  // prefetch() answers true (proceed), false (yield) or 'lease' (yield to a
  // live lease; the host counts it, and its declined row if that lapses).
  const noteLeaseYield = kind => { try { onLeaseYield?.(kind); } catch {} };
  const expireDeclined = () => {
    for (const [key, row] of declined) if (performance.now() >= row.deadline) {
      declined.delete(key);
      if (row.lease) noteLeaseYield('lapsed');
    }
  };
  const startup = { enabled: typeof startupTarget === 'function', state: startupTarget ? 'idle' : 'off', reason: null,
    owner: null, terminal: null, own: null, permit: null, response: null, verified: false,
    controller: null, timer: null, poll: null, plan: [], cursor: null, frozenStart: null, hopAvailable: true, checking: false, targetTime: null, verifiedStart: null, verifiedEnd: null,
    requiredHeadroomMs: null, planningServiceMs: null, sourceProfile: null, firstProfile: null, admissionWaiting: false,
    released: 0, releaseBasis: null, releases: { headroom: 0, capacity: 0, lateWindow: 0 },
    failures: 0, cancellations: 0, commitStarted: false, commitCompleted: false };
  // A measured source profile projects only same-origin candidates.
  const sourceProfileFor = (context, profile = startup.sourceProfile) => {
    try { return profile !== null && new URL(context.url).origin === profile.origin; }
    catch { return false; }
  };
  const clearSourceProfile = () => { startup.sourceProfile = null; startup.firstProfile = null; startup.admissionWaiting = false; };
  const counters = { started: 0, verified: 0, rejected: 0, cancelled: 0, coalesced: 0, promotions: 0, localReuseBytes: 0,
    verifiedBytes: 0, verifiedPeerBytes: 0, consumedPeerBytes: 0, get cacheBytes() { return ledger.cacheBytes; }, highWaterBytes: 0, sourceYielded: 0, haveReconsidered: 0 };
  const buffering = () => startup.state === 'buffering';
  const reserved = () => ledger.reserved();
  const byteLimit = () => ledger.byteLimit(buffering());
  const bytesFit = size => ledger.bytesFit(size, buffering());
  const tracked = () => ledger.tracked(startup.owner ? startup.own.key : null);
  const objectLimit = () => ledger.objectLimit(buffering());
  const live = row => ledger.live(row.id);
  const jobRows = () => ledger.jobIds().map(id => rows.get(id));
  const drop = key => { const row = cache.get(key); if (row) { ledger.dropCached(key, row.data.byteLength); cache.delete(key); } };
  const finishJob = (row, result) => {
    if (!ledger.finish(row.id)) return;
    rows.delete(row.id); row.finish(result);
    if (startup.checking) startup.recheck = true;
    void checkStartup();
    queueMicrotask(pump);
  };
  const cancelJob = row => {
    if (!ledger.cancel(row.id)) return;
    counters.cancelled++; row.cancel();
    // An awaited validator may still own its body. Do not lend that slot or
    // reservation to replacement work until the actual await settles.
    if (!ledger.validating(row.id)) finishJob(row, null);
  };
  const clear = () => {
    if (startup.state === 'idle' || startup.state === 'buffering') endStartup('cancelled', 'cleared', !ledger.closed);
    startup.planningServiceMs = null; clearSourceProfile();
    ledger.advanceGeneration(); setQueue([]); ledger.clearDemand(); expireDeclined(); declined.clear();
    for (const row of jobRows()) cancelJob(row);
    for (const key of ledger.cacheKeys()) drop(key);
    for (const resume of [...reuseWaiters]) resume(true);
  };
  const promotedHeadroom = () => {
    const revision = ledger.generation, latestId = ledger.demandId;
    for (const id of ledger.promotedIds()) {
      const row = rows.get(id);
      if (!live(row)) continue;
      const genuine = row.genuine();
      try { if (!genuine || !(reuseBudget(genuine.context) > 0)) return false; }
      catch { return false; }
      if (ledger.headroomStale(revision, latestId) || !live(row)) return false;
    }
    return !ledger.headroomStale(revision, latestId);
  };
  const pump = () => {
    expireDeclined();
    if (ledger.pumpBusy() || !allowed() || ledger.pumpStarved() ||
        (!steady && startup.state !== 'buffering') || (startup.state === 'buffering' && (!startup.permit || !startup.verified || startup.checking))) return;
    const pumpRevision = ledger.generation, latestId = ledger.demandId;
    if (!promotedHeadroom() || !allowed() || ledger.admissionStale(pumpRevision, latestId)) return;
    // 'authorise' admits a candidate whose size-aware decision follows its
    // fresh permit; true admits it outright under the existing rules.
    const admission = startup.state === 'buffering' ? prepareStartupAdmission() : true;
    if (!admission) return;
    // A pending bootstrap may replace obsolete future rows, but cannot evict
    // current coverage (or an authority pin) simply to admit another object.
    if (startup.state === 'buffering' && tracked() >= objectLimit()) return;
    let item = shiftQueue();
    if (ledger.cached(item.key) || ledger.jobFor(item.key) !== undefined) { queueMicrotask(pump); return; }
    const deadline = item.deadline ?? performance.now() + DEADLINE_MS;
    if (performance.now() >= deadline) { queueMicrotask(pump); return; }
    if (item.deadline !== undefined) {
      const revision = ledger.generation, latest = ledger.demand, reparseId = ledger.demandId, reparseEpoch = ledger.queueEpoch;
      let current;
      try {
        // A held startup candidate returns through its plan parent's fresh
        // parsed metadata, never through its payload-free queue snapshot.
        const planned = item.held === true && startup.state === 'buffering' && startupFutureCurrent(item)
          ? startup.plan.find(future => samePosition(future.identity, item)) : null;
        current = planned ? parsedNext(planned.parent).find(future => samePosition(future, item))
          : latest && parsedNext(latest.own).find(future => samePosition(future, item));
      } catch {}
      if (ledger.reparseStale(revision, reparseId, reparseEpoch)) return;
      if (!current || performance.now() >= deadline) { queueMicrotask(pump); return; }
      item = { ...current, deadline, ...(item.reconsidered ? { reconsidered: true, objectKey: item.objectKey } : {}) };
    }
    while (tracked() >= MAX_OBJECTS && ledger.cacheSize && startup.state !== 'buffering') drop(ledger.oldestCached());
    if (tracked() >= objectLimit()) return;
    const controller = new AbortController(), cfg = config, policy = loaderConfig;
    const workContext = item.context, workFragment = workContext.frag, workIdentity = metadataOnly(item);
    let loader, timer, finish, permit;
    const row = { ...item, deadline, waiters: new Set(), genuineAt: null, dispatched: false, projection: admission === 'authorise',
      promise: new Promise(resolve => { finish = resolve; }),
      noteDemand(at) {
        row.genuineAt ??= at;
        item.context[WARM_AHEAD]?.onGenuine?.();
      },
      genuine() {
        if (!live(row)) return null;
        const waiter = [...row.waiters].find(loader => loader.pendingTerminal && warmContext(loader.context)?.key === row.key);
        return waiter && row.genuineAt !== null ? { at: row.genuineAt, context: waiter.context } : null;
      },
      promote() { clearTimeout(timer); },
      finish: result => finish(result), cancel() {
        ledger.abort(row.id); controller.abort(); clearTimeout(timer); try { loader?.abort(); loader?.destroy(); } catch {}
      } };
    const reconsiderCurrent = () => {
      if (!item.reconsidered) return true;
      try { if (!allowed()) return false; } catch { return false; }
      if (permit && permit.key !== item.objectKey) return false;
      let parsed = false;
      if (!row.genuine()) {
        try { parsed = parsedNext(ledger.demand?.own).some(future => samePosition(future, workIdentity)); } catch { return false; }
      }
      let supply = true;
      // The retained key only routes HAVE. Never present routing metadata as
      // a permit: supply checks receive the actual fresh authorisation result.
      if (permit && !row.genuine()) { try { supply = prefetch(workContext, permit, true) === true; } catch { supply = false; } }
      try { if (!allowed()) return false; } catch { return false; }
      const genuine = row.genuine();
      const planned = genuine ? samePosition(warmContext(genuine.context), workIdentity) : supply && parsed && ledger.demandId === latestId;
      return ledger.jobCurrent(row.id) &&
        planned && ledger.scope === workIdentity.scope &&
        item.context === workContext && workContext.frag === workFragment &&
        workContext.url === workIdentity.context.url && workFragment.url === workIdentity.context.frag.url &&
        samePosition(warmContext(workContext), workIdentity) && (performance.now() < deadline || genuine);
    };
    row.id = ledger.startJob(row.key); rows.set(row.id, row);
    timer = setTimeout(() => cancelJob(row), Math.max(0, deadline - performance.now()));
    const deferSpeculation = () => {
      if (row.genuine()) return false;
      const room = promotedHeadroom();
      if (!allowed() || !ledger.jobCurrent(row.id)) return true;
      if (row.genuine() || room) return false;
      // Only metadata returns to the current parsed plan; no body, permit or
      // validator escapes its owner, and re-admission cannot renew eight seconds.
      const latest = ledger.demand, deferId = ledger.demandId, wanted = latest?.upcoming.some(future => samePosition(future, item));
      const deferred = wanted && performance.now() < deadline ? { ...metadataOnly(item), deadline,
        ...(item.reconsidered ? { reconsidered: true, objectKey: item.objectKey } : {}) } : null;
      const deferEpoch = ledger.queueEpoch, index = queuedItems().findIndex(future => samePosition(future, item));
      const genuine = row.genuine();
      if (!ledger.jobCurrent(row.id)) return true;
      if (genuine) return false;
      if (deferId !== ledger.demandId || deferEpoch !== ledger.queueEpoch) return true;
      ledger.setReserved(row.id, 0);
      if (deferred) {
        if (index < 0) unshiftQueue(deferred); else setQueueAt(index, deferred);
      }
      return true;
    };
    void (async () => {
      try {
        if (!reconsiderCurrent()) return null;
        ledger.setValidating(row.id, true);
        try { permit = await authorise(item.context, controller.signal); }
        finally { ledger.setValidating(row.id, false); }
        if (!ledger.jobCurrent(row.id) || !allowed() || !reconsiderCurrent()) return null;
        if (!permit || !validPermitSize(permit.size)) { counters.rejected++; return null; }
        if (row.projection && startup.state === 'buffering' && !row.genuine()) {
          // Size-aware startup admission: only this fresh permit carries the
          // candidate's signed size. A skipped or held candidate ends here
          // without a body, reservation or renewed deadline.
          if (projectAuthorisedStartup(item, permit, workIdentity, deadline) !== 'admit') return null;
          if (!ledger.jobCurrent(row.id) || !allowed() || !reconsiderCurrent()) return null;
        }
        if (deferSpeculation()) return null;
        // Only optional steady work may yield to another contributor. Startup
        // coverage and genuine work retain their existing source path and
        // deadline.
        if ((startup.state === 'off' || startup.state === 'ready') && !row.genuine()) {
          let proceed = false, yielded = false, lease = false;
          try {
            const decision = prefetch(item.context, permit, item.reconsidered === true);
            proceed = decision === true; lease = decision === 'lease'; yielded = decision === false || lease;
          } catch {}
          if (!ledger.jobCurrent(row.id) || !allowed() || !reconsiderCurrent()) return null;
          if (!row.genuine() && !proceed) {
            if (yielded) counters.sourceYielded++;
            if (yielded && lease) noteLeaseYield('yielded');
            // A reconsideration is one-shot, including a fresh supply refusal.
            if (yielded && !item.reconsidered && typeof permit.key === 'string' && permit.key.length > 0 && permit.key.length <= 512 &&
                performance.now() < deadline && ledger.demand?.upcoming.some(future => samePosition(future, workIdentity))) {
              expireDeclined();
              if (declined.size < 2 && !declined.has(item.key)) {
                const metadata = metadataOnly(item);
                if (ledger.jobCurrent(row.id) &&
                    performance.now() < deadline && samePosition(metadata, workIdentity))
                  declined.set(item.key, { item: metadata, objectKey: permit.key, deadline, lease });
              }
            }
            return null;
          }
        }
        while (!bytesFit(permit.size) && ledger.cacheSize && startup.state !== 'buffering') drop(ledger.oldestCached());
        if (!bytesFit(permit.size)) { counters.rejected++; return null; }
        ledger.setReserved(row.id, permit.size);
        if (!reserve(reserved())) { ledger.setReserved(row.id, 0); counters.rejected++; return null; }
        if (!ledger.jobCurrent(row.id) || !reconsiderCurrent()) return null;
        if (deferSpeculation()) return null;
        if (!ledger.jobCurrent(row.id) || !reconsiderCurrent()) return null;
        // Freeze only an admitted, reserved future, never a skipped metadata
        // candidate or a request refused by the object/byte budget.
        if (startup.state === 'buffering') {
          if (!startupCurrent()) return null;
          if (startup.frozenStart === null && item.context.frag.start > startup.targetTime)
            startup.frozenStart = item.context.frag.start;
        }
        counters.highWaterBytes = Math.max(counters.highWaterBytes, counters.cacheBytes + reserved());
        const warm = item.context[WARM_AHEAD] = { peerBytes: 0, genuine: () => row.genuine(),
          ...(steady && startup.state !== 'buffering' ? { work: () => {
            try {
              if (!allowed()) return null;
              const current = warmContext(workContext), genuine = row.genuine();
              const identityCurrent = item.context === workContext && workContext.frag === workFragment &&
                workContext.url === workIdentity.context.url && workFragment.url === workIdentity.context.frag.url &&
                samePosition(current, workIdentity);
              if (!identityCurrent || !ledger.jobCurrent(row.id) ||
                  ledger.scope !== workIdentity.scope || !genuine && performance.now() >= deadline) return null;
              return { context: workContext, enteredAt: deadline - DEADLINE_MS, deadline, signal: controller.signal, genuine,
                ...(row.reconsidered ? { reconsidered: true } : {}) };
            } catch { return null; }
          } } : {}),
          startupDependency: () => {
            if (!startupCurrent() || !live(row) || !allowed() || !startupFutureCurrent(item)) return null;
            try {
              if (readStartupTarget() === null || !startupCurrent()) return null;
              return { at: startup.entryAt, deadline: startup.deadline, signal: startup.controller.signal, context: item.context };
            } catch { return null; }
          } };
        if (row.reconsidered) warm.abandon = () => {
          if (!live(row) || row.genuine()) return false;
          // Retire before loader.abort can synchronously reenter a genuine load.
          cancelJob(row); return true;
        };
        loader = new Loader(cfg);
        if (!ledger.jobCurrent(row.id) || !reconsiderCurrent()) return null;
        row.dispatched = true;
        counters.started++;
        const requestEntry = performance.now();
        const response = await new Promise(resolve => loader.load(item.context, policy, {
          // Keep only an elapsed scalar before destroy/reuse can mutate stats.
          // It becomes planning evidence only after this whole future verifies.
          onSuccess: (response, stats, _context, details) => resolve({ response, stats, details,
            serviceMs: futureServiceTime(stats, permit.size, requestEntry, performance.now()),
            sourceProfile: sourceServiceProfile(stats, permit.size, requestEntry, performance.now(), response, item.context, warm.peerBytes) }),
          onError: (...args) => resolve({ failure: { name: 'onError', args, stats: loader.stats } }),
          onTimeout: (...args) => resolve({ failure: { name: 'onTimeout', args, stats: loader.stats } }),
          onAbort: (...args) => resolve({ failure: { name: 'onAbort', args, stats: loader.stats } }),
          onProgress: stats => { if (stats?.loaded > permit.size) { ledger.abort(row.id); controller.abort(); try { loader.abort(); } catch {} resolve(null); } },
        }));
        if (response?.failure) {
          if (!ledger.jobCurrent(row.id)) return null;
          counters.rejected++; return response;
        }
        if (!response || !ledger.jobCurrent(row.id)) return null;
        let valid;
        ledger.setValidating(row.id, true);
        try { valid = await verify(permit, response.response.data, item.context, controller.signal); }
        finally { ledger.setValidating(row.id, false); }
        if (!valid) { counters.rejected++; return null; }
        if (!ledger.jobCurrent(row.id)) return null;
        const data = response.response.data;
        if (data.byteLength !== permit.size) { counters.rejected++; return null; }
        ledger.setReserved(row.id, 0);
        if (onVerified?.(permit, data, item.context) === false) return null;
        const result = { ...response, context: item.context, scope: item.scope, data, permit, peerBytes: warm.peerBytes, accept: warm.accept };
        cache.set(item.key, result); ledger.addCached(item.key, data.byteLength, permit.key); counters.verified++;
        counters.verifiedBytes += data.byteLength; counters.verifiedPeerBytes += warm.peerBytes;
        if (startupCurrent() && live(row) && ledger.generation === ledger.revision(row.id) && item.scope === ledger.scope && startupFutureCurrent(item)) {
          startup.planningServiceMs = response.serviceMs;
          // The latest verified future also decides the size-aware profile: a
          // sample without valid same-origin source timing retires it, so
          // admission returns to the scalar rule rather than an older model.
          startup.sourceProfile = null;
          adoptSourceProfile(response.sourceProfile, permit, item.context);
        }
        return result;
      } catch { if (!ledger.aborted(row.id)) counters.rejected++; return null; }
      finally { clearTimeout(timer); try { loader?.destroy(); } catch {} }
    })().then(result => finishJob(row, result));
  };
  const noteDemand = (context, cfg, policy, owner) => {
    // A row already past its deadline lapsed; one cleared earlier is re-planned.
    ledger.clearDemand(); expireDeclined(); declined.clear();
    const own = warmContext(context);
    if (!own || ledger.closed) return null;
    if (ledger.scope !== own.scope) { if (ledger.scope !== null) clear(); ledger.scope = own.scope; }
    config = cfg; loaderConfig = policy;
    let upcoming = [];
    try { upcoming = next(context).map(warmContext).filter(Boolean).filter(item => item.scope === ledger.scope).slice(0, 2); }
    catch { /* Malformed future metadata cannot break the demanded load. */ }
    const keep = new Set([own.key, ...upcoming.map(item => item.key)]);
    for (const key of ledger.cacheKeys()) if (!keep.has(key)) drop(key);
    for (const row of jobRows()) if (!keep.has(row.key)) cancelJob(row);
    const previous = queuedItems();
    setQueue(upcoming.map(item => {
      const deferred = previous.find(previous => previous.deadline !== undefined && samePosition(previous, item));
      return deferred ? { ...item, deadline: deferred.deadline, ...(deferred.reconsidered ? { reconsidered: true, objectKey: deferred.objectKey } : {}) } : item;
    }));
    if (validInterval(own) && upcoming.every(validInterval))
      ledger.setDemand({ own: metadataOnly(own), upcoming: upcoming.map(metadataOnly), owner });
    return own;
  };
  const startupCurrent = () => {
    if (startup.state !== 'buffering' || ledger.closed || startup.revision !== ledger.generation ||
        startup.owner?.pendingTerminal !== startup.terminal || startup.terminal.settled) return false;
    let valid = false;
    try {
      valid = samePosition(warmContext(startup.terminal.context), startup.identity) &&
        samePosition(warmContext(startup.own.context), startup.identity) &&
        startup.terminal.context.url === startup.contextUrl && startup.terminal.context.frag.url === startup.fragUrl;
    } catch {}
    if (!valid) { endStartup('cancelled', 'context-changed'); return false; }
    return true;
  };
  const startupError = reason => ({ code: 0, text: 'RelaySwarm startup buffer unavailable', startupBufferReason: reason });
  const parsedNext = item => next(item.context).map(warmContext).filter(Boolean)
    .filter(future => future.scope === ledger.scope && validInterval(future)).slice(0, 2);
  const metadataOnly = item => {
    const { key, scope, context: { url, frag } } = warmContext(item.context);
    // warmContext preserves loader fields, including WARM_AHEAD closures. A
    // plan/cursor must never keep that runtime object, its response promise or
    // an arbitrary host reference after the corresponding cache row is gone.
    return { key, scope, context: { url, frag, part: null, responseType: 'arraybuffer' } };
  };
  const planFuture = (item, parent) => ({ ...metadataOnly(item), identity: metadataOnly(item), parent: metadataOnly(parent) });
  const plannedCurrent = item => {
    try {
      return samePosition(warmContext(item.context), item.identity) &&
        parsedNext(item.parent).some(future => samePosition(future, item.identity));
    } catch { return false; }
  };
  const startupFutureCurrent = item => {
    if (!startupCurrent() || ledger.demand?.owner !== startup.terminal.id) return false;
    const planned = startup.plan.find(future => samePosition(future.identity, item));
    return Boolean(planned && plannedCurrent(planned));
  };
  const endStartup = (state, reason, notify = true) => {
    if (!['idle', 'buffering'].includes(startup.state)) return;
    const owner = startup.owner, terminal = startup.terminal;
    startup.state = state; startup.reason = reason;
    if (state === 'failed') startup.failures++;
    if (state === 'cancelled') startup.cancellations++;
    clearTimeout(startup.timer); startup.timer = null; clearTimeout(startup.poll); startup.poll = null;
    startup.controller?.abort(); startup.releasePins?.();
    startup.owner = null; startup.terminal = null; startup.response = null; ledger.startupReserved = 0;
    setQueue([]); startup.plan = []; startup.cursor = null; startup.frozenStart = null; startup.planningServiceMs = null; clearSourceProfile();
    for (const row of jobRows()) cancelJob(row);
    for (const key of ledger.cacheKeys()) drop(key);
    if (!owner || !terminal || terminal.settled || owner.pendingTerminal !== terminal) return;
    // Retire before abort: the host loader may synchronously call onAbort.
    terminal.settled = true; owner.pendingTerminal = null; owner.token++; owner.stats.aborted = true;
    try { owner.inner.abort(); } catch {}
    if (!notify || ledger.closed) return;
    if (state === 'cancelled') terminal.callbacks.onAbort?.(owner.stats, terminal.context, null);
    else terminal.callbacks.onError?.(startupError(reason), terminal.context, null, owner.stats);
  };
  const readStartupTarget = () => {
    let value;
    try { value = startupTarget(); } catch { endStartup('failed', 'target-threw'); return null; }
    if (value === null) { endStartup('cancelled', 'target-unavailable'); return null; }
    if (!Number.isFinite(value) || value < 0) { endStartup('failed', 'invalid-target'); return null; }
    startup.targetTime = value; return value;
  };
  const readStartupRecovery = () => {
    let recovery;
    try { recovery = startupRecovery(startup.own.context); } catch {}
    if (!Number.isFinite(recovery) || recovery < 0) { endStartup('failed', 'invalid-recovery'); return null; }
    startup.requiredHeadroomMs = recovery; return recovery;
  };
  const rollStartup = (target, recovery) => {
    if (!startupCurrent() || startup.checking) return;
    if (startup.frozenStart !== null && target >= startup.frozenStart) startup.frozenStart = null;
    if (startup.plan.some(item => !plannedCurrent(item)) || startup.cursor && !plannedCurrent(startup.cursor))
      return endStartup('cancelled', 'context-changed');
    // Retain one metadata cursor when both futures pass behind the room clock.
    // Its parent is a single snapshot, not an ever-growing chain of old rows.
    while (startup.plan.length) {
      const item = startup.plan[0], row = cache.get(item.key), job = ledger.jobFor(item.key);
      // A job may still own a full response inside an awaited verifier. Keep
      // its slot/reservation until finishJob, even after its interval expires.
      if (item.context.frag.start + item.context.frag.duration > target || job !== undefined ||
          row && ledger.pinned(row.permit.key) ||
          ledger.loadIds().some(id => { const loader = loading.get(id); return loader.pendingTerminal && warmContext(loader.context)?.key === item.key; })) break;
      if (!row) { if (!startup.hopAvailable) return; startup.hopAvailable = false; }
      startup.cursor = item; startup.plan.shift();
      filterQueue(future => future.key !== item.key);
      if (!startupCurrent() || startup.checking) return;
      drop(item.key);
    }
    // Preserve a fully verified contiguous future prefix when the fourth
    // startup residency slot can extend it. The original held first body
    // still owns a slot even after its interval is behind the room target.
    let futureLimit = 2;
    if (startup.verified && startup.response && startup.plan.length === 2 && ledger.cacheSize === 2 &&
        ledger.active === null && !ledger.jobCount && !ledger.loadCount && !ledger.promotedCount &&
        startup.plan.every(item => ledger.cached(item.key) && !ledger.pinned(cache.get(item.key).permit.key))) {
      const covered = coverage(target);
      if (covered.end !== null && startup.plan.every(item => covered.rows.includes(cache.get(item.key))) &&
          startupPolicy().headroomShort(covered.end, target, recovery)) futureLimit = MAX_STARTUP_OBJECTS - 1;
      else if (covered.end === null) {
        // Fill a verified ahead window that the advancing target can reach
        // before the original deadline. This estimates admission only;
        // release still requires fresh coverage of the actual target.
        const [first, last] = startup.plan, begin = first.context.frag.start;
        const boundary = begin + first.context.frag.duration, end = last.context.frag.start + last.context.frag.duration;
        const remaining = startup.deadline - performance.now();
        if (startupPolicy().aheadWindowExtends({ begin, boundary, lastStart: last.context.frag.start, end, target, remainingMs: remaining, recovery }))
          futureLimit = MAX_STARTUP_OBJECTS - 1;
      }
    }
    // Without a usable contiguous prefix, preserve the original rolling
    // policy: free its first future once and wait for the new window start.
    const first = startup.plan[0];
    if (futureLimit === 2 && startup.verified && startup.response && startup.plan.length === 2 && ledger.cacheSize === 2 &&
        ledger.active === null && !ledger.jobCount && !ledger.loadCount && !ledger.promotedCount && inside(first, target) &&
        startup.plan.every(item => ledger.cached(item.key) && !ledger.pinned(cache.get(item.key).permit.key))) {
      const covered = coverage(target);
      if (covered.end !== null && startupPolicy().headroomShort(covered.end, target, recovery)) {
        startup.cursor = first; startup.plan.shift(); drop(first.key);
        startup.frozenStart = startup.plan[0].context.frag.start;
      }
    }
    while (startup.plan.length < futureLimit) {
      const last = startup.plan.at(-1);
      const parent = startup.cursor && (!last || startup.cursor.context.frag.start > last.context.frag.start)
        ? startup.cursor : last ?? startup.own;
      let item;
      try { item = parsedNext(parent)[0]; } catch { return endStartup('cancelled', 'context-changed'); }
      if (!item) return;
      const boundary = parent.context.frag.start + parent.context.frag.duration;
      if (Math.abs(item.context.frag.start - boundary) > 0.001 || item.key === startup.own.key ||
          startup.plan.some(future => future.key === item.key)) return endStartup('cancelled', 'context-changed');
      const planned = planFuture(item, parent);
      if (item.context.frag.start + item.context.frag.duration <= target) {
        // At most one unrequested obsolete hop per poll. Never download an old
        // fragment or scan an arbitrary horizon to chase a distant target.
        if (!startup.hopAvailable) return;
        startup.hopAvailable = false; startup.cursor = planned; return;
      }
      startup.plan.push(planned);
      // The loader can add markers to its own context. Keep that context
      // separate from the payload-free plan and its latest-demand snapshot.
      pushQueue(item);
    }
  };
  // Planning evidence only after verification: the body matched its signed
  // size and hash, and that same signed authority is still current now.
  const adoptSourceProfile = (profile, permit, context) => {
    if (!profile || !permit || profile.size !== permit.size || !startupCurrent()) return;
    let current = false;
    try { current = permit.current?.(context) === true; } catch {}
    if (current && startupCurrent()) startup.sourceProfile = profile;
  };
  // Keep the fourth-slot extension of two verified contiguous futures;
  // a service sample cannot turn their successor into a gap.
  const startupExtensionAdmits = (item, target) => {
    if (!startup.verified) return false;
    const covered = coverage(target);
    return startupPolicy().extensionAdmits(item.context.frag.start, covered.end, covered.rows.some(row => row.context === startup.own.context),
      covered.rows.filter(row => row.context !== startup.own.context).length);
  };
  // next() is host code; a changed live item must not be authorised or
  // loaded under the queued key, including on a later poll. Returns the
  // parsed successor wrapper, or null once the candidate is no longer valid.
  // `pending` is the queue head's item ID while the candidate still heads the
  // queue, or null once its authorisation took it out.
  const startupCandidateIdentity = (item, index, pending) => {
    const planned = startup.plan[index], context = item.context, fragment = context.frag;
    let successor;
    try { successor = parsedNext(item)[0] ?? null; }
    catch { if (startupCurrent()) endStartup('cancelled', 'context-changed'); return null; }
    if (!startupCurrent() || pending !== null && ledger.queueHead !== pending || startup.plan[index] !== planned) return null;
    if (item.context !== context || context.frag !== fragment || context.url !== planned.context.url ||
        fragment.url !== planned.context.frag.url || !samePosition(warmContext(context), planned.identity)) {
      endStartup('cancelled', 'context-changed'); return null;
    }
    return { successor };
  };
  // Shared bounded skip rule. A candidate ending within the target plus the
  // recovery and its service time cannot help, unless it is the last parsed
  // future reachable at normal room-clock speed before the remaining startup
  // lifetime. One metadata hop per poll; no recursion, no renewed deadline.
  const planStartupCandidate = (item, index, target, recovery, serviceMs, pending) => {
    if (startupPolicy().candidateClearsRecovery(item.context.frag.start, item.context.frag.duration, target, recovery, serviceMs)) return 'admit';
    const remaining = startup.deadline - performance.now();
    const planned = startup.plan[index];
    const identity = startupCandidateIdentity(item, index, pending);
    if (!identity) return 'stop';
    if (startupPolicy().candidateLastReachable(item.context.frag.start, target, remaining,
      identity.successor ? identity.successor.context.frag.start : null)) return 'admit';
    if (!startup.hopAvailable) return 'hold';
    startup.hopAvailable = false;
    startup.cursor = planned; startup.plan.splice(index, 1);
    // A pending candidate is the queue head; an authorised one left the queue
    // at admission, so only a re-queued hold could still carry its key.
    if (pending !== null) shiftQueue(); else filterQueue(future => future.key !== item.key);
    rollStartup(target, recovery);
    // Do not recurse through metadata. The existing bounded poll is the
    // only source of another skip allowance; no deadline is renewed.
    return 'skip';
  };
  const prepareStartupAdmission = () => {
    if (!startupCurrent() || startup.checking || startup.admissionWaiting) return false;
    const target = readStartupTarget(); if (target === null || !startupCurrent()) return false;
    const recovery = readStartupRecovery(); if (recovery === null || !startupCurrent()) return false;
    rollStartup(target, recovery);
    if (!startupCurrent() || startup.checking || !ledger.queueLength) return false;
    // Once a future window starts ahead of the real target, fill it without
    // chasing another projected horizon. Release still needs actual coverage.
    if (startup.frozenStart !== null && target < startup.frozenStart) return true;
    const headId = ledger.queueHead, item = queueItems.get(headId), index = startup.plan.findIndex(future => future.key === item.key);
    if (index < 0) { endStartup('cancelled', 'context-changed'); return false; }
    if (startupExtensionAdmits(item, target)) return true;
    // A measured same-origin profile projects this candidate's own signed
    // size, which only its fresh authorisation supplies. Confirm the parsed
    // identity before authority; the service decision follows the permit.
    if (sourceProfileFor(item.context)) return startupCandidateIdentity(item, index, headId) ? 'authorise' : false;
    return planStartupCandidate(item, index, target, recovery, startup.planningServiceMs ?? 0, headId) === 'admit';
  };
  // Size-aware admission after fresh authorisation. Frozen windows and
  // verified contiguous extensions admit as before; otherwise the shared
  // skip rule runs with the candidate's projected service in place of the
  // last scalar sample. A held candidate (no hop left this poll) returns to
  // the queue as metadata with its original deadline and waits for the next
  // poll; nothing here reserves bytes, loads or renews a deadline.
  const projectAuthorisedStartup = (item, permit, identity, deadline) => {
    if (!startupCurrent()) return 'stop';
    // A release check or pending commit ACK owns the target, plan and hop
    // (the poll pauses its target reads then, too). Return this candidate as
    // metadata without any host read; the post-check pump re-evaluates it.
    if (startup.checking) { unshiftQueue({ ...metadataOnly(item), deadline, held: true }); return 'hold'; }
    if (!startupFutureCurrent(item) || !samePosition(warmContext(item.context), identity)) {
      if (startupCurrent()) endStartup('cancelled', 'context-changed');
      return 'stop';
    }
    const index = startup.plan.findIndex(future => future.key === item.key);
    if (index < 0) { endStartup('cancelled', 'context-changed'); return 'stop'; }
    const target = readStartupTarget(); if (target === null || !startupCurrent()) return 'stop';
    const recovery = readStartupRecovery(); if (recovery === null || !startupCurrent()) return 'stop';
    if (startup.frozenStart !== null && target < startup.frozenStart) return 'admit';
    if (startupExtensionAdmits(item, target)) return 'admit';
    const profile = startup.sourceProfile;
    let service = startup.planningServiceMs ?? 0;
    if (sourceProfileFor(item.context, profile)) service = startupPolicy().projectedServiceMs(profile.ttfbMs, profile.bodyMs, permit.size, profile.size, service);
    const decision = planStartupCandidate(item, index, target, recovery, service, null);
    if (decision === 'hold' && startupCurrent()) {
      unshiftQueue({ ...metadataOnly(item), deadline, held: true });
      startup.admissionWaiting = true;
    }
    return decision;
  };
  const scheduleStartupPoll = () => {
    if (startup.poll !== null || !startupCurrent()) return;
    const remaining = startup.deadline - performance.now();
    if (remaining <= 0) return endStartup('failed', 'deadline');
    startup.poll = setTimeout(() => {
      startup.poll = null;
      if (!startupCurrent()) return;
      // The commit hook legitimately moves prepared -> publishing -> active.
      // Its original deadline/signal stay live; fresh checks follow its ACK.
      if (!startup.checking) {
        startup.hopAvailable = true; startup.admissionWaiting = false;
        const target = readStartupTarget();
        if (target === null || !startupCurrent()) return;
        if (!allowed()) return endStartup('cancelled', 'not-allowed');
        const recovery = readStartupRecovery(); if (recovery === null || !startupCurrent()) return;
        rollStartup(target, recovery);
        if (!startupCurrent()) return;
        void checkStartup(target); queueMicrotask(pump);
      }
      scheduleStartupPoll();
    }, Math.min(STARTUP_POLL_MS, remaining));
  };
  const coverage = (target, checkedRows = null) => {
    const first = startup.verified && startup.response ? [{ ...startup.own, permit: startup.permit }] : [];
    const rows = (checkedRows ?? [...first, ...cache.values()]).filter(row => row.scope === ledger.scope && validInterval(row));
    const { start, end, used } = startupPolicy().contiguousCoverage(rows.map(row => ({ start: row.context.frag.start, duration: row.context.frag.duration })), target);
    startup.verifiedStart = start; startup.verifiedEnd = end;
    return { start, end, rows: used.map(index => rows[index]) };
  };
  const startupHeadroomSufficient = (covered, target, recovery) => {
    if (covered.end === null) return null;
    const headroom = startupPolicy().headroomMs(covered.end, target);
    // Publishing starts an advancing room clock. Exact equality cannot survive
    // a positive ACK delay; keep it valid for no-hook and post-ACK handoffs.
    if (startupPolicy().headroomReleases(headroom, recovery, !startup.commitStarted && typeof startupCommit === 'function')) return 'headroom';
    // The two relaxations below never extend or bypass the deadline: release
    // still runs the full validate, hook and deliver sequence inside it.
    // The hook is one-shot and the room clock advances from acknowledgement, so
    // an unstarted hook needs headroom beyond all the time left: if the
    // acknowledgement lasts until the deadline, the target still sits inside
    // this coverage at the post-acknowledgement verdict. Without a hook the
    // verdict simply withholds and the next poll retries.
    if (!startup.commitStarted && typeof startupCommit === 'function' &&
        !startupPolicy().hookCanWait(headroom, startup.deadline - performance.now())) return null;
    // Capacity: every held future contributes to the contiguous coverage of the
    // fresh target, every residency slot is taken and no request is in flight, so
    // no slot can change until the target passes a row and waiting cannot add
    // headroom. A late joiner reaches this with three futures; the original
    // response then holds a slot without being part of the coverage.
    if (tracked() >= MAX_STARTUP_OBJECTS && ledger.jobCount === 0 && [...cache.values()].every(row => covered.rows.includes(row))) return 'capacity';
    // Late window: coverage includes the fresh target and the hold is within
    // its final lead of the deadline. The lead is clamped for parent windows
    // shorter than six seconds.
    if (startupPolicy().inLateWindow(performance.now(), startup.deadline, startup.entryAt)) return 'late-window';
    return null;
  };
  const startupCandidate = (target = undefined) => {
    if (!startupCurrent()) return null;
    if (target === undefined) target = readStartupTarget();
    if (target === null || !startupCurrent()) return;
    if (!allowed()) return endStartup('cancelled', 'not-allowed');
    let recovery;
    try { recovery = startupRecovery(startup.own.context); } catch {}
    if (!Number.isFinite(recovery) || recovery < 0) return endStartup('failed', 'invalid-recovery');
    startup.requiredHeadroomMs = recovery;
    const covered = coverage(target);
    const basis = startupHeadroomSufficient(covered, target, recovery);
    if (!basis) return;
    return { covered, recovery, basis };
  };
  const waitStartupCommit = signal => new Promise((resolve, reject) => {
    let settled = false;
    const finish = accepted => {
      if (settled) return;
      settled = true; signal.removeEventListener('abort', abort);
      if (accepted) resolve(); else reject(null);
    };
    const abort = () => finish(false);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return abort();
    try { Promise.resolve(startupCommit(Object.freeze({ signal }))).then(() => finish(true), () => finish(false)); }
    catch { finish(false); }
  });
  const checkStartup = async (target = undefined) => {
    if (!startupCurrent() || startup.checking || !startup.verified) return;
    const candidate = startupCandidate(target); if (!candidate) return;
    startup.checking = true;
    const owner = startup.owner, terminal = startup.terminal, revision = ledger.generation;
    const resident = new Map(), pinKeys = [];
    let pinned = true;
    const releasePins = () => {
      if (!pinned) return;
      pinned = false;
      for (const key of pinKeys) ledger.unpin(key);
      if (startup.releasePins === releasePins) startup.releasePins = null;
    };
    startup.releasePins = releasePins;
    const residentCurrent = () => {
      if ([...resident.values()].some(({ key, row, identity }) => cache.get(key) !== row ||
          !samePosition(warmContext(row.context), identity) || row.data.byteLength !== row.permit.size)) {
        endStartup('failed', 'coverage-evicted'); return false;
      }
      if ([...resident.values()].some(({ key, row }) => !startupFutureCurrent({ key, scope: row.scope, context: row.context }))) {
        endStartup('cancelled', 'context-changed'); return false;
      }
      return true;
    };
    const validate = async ({ covered }) => {
      for (const [key, row] of cache) if (covered.rows.includes(row) && !resident.has(row)) {
        resident.set(row, { key, row, identity: warmContext(row.context) });
        pinKeys.push(row.permit.key); ledger.pin(row.permit.key);
      }
      const checks = [{ context: startup.own.context, permit: startup.permit },
        ...covered.rows.filter(row => row.context !== startup.own.context)];
      const permits = await Promise.all(checks.map(row => authorise(row.context, startup.controller.signal)));
      // Return the final verdict, rather than running it inside this async
      // function: its caller's await is another microtask boundary. No such
      // boundary may separate current authority from the actual handoff.
      return () => {
        if (!startupCurrent() || ledger.generation !== revision) return;
        if (permits.some((permit, i) => !permit || permit.key !== checks[i].permit.key ||
            permit.size !== checks[i].permit.size || permit.sha256 !== checks[i].permit.sha256))
          return endStartup('failed', 'authority-changed');
        const fresh = readStartupTarget(); if (fresh === null || !startupCurrent()) return;
        if (!allowed()) return endStartup('cancelled', 'not-allowed');
        let recovery;
        try { recovery = startupRecovery(startup.own.context); } catch {}
        if (!Number.isFinite(recovery) || recovery < 0) return endStartup('failed', 'invalid-recovery');
        startup.requiredHeadroomMs = recovery;
        // A permission obtained early in the batch can expire or be revoked
        // while another row yields. Recheck its same signed authority now,
        // synchronously, with no new metadata request or renewed deadline.
        if (permits.some((permit, i) => typeof permit.current !== 'function' || permit.current(checks[i].context) !== true))
          return endStartup('failed', 'authority-changed');
        if (!startupCurrent()) return;
        if (performance.now() >= startup.deadline) return endStartup('failed', 'deadline');
        if (!residentCurrent()) return;
        const final = coverage(fresh, covered.rows);
        return startupHeadroomSufficient(final, fresh, recovery) || undefined;
      };
    };
    try {
      let current = await validate(candidate), basis = current();
      if (!basis) return;
      if (typeof startupCommit === 'function' && !startup.commitStarted) {
        startup.commitStarted = true;
        try { await waitStartupCommit(startup.controller.signal); }
        catch { if (startupCurrent()) endStartup('failed', 'commit-refused'); return; }
        if (!startupCurrent()) return;
        if (performance.now() >= startup.deadline) return endStartup('failed', 'deadline');
        startup.commitCompleted = true;
        if (!residentCurrent()) return;
        // ACK may establish a new clock target or retire this scope. Keep the
        // same held objects/pins and recheck all authority and geometry before
        // any player callback or consumed credit. Never invoke the hook again.
        const afterCommit = startupCandidate();
        if (!afterCommit) return;
        current = await validate(afterCommit); basis = current();
        if (!basis) return;
      }
      // Same pending play and same response/context/stats. Only now can the
      // first verified peer object become accepted-player contribution.
      const args = startup.response;
      const mark = terminal.context[WARM_AHEAD];
      onReuse?.(terminal.context, args[0].data.byteLength, mark?.peerBytes ?? 0);
      if (!startupCurrent()) return;
      if (!allowed()) return endStartup('cancelled', 'not-allowed');
      // Internal accounting has no host notification. Keep cancellation
      // ownership until the exact terminal callback is committed to Hls.
      (mark?.commit ?? mark?.accept)?.(terminal.context);
      if (!startupCurrent()) return;
      if (mark?.peerBytes > 0) counters.consumedPeerBytes += mark.peerBytes;
      startup.state = 'ready'; startup.reason = null; startup.released++;
      startup.releaseBasis = basis; startup.releases[basis === 'late-window' ? 'lateWindow' : basis]++;
      startup.planningServiceMs = null; clearSourceProfile();
      clearTimeout(startup.timer); startup.timer = null; clearTimeout(startup.poll); startup.poll = null; ledger.startupReserved = 0;
      const completedController = startup.controller;
      startup.owner = null; startup.terminal = null; startup.response = null; startup.plan = []; startup.cursor = null; startup.frozenStart = null;
      if (!steady) { setQueue([]); for (const row of jobRows()) cancelJob(row); }
      try { owner.deliver(terminal, 'onSuccess', args); }
      finally {
        // The hook exposes this signal to host code. Its normal cleanup may
        // reenter stop/destroy, so only abort it after the exact Hls handoff.
        try { completedController.abort(); } finally { mark?.notify?.(); }
      }
    } catch { if (startupCurrent()) endStartup('failed', 'authority-refused'); }
    finally {
      releasePins();
      startup.checking = false;
      if (startup.state === 'buffering') {
        queueMicrotask(pump);
        if (startup.recheck) { startup.recheck = false; queueMicrotask(checkStartup); }
      }
    }
  };
  const beginStartup = (owner, terminal, own, policy) => {
    if (!startup.enabled) return true;
    if (startup.state === 'failed' || startup.state === 'cancelled') {
      if (startup.state === 'cancelled') owner.stats.aborted = true;
      owner.deliver(terminal, startup.state === 'cancelled' ? 'onAbort' : 'onError', startup.state === 'cancelled'
        ? [owner.stats, terminal.context, null] : [startupError(startup.reason), terminal.context, null, owner.stats]);
      return false;
    }
    if (!own) {
      if (startup.state === 'idle' && terminal.context.frag?.type === 'main' && terminal.context.frag.sn !== 'initSegment') {
        startup.state = 'failed'; startup.reason = 'unsupported-context'; startup.failures++;
        owner.deliver(terminal, 'onError', [startupError(startup.reason), terminal.context, null, owner.stats]);
        return false;
      }
      return true;
    }
    if (startup.state === 'buffering') {
      endStartup('cancelled', 'superseded');
      owner.deliver(terminal, 'onAbort', [owner.stats, terminal.context, null]);
      return false;
    }
    if (startup.state !== 'idle') return true;
    const at = performance.now(), parent = policy?.loadPolicy?.maxLoadTimeMs ?? policy?.timeout;
    Object.assign(startup, { state: 'buffering', owner, terminal, own, revision: ledger.generation, entryAt: at,
      sourceProfile: null, firstProfile: null, admissionWaiting: false,
      identity: { key: own.key, scope: own.scope, context: { frag: { start: own.context.frag.start, duration: own.context.frag.duration } } },
      contextUrl: terminal.context.url, fragUrl: terminal.context.frag.url,
      controller: new AbortController(), deadline: startupDeadline(at, parent) });
    ledger.startupReserved = startupMaxBytes;
    startup.plan = (ledger.demand?.upcoming ?? []).map(item => planFuture(item, own));
    if (ledger.demand?.owner === terminal.id) ledger.setRolling(startup.plan);
    startup.cursor = null;
    terminal.context[WARM_AHEAD] = { peerBytes: 0, genuine: () => startupCurrent() ? { at, context: terminal.context } : null };
    if (!validInterval(own) || !allowed()) { endStartup('failed', 'not-allowed'); return false; }
    if (owner.config.progressive === true) { endStartup('failed', 'progressive-unsupported'); return false; }
    if (readStartupTarget() === null) return false;
    if (!startupCurrent()) return false;
    // Authorisation may yield while HTTP is already delivering a whole body.
    // Admit its worst case against the shared held-cache cap first.
    try {
      if (!reserve(reserved())) { endStartup('failed', 'reservation-refused'); return false; }
    } catch { endStartup('failed', 'reservation-refused'); return false; }
    if (!startupCurrent()) return false;
    if (!allowed()) { endStartup('cancelled', 'not-allowed'); return false; }
    startup.timer = setTimeout(() => endStartup('failed', 'deadline'), Math.max(0, startup.deadline - performance.now()));
    scheduleStartupPoll();
    // Keep the first normal HTTP load synchronous; metadata work follows it.
    void Promise.resolve().then(() => startupCurrent() ? authorise(own.context, startup.controller.signal) : null).then(permit => {
      if (!startupCurrent()) return;
      if (!permit || !validPermitSize(permit.size))
        return endStartup('failed', 'first-authority-refused');
      startup.permit = permit; ledger.startupReserved = permit.size;
      if (!reserve(reserved())) return endStartup('failed', 'reservation-refused');
      counters.highWaterBytes = Math.max(counters.highWaterBytes, counters.cacheBytes + reserved());
      void verifyStartup(); queueMicrotask(pump);
    }).catch(() => { if (startupCurrent()) endStartup('failed', 'first-authority-refused'); });
    return true;
  };
  const verifyStartup = async () => {
    if (!startupCurrent() || !startup.response || !startup.permit || startup.verifying || startup.verified) return;
    startup.verifying = true;
    try {
      const data = startup.response[0].data, permit = startup.permit;
      if (!(data instanceof ArrayBuffer) || data.byteLength !== permit.size ||
          !await verify(permit, data, startup.own.context, startup.controller.signal))
        return startupCurrent() && endStartup('failed', 'first-integrity');
      if (!startupCurrent()) return;
      // The original first buffer goes to hls.js, which may transfer it.
      // Keep it only in this reservoir; future objects use the normal shared
      // warm/held cache and its player-facing copy on genuine reuse.
      startup.verified = true; counters.verified++;
      counters.verifiedBytes += data.byteLength;
      counters.verifiedPeerBytes += startup.terminal.context[WARM_AHEAD]?.peerBytes ?? 0;
      adoptSourceProfile(startup.firstProfile, permit, startup.own.context);
      startup.firstProfile = null;
      if (!startupCurrent()) return;
      void checkStartup();
      queueMicrotask(pump);
    } catch { if (startupCurrent()) endStartup('failed', 'first-integrity'); }
    finally { startup.verifying = false; }
  };
  const Wrapped = class WarmAheadLoader {
    static relayswarmShadow = true;
    constructor(cfg) { this.loaderId = ++loaderCount; this.config = cfg; this.inner = new Loader(cfg); this.stats = this.inner.stats; this.context = null; this.token = 0; }
    load(context, policy, callbacks) {
      this.abort(); this.context = context;
      const terminal = { id: ++loadId, context, callbacks: { ...callbacks }, settled: false };
      this.pendingTerminal = terminal;
      callbacks = { ...callbacks };
      for (const name of ['onSuccess', 'onError', 'onTimeout', 'onAbort'])
        callbacks[name] = (...args) => this.complete(terminal, name, args);
      const token = ++this.token, own = noteDemand(context, this.config, policy, terminal.id), cached = own && cache.get(own.key);
      if (!beginStartup(this, terminal, own, policy)) return;
      const pendingRow = !cached && own && rows.get(ledger.jobFor(own.key));
      const demandAt = performance.now();
      // Steady demand can join work dispatched to the inner loader. Optional
      // setup alone cannot hold the player's first dispatch.
      const steadyDemand = startup.state === 'off' || startup.state === 'ready';
      if (pendingRow && live(pendingRow) && !pendingRow.genuine() &&
          (demandAt >= pendingRow.deadline || steadyDemand && !pendingRow.dispatched)) {
        cancelJob(pendingRow);
        if (token !== this.token || this.pendingTerminal !== terminal || terminal.settled) return;
      }
      const pending = pendingRow && live(pendingRow) ? pendingRow : null, existing = cached ?? pending?.promise;
      if (existing) {
        if (pending) {
          counters.coalesced++;
          pending.waiters.add(this); this.warmPending = pending;
          pending.noteDemand(demandAt);
          if (ledger.active === pending.id && ledger.promotedCount === 0) { ledger.promote(pending.id); pending.promote(); counters.promotions++; }
        }
        this.reuseAbort = new AbortController();
        const revision = ledger.generation;
        let winner = null, timer, pinned = null;
        const current = () => token === this.token;
        const cleanup = () => {
          clearTimeout(timer); reuseWaiters.delete(startOrigin);
          if (pinned !== null) { ledger.unpin(pinned); pinned = null; }
        };
        const startOrigin = (invalidated = false) => {
          if (invalidated) { cleanup(); this.reuseAbort.abort(); }
          if (!current() || winner || this.originStarted) return;
          this.originStarted = true; clearTimeout(timer);
          const wrapped = { ...callbacks, onProgress: (...args) => {
            if (!current() || winner === 'cache') return;
            if (args[2]?.byteLength > 0) { winner = 'origin'; this.reuseAbort.abort(); cleanup(); }
            callbacks.onProgress?.(...args);
          } };
          for (const name of ['onSuccess', 'onError', 'onTimeout', 'onAbort']) wrapped[name] = (...args) => {
            if (!current() || winner === 'cache') return;
            winner = 'origin'; this.reuseAbort.abort(); cleanup(); callbacks[name]?.(...args);
          };
          this.start(context, policy, wrapped, token);
        };
        this.cancelReuse = () => { cleanup(); this.reuseAbort.abort(); };
        reuseWaiters.add(startOrigin);
        Promise.resolve(existing).then(async row => {
          if (!current()) return;
          this.releasePending();
          if (ledger.closed || !row || revision !== ledger.generation) return startOrigin(true);
          if (row.failure) {
            const { name, args, stats } = row.failure;
            winner = 'origin'; cleanup(); this.reuseAbort.abort();
            if (stats) Object.assign(this.stats, stats);
            if (name === 'onError') callbacks.onError(args[0], context, args[2], this.stats);
            else callbacks[name](this.stats, context, args[2]);
            return;
          }
          pinned = row.permit.key; ledger.pin(pinned);
          const budget = Math.max(0, Math.min(25, reuseBudget(context) || 0));
          if (budget > 0) timer = setTimeout(startOrigin, budget); else startOrigin();
          // Cached bytes do not imply continuing authority. Source recovery
          // proceeds independently when the actual buffer cannot cover this check.
          let permit;
          try { permit = await authorise(context, this.reuseAbort.signal); } catch {}
          if (!current() || winner === 'origin') return;
          if (ledger.closed || revision !== ledger.generation) return startOrigin(true);
          if (!permit || permit.key !== row.permit.key || permit.size !== row.permit.size || permit.sha256 !== row.permit.sha256) {
            drop(own.key); return startOrigin();
          }
          winner = 'cache'; cleanup();
          if (this.originStarted) this.inner.abort();
          Object.assign(this.stats, row.stats);
          const data = row.data.slice(0);
          counters.localReuseBytes += data.byteLength;
          if (!row.accepted) { row.accepted = true; row.accept?.(context); counters.consumedPeerBytes += row.peerBytes; }
          onReuse?.(context, data.byteLength, row.peerBytes);
          callbacks.onSuccess({ ...row.response, data }, this.stats, context, row.details);
          queueMicrotask(pump);
        });
      } else this.start(context, policy, callbacks, token);
      queueMicrotask(pump);
    }
    start(context, policy, callbacks, token) {
      ledger.startLoad(this.loaderId); loading.set(this.loaderId, this);
      if (ledger.loadCount + ledger.promotedCount > 1 && ledger.active !== null) cancelJob(rows.get(ledger.active));
      const terminal = this.pendingTerminal;
      const end = () => { ledger.endLoad(this.loaderId); loading.delete(this.loaderId); queueMicrotask(pump); };
      const wrapped = { ...callbacks };
      wrapped.onProgress = (...args) => {
        if (ledger.closed || token !== this.token || !terminal || terminal.settled || this.pendingTerminal !== terminal) return;
        if (startup.owner === this && (args[0]?.loaded > (startup.permit?.size ?? MAX_BYTES) ||
            args[2]?.byteLength > (startup.permit?.size ?? MAX_BYTES)))
          return endStartup('failed', 'first-oversize');
        if (startup.owner === this && args[2] !== null && args[2] !== undefined) {
          // Non-progressive XHR also reports the full body here. No payload
          // may reach demux before the verified terminal release.
          startupCurrent(); return;
        }
        callbacks.onProgress?.(...args);
      };
      for (const name of ['onSuccess', 'onError', 'onTimeout', 'onAbort']) wrapped[name] = (...args) => {
        end(); if (token === this.token) callbacks[name]?.(...args);
      };
      this.inner.load(context, policy, wrapped);
    }
    releasePending() {
      const row = this.warmPending; this.warmPending = null;
      if (row) {
        row.waiters.delete(this);
        if (!row.waiters.size) row.context[WARM_AHEAD]?.onGenuine?.();
        if (ledger.isPromoted(row.id) && !row.waiters.size) cancelJob(row);
      }
    }
    complete(terminal, name, args) {
      if (!terminal || terminal.settled || this.pendingTerminal !== terminal) return;
      if (startup.owner === this && startup.terminal === terminal && startup.state === 'buffering') {
        if (name === 'onSuccess') {
          const data = args[0]?.data;
          if (!(data instanceof ArrayBuffer) || data.byteLength > (startup.permit?.size ?? MAX_BYTES))
            return endStartup('failed', 'first-oversize');
          // Capture the original source timing now, before loader reuse can
          // mutate these stats. It becomes planning evidence only after the
          // body verifies against its signed size under current authority.
          startup.firstProfile = sourceServiceProfile(args[1], data.byteLength, startup.entryAt, performance.now(),
            args[0], terminal.context, terminal.context[WARM_AHEAD]?.peerBytes ?? 0);
          startup.response = args; void verifyStartup(); return;
        }
        // Preserve the original transport error; the bootstrap deadline cannot
        // restart when hls.js creates a retry loader in this same adapter.
        startup.state = name === 'onAbort' ? 'cancelled' : 'failed';
        startup.reason = name === 'onAbort' ? 'origin-abort' : 'origin-error';
        if (name === 'onAbort') startup.cancellations++; else startup.failures++;
        clearTimeout(startup.timer); clearTimeout(startup.poll); startup.poll = null;
        startup.controller?.abort(); startup.releasePins?.(); startup.owner = null; startup.terminal = null;
        startup.response = null; ledger.startupReserved = 0; setQueue([]); startup.plan = []; startup.cursor = null; startup.frozenStart = null; startup.planningServiceMs = null; clearSourceProfile();
        for (const row of jobRows()) cancelJob(row);
        for (const key of ledger.cacheKeys()) drop(key);
      }
      this.deliver(terminal, name, args);
    }
    deliver(terminal, name, args) {
      if (!terminal || terminal.settled || this.pendingTerminal !== terminal) return;
      // hls.js resets/destroys the loader synchronously from onSuccess.
      // Retire ownership first so that cleanup cannot invent an abort.
      terminal.settled = true; this.pendingTerminal = null;
      if (name !== 'onSuccess' && ledger.demand?.owner === terminal.id) {
        ledger.clearDemand();
        if ((name === 'onError' || name === 'onTimeout') && (startup.state === 'off' || startup.state === 'ready')) {
          // Retire optional successors when their current player load fails.
          setQueue([]); declined.clear();
          const active = rows.get(ledger.active);
          if (active && !active.genuine() && ledger.demandId === null) cancelJob(active);
        }
      }
      terminal.callbacks[name]?.(...args);
    }
    cancel(destroy) {
      const terminal = this.pendingTerminal;
      if (startup.owner === this && startup.terminal === terminal) endStartup('cancelled', 'caller-abort', !destroy && !ledger.closed);
      if (terminal && ledger.demand?.owner === terminal.id) ledger.clearDemand();
      this.token++; this.originStarted = false; this.cancelReuse?.(); this.releasePending(); ledger.endLoad(this.loaderId); loading.delete(this.loaderId);
      if (terminal) this.stats.aborted = true;
      if (destroy && terminal) { terminal.settled = true; this.pendingTerminal = null; }
      try { if (destroy) this.inner.destroy(); else this.inner.abort(); }
      finally { if (!destroy) this.complete(terminal, 'onAbort', [this.stats, terminal?.context, null]); }
    }
    abort() { this.cancel(false); }
    destroy() { this.cancel(true); }
    getCacheAge() { return this.inner.getCacheAge?.() ?? null; }
    getResponseHeader(name) { return this.inner.getResponseHeader?.(name) ?? null; }
  };
  return { Loader: Wrapped, clear,
    startupSnapshot: () => ({ enabled: startup.enabled, state: startup.state, reason: startup.reason,
      heldObjects: startup.state === 'buffering' ? tracked() : 0,
      heldBytes: startup.state === 'buffering' ? counters.cacheBytes + reserved() : 0,
      targetTime: startup.targetTime, verifiedStart: startup.verifiedStart, verifiedEnd: startup.verifiedEnd,
      requiredHeadroomMs: startup.requiredHeadroomMs, planningServiceMs: startup.planningServiceMs,
      sourceProfile: startup.sourceProfile === null ? null
        : { size: startup.sourceProfile.size, ttfbMs: startup.sourceProfile.ttfbMs, bodyMs: startup.sourceProfile.bodyMs },
      released: startup.released, releaseBasis: startup.releaseBasis, releases: { ...startup.releases }, failures: startup.failures,
      cancellations: startup.cancellations, commitStarted: startup.commitStarted, commitCompleted: startup.commitCompleted,
      limits: { objects: MAX_STARTUP_OBJECTS, bytes: startupMaxBytes, futureBytes: MAX_BYTES, deadlineMs: STARTUP_DEADLINE_MS,
        releaseLeadMs: startupReference.STARTUP_RELEASE_LEAD_MS } }),
    contains(time) {
      if (ledger.closed || !allowed() || !Number.isFinite(time)) return false;
      const currentJobs = jobRows().map(row => [row.key, row]).filter(([, row]) => live(row));
      for (const row of [...currentJobs.map(([, row]) => row), ...cache.values()]) {
        if (row.scope === ledger.scope && inside(row, time)) return true;
      }
      const latest = ledger.demand;
      if (!latest || latest.own.scope !== ledger.scope || !inside(latest.own, time)) return false;
      try {
        const upcoming = latest.rolling ?? next(latest.own.context).map(warmContext).filter(Boolean).filter(item => item.scope === ledger.scope).slice(0, 2);
        const planned = new Map([latest.own, ...upcoming].map(item => [item.key, item]));
        if ((latest.rolling ? upcoming.some(item => !plannedCurrent(item)) :
          upcoming.length !== latest.upcoming.length || upcoming.some((item, i) => !samePosition(item, latest.upcoming[i]))) ||
            [...currentJobs, ...cache].some(([key, row]) => !samePosition({ ...row, key }, planned.get(key)))) {
          ledger.clearDemand(); return false;
        }
        // Successful HTTP can precede the first append. Retain only that last
        // genuine demand's bounded, still-parsed next window, without new work.
        return true;
      } catch { ledger.clearDemand(); }
      return false;
    },
    reconsiderHave(added) {
      expireDeclined();
      if (ledger.closed || !steady || !['off', 'ready'].includes(startup.state) || !Array.isArray(added)) return 0;
      let count = 0;
      const revision = ledger.generation, latest = ledger.demand, latestId = ledger.demandId;
      for (const [key, row] of [...declined]) {
        if (!added.includes(row.objectKey)) continue;
        declined.delete(key); // Consume before any reentrant host callback.
        let proceed = false;
        try { proceed = allowed() === true; } catch {}
        if (!proceed || ledger.closed || revision !== ledger.generation || ledger.demandId !== latestId || !latest ||
            performance.now() >= row.deadline || !latest.upcoming.some(item => samePosition(item, row.item)) ||
            ledger.cached(key) || queuedItems().some(item => item.key === key)) continue;
        pushQueue({ ...row.item, deadline: row.deadline, reconsidered: true, objectKey: row.objectKey });
        counters.haveReconsidered++; count++;
      }
      if (count) queueMicrotask(pump);
      return count;
    },
    pinned: key => ledger.pinned(key), release(key) { for (const [id, row] of cache) if (row.permit.key === key) drop(id); },
    stop() { ledger.close(); clear(); }, snapshot: () => { expireDeclined(); return ({ ...counters,
      declinedSourceObjects: declined.size,
      reservationBytes: reserved(), active: Number(ledger.active !== null), promoted: ledger.promotedCount, trackedObjects: tracked(),
      queued: ledger.queueLength, cacheObjects: ledger.cacheSize,
      limits: { objects: objectLimit(), bytes: byteLimit(), speculativeWholeRequests: 1, deadlineMs: startup.state === 'buffering' ? STARTUP_DEADLINE_MS : DEADLINE_MS, revalidationMs: 25 } }); } };
}
