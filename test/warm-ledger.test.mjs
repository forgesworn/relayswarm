import test from "node:test";
import assert from "node:assert/strict";
import { DEADLINE_MS, MAX_BYTES, MAX_OBJECTS, MAX_STARTUP_OBJECTS, STARTUP_DEADLINE_MS, createWarmLedger, startupDeadline,
  validPermitSize } from "../src/browser/warm-ledger.mjs";

test("the warm-ahead limits keep their values", () => {
  assert.deepEqual([MAX_BYTES, MAX_OBJECTS, MAX_STARTUP_OBJECTS, DEADLINE_MS, STARTUP_DEADLINE_MS],
    [24 * 1024 * 1024, 3, 4, 8_000, 12_000]);
});

test("a permit size is a safe integer from one byte to the future cap", () => {
  for (const size of [1, 4, MAX_BYTES]) assert.equal(validPermitSize(size), true, String(size));
  for (const size of [0, -1, MAX_BYTES + 1, 1.5, NaN, Infinity, "4", null, undefined, 2 ** 53])
    assert.equal(validPermitSize(size), false, String(size));
});

test("the startup deadline is twelve seconds or a shorter positive finite parent deadline", () => {
  assert.equal(startupDeadline(1_000, 4_000), 5_000);
  assert.equal(startupDeadline(1_000, 20_000), 13_000);
  for (const parent of [undefined, null, 0, -5, NaN, Infinity, "4000"]) assert.equal(startupDeadline(1_000, parent), 13_000, String(parent));
});

test("a job is owned and live until it finishes; a cancelled job is owned but not live", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const id = ledger.startJob("a");
  assert.equal(ledger.active, id);
  assert.equal(ledger.jobFor("a"), id);
  assert.deepEqual([ledger.owns(id), ledger.live(id)], [true, true]);
  assert.equal(ledger.cancel(id), true);
  assert.deepEqual([ledger.owns(id), ledger.live(id)], [true, false]);
  assert.equal(ledger.cancel(id), false, "a cancelled job is not cancelled twice");
  assert.equal(ledger.finish(id), true);
  assert.deepEqual([ledger.owns(id), ledger.live(id), ledger.active, ledger.jobFor("a"), ledger.jobCount], [false, false, null, undefined, 0]);
  assert.equal(ledger.finish(id), false, "a finished job is not finished twice");
  assert.equal(ledger.cancel(id), false);
  for (const unknown of [undefined, null, 0, 99]) assert.deepEqual([ledger.owns(unknown), ledger.live(unknown), ledger.finish(unknown)], [false, false, false]);
});

test("a job is current while it is not aborted, the ledger is open, its generation holds and it is live", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  let n = 0;
  const fresh = () => ledger.startJob(`k${n++}`);
  const a = fresh();
  assert.deepEqual([ledger.closed, ledger.generation, ledger.revision(a), ledger.aborted(a), ledger.jobCurrent(a)], [false, 0, 0, false, true]);

  // Aborted alone: a body that outgrew its permit aborts the job without cancelling it.
  ledger.abort(a);
  assert.deepEqual([ledger.live(a), ledger.aborted(a), ledger.jobCurrent(a)], [true, true, false]);

  // Live alone: a cancelled job is not current even before it is aborted.
  const b = fresh();
  ledger.cancel(b);
  assert.deepEqual([ledger.aborted(b), ledger.jobCurrent(b)], [false, false]);

  // Generation alone: a clear makes earlier work stale; work started after it is current.
  const c = fresh();
  ledger.advanceGeneration();
  const d = fresh();
  assert.deepEqual([ledger.live(c), ledger.aborted(c), ledger.revision(c), ledger.revision(d), ledger.jobCurrent(c), ledger.jobCurrent(d)],
    [true, false, 0, 1, false, true]);

  // Closed alone: nothing is current once the ledger closes.
  ledger.close();
  assert.deepEqual([ledger.closed, ledger.live(d), ledger.aborted(d), ledger.jobCurrent(d)], [true, true, false, false]);
});

test("a job the ledger no longer holds reads as aborted and never current", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  // Cancelled and finished early, as cancelJob does when no validator is waiting.
  const early = ledger.startJob("a");
  ledger.cancel(early); ledger.abort(early); ledger.finish(early);
  // Abort and the revision are forgotten with the row; a finished job is not current.
  const done = ledger.startJob("b");
  ledger.finish(done);
  ledger.abort(done);
  assert.deepEqual([ledger.aborted(early), ledger.jobCurrent(early), ledger.aborted(done), ledger.revision(done), ledger.jobCurrent(done)],
    [true, false, true, undefined, false]);
  assert.deepEqual([ledger.aborted(99), ledger.jobCurrent(99)], [true, false]);
});

test("the demand's identity is fresh on every set and null without a demand", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const first = { own: "a", upcoming: [], owner: 1 }, second = { own: "b", upcoming: [], owner: 2 };
  // Clearing an absent demand is no change.
  const none = ledger.demandId;
  ledger.clearDemand();
  assert.deepEqual([none, ledger.demandId, ledger.demand], [null, null, null]);
  // Set and then cleared returns to the same absent identity.
  ledger.setDemand(first);
  const a = ledger.demandId;
  ledger.clearDemand();
  assert.deepEqual([a === null, ledger.demandId === none, ledger.demand], [false, true, null]);
  // Each set is a new identity, even for the same record.
  ledger.setDemand(first);
  const b = ledger.demandId;
  ledger.setDemand(first);
  const c = ledger.demandId;
  ledger.setDemand(second);
  assert.deepEqual([b !== a, c !== b, ledger.demandId !== c, ledger.demand], [true, true, true, second]);
});

test("a rolling plan attaches to the current demand without changing its identity", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const record = { own: "a", upcoming: [], owner: 1 }, plan = [{ key: "b" }];
  ledger.setDemand(record);
  const id = ledger.demandId;
  ledger.setRolling(plan);
  assert.deepEqual([ledger.demandId, ledger.demand, ledger.demand.rolling], [id, record, plan]);
});

test("every queue replacement is a new queue; shift, unshift, push and index writes are the same queue", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const epochs = [ledger.queueEpoch];
  const [a, b] = ledger.replaceQueue(2); epochs.push(ledger.queueEpoch);
  ledger.replaceQueue(0); epochs.push(ledger.queueEpoch);
  ledger.replaceQueue(0); epochs.push(ledger.queueEpoch);
  assert.equal(new Set(epochs).size, 4, "empty over empty is still a new queue");
  assert.deepEqual([a, b, ledger.queueLength, ledger.queueHead], [1, 2, 0, undefined]);

  const [c, d] = ledger.replaceQueue(2);
  const epoch = ledger.queueEpoch;
  const e = ledger.pushQueue(), f = ledger.unshiftQueue();
  const { removed, id: g } = ledger.replaceQueueAt(1);
  const shifted = ledger.shiftQueue();
  assert.deepEqual([ledger.queueEpoch, removed, shifted, ledger.queueIds()], [epoch, c, f, [g, d, e]]);
  assert.equal(new Set([c, d, e, f, g]).size, 5, "every insertion is a new item");
});

test("retaining queue items keeps their IDs and order but is a new queue, even when nothing is dropped", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const [a, b, c] = ledger.replaceQueue(3);
  let epoch = ledger.queueEpoch;
  assert.deepEqual(ledger.retainQueue(new Set([a, c])), [b]);
  assert.deepEqual([ledger.queueIds(), ledger.queueEpoch !== epoch], [[a, c], true]);
  epoch = ledger.queueEpoch;
  assert.deepEqual(ledger.retainQueue(new Set([a, c])), []);
  assert.deepEqual([ledger.queueIds(), ledger.queueHead, ledger.queueEpoch !== epoch], [[a, c], a, true]);
});

test("the queue head keeps its identity across a push and changes on a shift; reads are copies", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const [a] = ledger.replaceQueue(1);
  ledger.pushQueue();
  const head = ledger.queueHead;
  const copy = ledger.queueIds(); copy.length = 0;
  ledger.shiftQueue();
  assert.deepEqual([head, ledger.queueLength, ledger.queueHead === a], [a, 1, false]);
});

test("an index write past the end leaves holes, as an array does", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const [a] = ledger.replaceQueue(1);
  const { removed, id } = ledger.replaceQueueAt(2);
  const ids = ledger.queueIds();
  assert.deepEqual([removed, ledger.queueLength, ids[0], 1 in ids, ids[2]], [undefined, 3, a, false, id]);
});

test("origin loads count each loader once, in start order, until it ends", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  ledger.startLoad(3); ledger.startLoad(1); ledger.startLoad(3);
  const ids = ledger.loadIds(); ids.push(9);
  assert.deepEqual([ledger.loadCount, ledger.loadIds()], [2, [3, 1]]);
  ledger.endLoad(3); ledger.endLoad(7);
  assert.deepEqual([ledger.loadCount, ledger.loadIds()], [1, [1]]);
  ledger.startLoad(3);
  assert.deepEqual(ledger.loadIds(), [1, 3]);
});

test("the scope starts empty and holds what is set", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const before = ledger.scope;
  ledger.scope = "a";
  assert.deepEqual([before, ledger.scope], [null, "a"]);
});

test("validating is per job and forgotten once the job finishes", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const id = ledger.startJob("a");
  assert.equal(ledger.validating(id), false);
  ledger.setValidating(id, true);
  assert.equal(ledger.validating(id), true);
  ledger.cancel(id);
  assert.equal(ledger.validating(id), true, "cancellation keeps the validator's hold");
  ledger.setValidating(id, false);
  ledger.finish(id);
  ledger.setValidating(id, true);
  assert.equal(ledger.validating(id), false);
});

test("promotion empties the active slot; finishing a promoted job leaves the promoted set", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const first = ledger.startJob("a");
  ledger.promote(first);
  assert.deepEqual([ledger.active, ledger.isPromoted(first), ledger.promotedCount, [...ledger.promotedIds()]], [null, true, 1, [first]]);
  const second = ledger.startJob("b");
  assert.equal(ledger.active, second);
  assert.deepEqual(ledger.jobIds(), [first, second]);
  ledger.promote(first);
  assert.equal(ledger.active, second, "promoting a job that is not active leaves the active slot");
  ledger.finish(first);
  assert.deepEqual([ledger.isPromoted(first), ledger.promotedCount, ledger.active], [false, 0, second]);
  ledger.finish(second);
  assert.equal(ledger.active, null);
});

test("reservations count only owned jobs and the startup reservoir", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  const a = ledger.startJob("a"), b = ledger.startJob("b");
  ledger.setReserved(a, 10); ledger.setReserved(b, 5); ledger.startupReserved = 100;
  assert.equal(ledger.reserved(), 115);
  ledger.cancel(a);
  assert.equal(ledger.reserved(), 115, "a cancelled job keeps its reservation until it finishes");
  ledger.finish(a);
  assert.equal(ledger.reserved(), 105);
  ledger.setReserved(a, 1_000);
  assert.equal(ledger.reserved(), 105, "a finished job cannot reserve");
});

test("the cache counts bytes, evicts oldest first and drops only what it holds", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  ledger.addCached("a", 4, "pa"); ledger.addCached("b", 6, "pb");
  assert.deepEqual([ledger.cacheBytes, ledger.cacheSize, ledger.cached("a"), ledger.oldestCached()], [10, 2, true, "a"]);
  assert.equal(ledger.dropCached("z", 4), false);
  assert.equal(ledger.cacheBytes, 10);
  // The engine passes the body's length when it drops; the ledger subtracts exactly that.
  assert.equal(ledger.dropCached("a", 3), true);
  assert.deepEqual([ledger.cacheBytes, ledger.oldestCached()], [7, "b"]);
  ledger.addCached("c", 1, "pc");
  const walked = [];
  for (const key of ledger.cacheKeys()) { walked.push(key); ledger.dropCached(key, key === "b" ? 6 : 1); }
  // One byte remains: "a" was dropped with 3 of its recorded 4.
  assert.deepEqual([walked, ledger.cacheBytes, ledger.cacheSize, ledger.oldestCached()], [["b", "c"], 1, 0, undefined]);
});

test("bytes fit up to and including both caps", () => {
  const steady = createWarmLedger(MAX_BYTES);
  assert.equal(steady.bytesFit(MAX_BYTES, false), true);
  assert.equal(steady.bytesFit(MAX_BYTES + 1, false), false);
  steady.addCached("a", 10, "pa");
  assert.equal(steady.bytesFit(MAX_BYTES - 10, false), true);
  assert.equal(steady.bytesFit(MAX_BYTES - 9, false), false);

  const startup = createWarmLedger(MAX_BYTES + 100);
  startup.startupReserved = 150;
  assert.deepEqual([startup.byteLimit(true), startup.byteLimit(false)], [MAX_BYTES + 100, MAX_BYTES]);
  // Startup: the reservoir counts against its own allowance, never the future cap.
  assert.equal(startup.bytesFit(MAX_BYTES - 50, true), true);
  assert.equal(startup.bytesFit(MAX_BYTES - 49, true), false);
  assert.equal(startup.bytesFit(MAX_BYTES - 150, false), true);
  assert.equal(startup.bytesFit(MAX_BYTES - 149, false), false);
  const job = startup.startJob("j");
  startup.setReserved(job, 60);
  // Future bytes stay within the future cap even inside a larger startup allowance.
  assert.equal(startup.bytesFit(MAX_BYTES - 60, true), false);
  assert.equal(startup.bytesFit(MAX_BYTES - 110, true), true);
  assert.equal(startup.bytesFit(MAX_BYTES - 109, true), false);
});

test("the object limit and the tracked count follow startup", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  assert.deepEqual([ledger.objectLimit(true), ledger.objectLimit(false)], [MAX_STARTUP_OBJECTS, MAX_OBJECTS]);
  assert.equal(ledger.tracked(null), 0);
  ledger.addCached("a", 1, "pa");
  ledger.startJob("b");
  ledger.startJob("a");
  assert.equal(ledger.tracked(null), 2, "a key both cached and with a job counts once");
  assert.equal(ledger.tracked("own"), 3);
  assert.equal(ledger.tracked("b"), 2);
});

test("pins count per permit key and release at zero", () => {
  const ledger = createWarmLedger(MAX_BYTES);
  assert.equal(ledger.pinned("p"), false);
  ledger.pin("p"); ledger.pin("p");
  ledger.unpin("p");
  assert.equal(ledger.pinned("p"), true);
  ledger.unpin("p");
  assert.equal(ledger.pinned("p"), false);
  ledger.unpin("p");
  assert.equal(ledger.pinned("p"), false, "an extra release never leaves a pin");
  ledger.pin("p");
  assert.equal(ledger.pinned("p"), true, "a released key pins again from zero");
  ledger.unpin("p");
  assert.equal(ledger.pinned("p"), false);
});

test("each pump guard turns on with each of its own conditions alone, and with nothing else", () => {
  // An open ledger with a demand, a queued item, no active job and no contention.
  const current = () => {
    const ledger = createWarmLedger(MAX_BYTES);
    ledger.setDemand({}); ledger.replaceQueue(1);
    return { ledger, revision: ledger.generation, demand: ledger.demandId, epoch: ledger.queueEpoch };
  };
  const conditions = {
    closed: ({ ledger }) => ledger.close(),
    active: ({ ledger }) => ledger.startJob("k"),
    cleared: ({ ledger }) => ledger.advanceGeneration(),
    "new demand": ({ ledger }) => ledger.setDemand({}),
    "no demand": ({ ledger }) => ledger.clearDemand(),
    "empty queue": ({ ledger }) => ledger.shiftQueue(),
    "new queue": ({ ledger }) => ledger.replaceQueue(1),
    "two loads": ({ ledger }) => { ledger.startLoad(1); ledger.startLoad(2); },
    "a load and a promoted job": ({ ledger }) => { ledger.startLoad(1); ledger.promote(ledger.startJob("k")); },
    "one load": ({ ledger }) => ledger.startLoad(1),
    "one promoted job": ({ ledger }) => ledger.promote(ledger.startJob("k")),
  };
  const guards = {
    pumpBusy: (s) => s.ledger.pumpBusy(),
    pumpStarved: (s) => s.ledger.pumpStarved(),
    admissionStale: (s) => s.ledger.admissionStale(s.revision, s.demand),
    reparseStale: (s) => s.ledger.reparseStale(s.revision, s.demand, s.epoch),
    headroomStale: (s) => s.ledger.headroomStale(s.revision, s.demand),
  };
  const fires = {};
  for (const [guard, read] of Object.entries(guards)) {
    assert.equal(read(current()), false, `${guard} with nothing`);
    fires[guard] = Object.entries(conditions).filter(([, apply]) => { const s = current(); apply(s); return read(s); }).map(([name]) => name);
  }
  assert.deepEqual(fires, {
    pumpBusy: ["closed", "active"],
    pumpStarved: ["empty queue", "two loads", "a load and a promoted job"],
    admissionStale: ["closed", "active", "cleared", "new demand", "no demand", "empty queue"],
    reparseStale: ["closed", "active", "cleared", "new demand", "no demand", "new queue"],
    headroomStale: ["closed", "cleared", "new demand", "no demand"],
  });
});
