// Drive the real warm-ahead engine with a fake loader, scripted host calls and
// a fake clock, and record what it does at each step: every host call and
// player callback in order, and its snapshots. Shared by
// scripts/generate-warm-traces.mjs and test/proto-vectors.test.mjs. The
// recorded file characterises today's job lifecycle before any of it moves.

import { WARM_AHEAD, createWarmAhead } from "../src/browser/warm-ahead.mjs";

const ORIGIN = "https://origin.example/media/";
const BODY = 4;

/** Deterministic body bytes for a fragment: byte i is (sn + 31i) mod 256. */
const body = (sn, length = BODY) => Uint8Array.from({ length }, (_, index) => (sn + index * 31) & 255);

// The engine reads these globals when it runs, so a trace swaps them for a
// fake clock and restores them afterwards. Microtasks stay real; a flush
// drains them with setImmediate, which is never swapped.
class FakeClock {
  now = 1_000;
  timers = [];
  sequence = 0;
  setTimeout = (callback, ms) => {
    const timer = { at: this.now + Math.max(0, Number(ms) || 0), sequence: this.sequence++, callback };
    this.timers.push(timer);
    return timer;
  };
  clearTimeout = (timer) => { this.timers = this.timers.filter((entry) => entry !== timer); };
  due(limit) {
    const timer = this.timers.filter((entry) => entry.at <= limit).sort((a, b) => a.at - b.at || a.sequence - b.sequence)[0];
    if (timer) this.timers = this.timers.filter((entry) => entry !== timer);
    return timer;
  }
}

const flush = async () => { for (let index = 0; index < 20; index++) await new Promise((resolve) => setImmediate(resolve)); };

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

/**
 * Run one trace. `trace.options` configures the engine and its host:
 * `steady`, `startup` (a target in seconds enables the startup buffer),
 * `recovery`, `commit` (a scripted startup commit hook), `fragments`,
 * `durations`, `sizes`, `hold` (`{ authorise, verify }`: those calls wait for
 * an op instead of answering at once; the `authorise` op answers a permit,
 * null with `refuse` or a rejection with `reject`, and the `verify` op answers
 * the body's validity or a rejection with `reject`), `prefetch` (per sn: true, false,
 * "lease" or a list of those answered in turn), `corrupt` (sns whose bodies fail verification), `reserve` (false
 * refuses every reservation), `reuseBudget` (ms), `startupMaxBytes` and
 * `parentMs`. `trace.ops` are the steps; a `play` op loads fragment `sn` at
 * an optional `level` (0 by default; another level is another scope), a `progress` op reports `loaded`
 * bytes for a request, and a response that arrives at least
 * 2 ms after its request carries measured source timing. Each step records the host calls and
 * player callbacks in order, the counted `allowed` and `next` calls, the
 * snapshot fields that changed and the pending timers' remaining delays.
 * `snapshot()` expires lapsed declined rows, so recording is part of the run.
 * `reenter` lists host re-entries: `{ host, at, act }` acts inside the `at`th
 * call of that host function (allowed, next, authorise, verify, reserve,
 * prefetch, target, recovery, commit, onVerified, onReuse or reuseBudget),
 * before it answers, or inside the fake loader's `loaderAbort` before it
 * reports the abort. `act` is "clear", "stop", "abort" (`player`), "play"
 * (`sn`, optional `level`), "disallow", "target" (`value`), "geometry" (fragments from `from`,
 * default 1, then start `by` seconds later, default 0.5), "mark" (reads
 * `method`, default `work`, from `request`'s warm context) or "throw" (the
 * call throws instead of answering).
 * A `startupPolicy` replaces the JavaScript startup arithmetic, as a host's
 * `coreWasm` does; the same trace must then record the same steps.
 */
export async function runWarmTrace({ options = {}, ops }, { startupPolicy } = {}) {
  const clock = new FakeClock(), saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const ownNow = Object.getOwnPropertyDescriptor(performance, "now");
  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  Object.defineProperty(performance, "now", { value: () => clock.now, configurable: true, writable: true });
  try {
    return await record(clock, options, ops, startupPolicy);
  } finally {
    globalThis.setTimeout = saved.setTimeout;
    globalThis.clearTimeout = saved.clearTimeout;
    if (ownNow) Object.defineProperty(performance, "now", ownNow); else delete performance.now;
  }
}

async function record(clock, options, ops, startupPolicy) {
  const log = [], counts = { allowed: 0, next: 0 };
  const state = { allowed: true, target: options.startup ?? null, recovery: options.recovery ?? 2_000, reuseBudget: options.reuseBudget ?? 0,
    shiftFrom: Infinity, shift: 0 };
  const fragments = options.fragments ?? 8;
  const size = (sn) => options.sizes?.[sn] ?? BODY;
  // Level 0 keeps the original URLs; another level is another rendition and scope.
  const fragmentUrl = (sn, level) => `${ORIGIN}${level ? `l${level}/` : ""}s${sn}.m4s`;
  const context = (sn, level = 0) => ({ url: fragmentUrl(sn, level), responseType: "arraybuffer",
    frag: { sn, cc: 0, level, type: "main", start: sn * 2 + (sn >= state.shiftFrom ? state.shift : 0), duration: options.durations?.[sn] ?? 2,
      url: fragmentUrl(sn, level), baseurl: `${ORIGIN}index.m3u8` } });
  const pendingAuth = [], pendingVerify = [], requests = [], players = [], answered = {};
  let pendingCommit = null;

  class Loader {
    stats = { loading: { start: 0, first: 0, end: 0 }, loaded: 0, aborted: false };
    load(ctx, _policy, callbacks) {
      const request = { id: requests.length, sn: ctx.frag.sn, ctx, callbacks, loader: this, done: false, loadedAt: clock.now };
      requests.push(request); this.request = request;
      log.push({ load: request.sn, ...(ctx.frag.level ? { level: ctx.frag.level } : {}), request: request.id });
    }
    abort() {
      const request = this.request;
      if (!request || request.done) return;
      reenter("loaderAbort");
      request.done = true; this.stats.aborted = true;
      log.push({ abort: request.id });
      request.callbacks.onAbort?.(this.stats, null, null);
    }
    destroy() { if (this.request && !this.request.done) log.push({ destroy: this.request.id }); this.abort(); }
  }

  // Each host function counts its calls; a matching `reenter` rule acts inside one.
  const hostCalls = {};
  const reenter = (name) => {
    const at = hostCalls[name] = (hostCalls[name] ?? 0) + 1;
    for (const rule of options.reenter ?? []) {
      if (rule.host !== name || rule.at !== at) continue;
      log.push({ reenter: name, at, act: rule.act });
      if (rule.act === "throw") throw new Error(`${name} refused`);
      if (rule.act === "clear") engine.clear();
      else if (rule.act === "stop") engine.stop();
      else if (rule.act === "abort") players[rule.player].abort();
      else if (rule.act === "play") play(rule.sn, rule.level);
      else if (rule.act === "disallow") state.allowed = false;
      else if (rule.act === "target") state.target = rule.value;
      else if (rule.act === "geometry") { state.shiftFrom = rule.from ?? 1; state.shift = rule.by ?? 0.5; }
      else if (rule.act === "mark") logMark(rule.request, rule.method ?? "work");
      else throw new Error(`Unknown re-entry ${rule.act}`);
    }
  };
  const host = (name, answer) => (...args) => { reenter(name); return answer(...args); };
  // The hooks hls-swarm reads from a warm context: work(), startupDependency() and abandon().
  const logMark = (request, method) => {
    const value = requests[request]?.ctx?.[WARM_AHEAD]?.[method]?.();
    log.push({ mark: method, request, result: value === null || value === undefined ? null
      : typeof value !== "object" ? value
        : { genuine: Boolean(value.genuine), ...Object.fromEntries(["at", "enteredAt", "deadline", "reconsidered"]
          .filter((key) => value[key] !== undefined).map((key) => [key, value[key]])) } });
  };
  const permit = (ctx) => ({ key: ctx.url, size: size(ctx.frag.sn), sha256: `sha-${ctx.frag.sn}`, current: () => true });
  const engine = createWarmAhead({
    Loader, steady: options.steady ?? false, ...(startupPolicy ? { startupPolicy: () => startupPolicy } : {}),
    ...(options.startupMaxBytes ? { startupMaxBytes: options.startupMaxBytes } : {}),
    startupTarget: options.startup === undefined ? null : host("target", () => { log.push({ target: state.target }); return state.target; }),
    startupRecovery: host("recovery", () => state.recovery),
    startupCommit: options.commit ? host("commit", () => { log.push({ commit: true }); pendingCommit = deferred(); return pendingCommit.promise; }) : null,
    allowed: host("allowed", () => { counts.allowed++; return state.allowed; }),
    next: host("next", (ctx) => {
      counts.next++;
      return [ctx.frag.sn + 1, ctx.frag.sn + 2].filter((sn) => sn < fragments).map((sn) => context(sn, ctx.frag.level));
    }),
    authorise: host("authorise", (ctx) => {
      log.push({ authorise: ctx.frag.sn });
      if (!options.hold?.authorise) return Promise.resolve(permit(ctx));
      const wait = deferred();
      pendingAuth.push({ sn: ctx.frag.sn, ctx, wait });
      return wait.promise;
    }),
    verify: host("verify", (granted, data, ctx) => {
      const sn = ctx.frag.sn, valid = !(options.corrupt ?? []).includes(sn) && data.byteLength === granted.size;
      log.push({ verify: sn, bytes: data.byteLength });
      if (!options.hold?.verify) return Promise.resolve(valid);
      const wait = deferred();
      pendingVerify.push({ sn, valid, wait });
      return wait.promise;
    }),
    reserve: host("reserve", (bytes) => { log.push({ reserve: bytes }); return options.reserve ?? true; }),
    prefetch: host("prefetch", (ctx, _permit, reconsidered) => {
      // A list answers in turn and then repeats its last answer.
      const answers = options.prefetch?.[ctx.frag.sn] ?? true;
      const decision = Array.isArray(answers) ? answers[Math.min(answered[ctx.frag.sn] = (answered[ctx.frag.sn] ?? -1) + 1, answers.length - 1)] : answers;
      log.push({ prefetch: ctx.frag.sn, reconsidered, decision });
      return decision;
    }),
    onVerified: host("onVerified", (_permit, data, ctx) => { log.push({ verified: ctx.frag.sn, bytes: data.byteLength }); return true; }),
    onReuse: host("onReuse", (ctx, bytes, peerBytes) => log.push({ reuse: ctx.frag.sn, bytes, peerBytes })),
    onLeaseYield: (kind) => log.push({ leaseYield: kind }),
    reuseBudget: host("reuseBudget", () => state.reuseBudget),
  });

  const play = (sn, level = 0) => {
    const loader = new engine.Loader({ progressive: false }), ctx = context(sn, level), id = players.length;
    players.push(loader);
    const report = (name) => (...args) => log.push({ player: id, [name]: sn, ...(name === "onSuccess" ? { bytes: args[0]?.data?.byteLength } : {}) });
    loader.load(ctx, { loadPolicy: { maxLoadTimeMs: options.parentMs ?? 12_000 } },
      { onSuccess: report("onSuccess"), onError: report("onError"), onTimeout: report("onTimeout"), onAbort: report("onAbort"), onProgress: () => {} });
  };
  const respond = (id, outcome) => {
    const request = requests[id];
    if (!request || request.done) { log.push({ stale: id }); return; }
    request.done = true;
    const { stats } = request.loader;
    if (outcome === "error") { request.callbacks.onError({ code: 500 }, null, null, stats); return; }
    const data = body(request.sn, size(request.sn));
    // A response that took time has its first byte 1 ms after the request,
    // so it counts as measured source service; an instant one does not.
    const first = clock.now - request.loadedAt >= 2 ? request.loadedAt + 1 : clock.now;
    Object.assign(stats, { loaded: data.length, loading: { start: request.loadedAt, first, end: clock.now } });
    request.callbacks.onSuccess({ data: data.slice().buffer, url: `${ORIGIN}s${request.sn}.m4s`, code: 200 }, stats, null, null);
  };
  const settle = (queue, sn, answer) => {
    const index = queue.findIndex((entry) => entry.sn === sn);
    if (index < 0) { log.push({ unanswered: sn }); return; }
    const [entry] = queue.splice(index, 1);
    answer(entry);
  };

  const steps = [];
  let previous = {};
  for (const op of ops) {
    const start = log.length;
    const before = { ...counts };
    switch (op.op) {
      case "play": play(op.sn, op.level); break;
      case "respond": respond(op.request, op.outcome ?? "ok"); break;
      case "authorise": settle(pendingAuth, op.sn, ({ ctx, wait }) =>
        op.reject ? wait.reject(new Error("authorise rejected")) : op.refuse ? wait.resolve(null) : wait.resolve(permit(ctx))); break;
      case "verify": settle(pendingVerify, op.sn, ({ valid, wait }) => op.reject ? wait.reject(new Error("verify rejected")) : wait.resolve(valid)); break;
      case "commit": op.accept ? pendingCommit.resolve() : pendingCommit.reject(new Error("refused")); break;
      case "abort": players[op.player].abort(); break;
      case "target": state.target = op.value; break;
      case "allowed": state.allowed = op.value; break;
      case "have": log.push({ reconsidered: engine.reconsiderHave(op.keys.map((sn) => `${ORIGIN}s${sn}.m4s`)) }); break;
      case "contains": log.push({ contains: op.time, result: engine.contains(op.time) }); break;
      case "clear": engine.clear(); break;
      case "budget": state.reuseBudget = op.value; break;
      case "mark": logMark(op.request, op.method); break;
      case "progress": { const request = requests[op.request]; request.callbacks.onProgress?.({ loaded: op.loaded }, request.ctx, null); break; }
      case "advance": {
        const until = clock.now + op.ms;
        for (let timer = clock.due(until); timer; timer = clock.due(until)) {
          clock.now = Math.max(clock.now, timer.at);
          timer.callback();
          await flush();
        }
        clock.now = until;
        break;
      }
      default: throw new Error(`Unknown warm trace op ${op.op}`);
    }
    await flush();
    const snapshot = engine.snapshot(), startup = engine.startupSnapshot();
    const current = { queued: snapshot.queued, active: snapshot.active, promoted: snapshot.promoted, trackedObjects: snapshot.trackedObjects,
        cacheObjects: snapshot.cacheObjects, cacheBytes: snapshot.cacheBytes, reservationBytes: snapshot.reservationBytes,
        started: snapshot.started, verified: snapshot.verified, rejected: snapshot.rejected, cancelled: snapshot.cancelled,
        coalesced: snapshot.coalesced, promotions: snapshot.promotions, sourceYielded: snapshot.sourceYielded,
        declinedSourceObjects: snapshot.declinedSourceObjects, haveReconsidered: snapshot.haveReconsidered,
      consumedPeerBytes: snapshot.consumedPeerBytes, localReuseBytes: snapshot.localReuseBytes,
      startupState: startup.state, startupReason: startup.reason, heldObjects: startup.heldObjects, heldBytes: startup.heldBytes,
      verifiedStart: startup.verifiedStart, verifiedEnd: startup.verifiedEnd, released: startup.released, releaseBasis: startup.releaseBasis };
    const changed = Object.fromEntries(Object.entries(current).filter(([key, value]) => !Object.is(previous[key], value)));
    previous = current;
    steps.push({
      op: op.op,
      log: log.slice(start),
      calls: { allowed: counts.allowed - before.allowed, next: counts.next - before.next },
      changed,
      timers: clock.timers.map((timer) => timer.at - clock.now).sort((a, b) => a - b),
    });
  }
  engine.stop();
  return steps;
}
