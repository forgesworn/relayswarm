// The committed WebAssembly module against the JavaScript verifier, through
// the same loader the browser uses. RELAYSWARM_CORE_WASM names another build
// to check instead (CI checks a fresh one as well as the committed file).
import test from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadCore, loadCoreVerifier } from "../src/browser/core-wasm.mjs";
import { PeerSelection } from "../src/browser/peer-selection.mjs";
import { runVectorCase } from "./proto-vectors.mjs";
import { CORE_FUNCTIONS, stubCore } from "./core-stub.mjs";
import { discoveryOps, discoveryScenarios, runDiscoveryOps, runSelectionOps, selectionOps } from "./selection-traces.mjs";
import { NeighbourDiscovery } from "../src/browser/neighbour-discovery.mjs";
import { CORE_SOURCE_SECTION, coreSourceHash } from "../scripts/core-source-hash.mjs";
import { fileURLToPath } from "node:url";

const path = process.env.RELAYSWARM_CORE_WASM
  ? resolve(process.env.RELAYSWARM_CORE_WASM) : new URL("../src/browser/relayswarm-core.wasm", import.meta.url);
const bytes = await readFile(path);
const vectors = JSON.parse(await readFile(new URL("../core/vectors/commitments.json", import.meta.url), "utf8"));
const core = await loadCoreVerifier(bytes);

function runCore(entry, at) {
  const value = structuredClone(entry);
  const trust = { streamEvent: value.streamEvent, swarmId: value.swarmId, revokedDelegationIds: value.revokedDelegationIds,
    delegationRevocations: value.delegationRevocations };
  if (value.op === "stream") return core.validStreamAuthorisation(value.event) ? true : null;
  if (value.op === "delegation") return core.verifyCommitmentDelegation(value.event, trust, at);
  return core.verifySegmentCommitment(value.event, { ...trust, key: value.key, context: value.context,
    maxSegmentBytes: value.maxSegmentBytes, delegation: value.delegation }, at);
}

test("the module has no imports and the expected exports", async () => {
  const module = await WebAssembly.compile(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  for (const name of ["memory", ...Object.keys(CORE_FUNCTIONS)]) {
    assert.ok(WebAssembly.Module.exports(module).some((entry) => entry.name === name), name);
  }
});

test("the module was built from the Rust sources beside it", async () => {
  const sections = WebAssembly.Module.customSections(await WebAssembly.compile(bytes), CORE_SOURCE_SECTION);
  assert.equal(sections.length, 1, "one source stamp");
  const stamped = Buffer.from(sections[0]).toString("utf8");
  assert.equal(stamped, coreSourceHash(fileURLToPath(new URL("..", import.meta.url))),
    "core/ changed since the module was built: run npm run core:wasm");
});

test("every shared vector verifies identically through WebAssembly", () => {
  assert.ok(vectors.cases.length > 100);
  for (const entry of vectors.cases) assert.deepEqual(runCore(entry, vectors.at), entry.expected, entry.name);
  // Again with every accepted signature remembered: rejections still reject.
  for (const entry of vectors.cases) assert.deepEqual(runCore(entry, vectors.at), entry.expected, `${entry.name} (warm)`);
});

test("host inputs the JSON boundary changes still match the JavaScript verifier", () => {
  const delegated = vectors.cases.find((entry) => entry.op === "commitment" && entry.delegation && entry.expected !== null);
  const authored = vectors.cases.find((entry) => entry.op === "commitment" && !entry.delegation && entry.expected !== null);
  assert.ok(delegated && authored);
  const variants = [
    (entry) => ({ ...entry, revokedDelegationIds: null }),
    (entry) => ({ ...entry, delegationRevocations: null }),
    (entry) => ({ ...entry, revokedDelegationIds: "not-a-list" }),
    (entry) => ({ ...entry, revokedDelegationIds: undefined, delegationRevocations: undefined }),
    (entry) => ({ ...entry, delegation: undefined }),
    (entry) => ({ ...entry, maxSegmentBytes: undefined }),
    (entry) => ({ ...entry, key: undefined }),
    (entry) => ({ ...entry, event: undefined }),
    (entry) => ({ ...entry, event: { ...entry.event, extra: 10n } }),
  ];
  for (const entry of [delegated, authored]) {
    for (const [index, variant] of variants.entries()) {
      const value = variant(entry);
      let expected;
      try { expected = runVectorCase(value, vectors.at); } catch { expected = null; }
      assert.deepEqual(runCore(value, vectors.at), expected, `${entry.name} variant ${index}`);
    }
  }
});

test("repeated calls give the same answers", () => {
  for (let round = 0; round < 500; round += 1) {
    for (const entry of vectors.cases.slice(0, 8)) assert.deepEqual(runCore(entry, vectors.at), entry.expected, entry.name);
  }
});

// One selection state per instance: a fresh instance for every sequence.
const compiled = await WebAssembly.compile(bytes);
const coreSelection = async () => (await loadCore(compiled, { onFailure: () => { throw new Error("core selection trapped"); } })).peerSelection();

test('rate-only observations preserve absent and existing first-byte evidence in JS and committed WASM', async () => {
  for (const first of [null, 7]) for (const selection of [new PeerSelection(), await coreSelection()]) {
    if (first !== null) selection.observe({ firstByteMs: first });
    selection.observe({ bytes: 393216, flowMs: 447.70000076293945 });
    assert.equal(selection.firstByteMs(), first);
    assert.equal(Math.round(selection.rate() * 1000), 878302);
    selection.observe({ bytes: 786432, flowMs: 320 });
    assert.equal(selection.firstByteMs(), first, 'a batch adds no synthetic zero or repeated RTT');
    assert.equal(selection.rate(), 786432 / 320);
  }
});

test("only observations that can project the requested size refresh peer evidence", async t => {
  let at = 100_000;
  t.mock.method(Date, "now", () => at);
  for (const selection of [new PeerSelection(), await coreSelection()]) {
    const link = {}, piece = 112 * 1024, segment = 6_544_280;
    at = 100_000;
    assert.equal(selection.projectObservedAt(segment), 0);
    selection.observe({ firstByteMs: 43, bytes: 96 * 1024, flowMs: 592 });
    const slowProjection = selection.projectMs(segment);
    for (let step = 1; step <= 16; step++) {
      at = 100_000 + step * 2000;
      selection.observe({ firstByteMs: 43, bytes: piece, flowMs: 75 });
      selection.record(link, 118, piece);
    }
    assert.equal(selection.projectMs(segment), slowProjection);
    assert.equal(selection.lastObservedAt, at, "a piece is a recent successful outcome");
    assert.equal(selection.projectObservedAt(piece), at, "a piece can inform an equal-sized projection");
    assert.equal(selection.projectObservedAt(segment), 100_000, "a piece cannot refresh evidence for a whole segment");
    assert.equal(selection.summary(link).consecutiveFailures, 0);

    at += 2000;
    selection.record(link, 1500, segment);
    assert.equal(selection.projectObservedAt(segment), at, "a whole completion does refresh the whole-segment projection");
    at += 2000;
    selection.observe({ firstByteMs: 43, bytes: 220_000, flowMs: 350 });
    assert.equal(selection.projectObservedAt(segment), at, "a qualifying flow supplies evidence across sizes");
    assert.equal(selection.projectObservedAt(0), 0);
  }
});

test("a flow excluded from the rate estimate does not refresh it", async t => {
  let at = 100_000;
  t.mock.method(Date, "now", () => at);
  for (const selection of [new PeerSelection(), await coreSelection()]) {
    const segment = 6_544_280;
    at = 100_000;
    selection.observe({ firstByteMs: 150, bytes: 96 * 1024, flowMs: 592 });
    at += 2000;
    selection.observe({ firstByteMs: 150, bytes: 112 * 1024, flowMs: 650 });
    const projected = selection.projectMs(segment), longFlowAt = at;
    at += 16_000;
    selection.observe({ firstByteMs: 150, bytes: 112 * 1024, flowMs: 350 });
    assert.equal(selection.projectMs(segment), projected);
    assert.equal(selection.lastObservedAt, at);
    assert.equal(selection.projectObservedAt(segment), longFlowAt);
  }
});

test("seeded selection sequences match the JavaScript through WebAssembly", async () => {
  for (let seed = 1; seed <= 24; seed++) {
    const ops = selectionOps(seed, 300);
    const selection = await coreSelection();
    assert.deepEqual(runSelectionOps(ops, () => selection), runSelectionOps(ops), `seed ${seed}`);
    assert.equal(selection.kind, "wasm");
  }
});

test("selection arguments the loader can pass match the JavaScript", async () => {
  const run = (selection) => {
    const links = ["a", "b", "c"].map((pubkey) => ({ pubkey, closed: false, busy: false, have: new Set(["k"]) }));
    const out = [];
    // The race path passes no size or deadline; observations may lack fields.
    out.push(selection.select(links, "k", new Set())?.pubkey);
    selection.record(links[0], 120, 300_000);
    selection.observe({ firstByteMs: null, bytes: 300_000, flowMs: 900, totalFlowMs: null });
    selection.observe({ bytes: 40_000, flowMs: 500 });
    selection.observe();
    selection.record(links[1], NaN);
    selection.record(links[2], undefined, undefined);
    for (const [size, deadline] of [[undefined, undefined], [0, Infinity], [500_000, 10], [500_000, 1e9], [Infinity, 5000], [NaN, 5000]]) {
      out.push(selection.select(links, "k", new Set(["c"]), size, deadline)?.pubkey ?? null);
      out.push(selection.projectMs(size), selection.minimumMs(size), selection.estimate(links[0], size));
    }
    selection.forget(links[0]);
    out.push(links.map((link) => selection.summary(link)), selection.firstByteMs(), selection.rate(), selection.turn, selection.order);
    return out;
  };
  assert.deepEqual(run(await coreSelection()), run(new PeerSelection()));
});

test("a selection trap hands over to a fresh JavaScript selection", async () => {
  const failures = [];
  const traps = Object.keys(CORE_FUNCTIONS).filter((name) => name.startsWith("rs_sel_"));
  const selection = (await loadCore(stubCore(traps), { onFailure: (error) => failures.push(error) })).peerSelection();
  const link = { pubkey: "a", closed: false, busy: false, have: new Set(["k"]) };
  assert.equal(selection.kind, "wasm");
  selection.record(link, 100, 1000);
  assert.equal(selection.kind, "js");
  assert.equal(failures.length, 1);
  assert.ok(failures[0] instanceof WebAssembly.RuntimeError);
  // The fallback answers the call that trapped and keeps no earlier history.
  assert.equal(selection.summary(link).attempts, 1);
  assert.equal(selection.select([link], "k", new Set(), 1000, 5000), link);
  assert.equal(failures.length, 1);
  await assert.rejects((async () => { const core = await loadCore(compiled); core.peerSelection(); core.peerSelection(); })(), /already has/);
});


// One discovery state per instance, like selection.
const coreDiscovery = async (clock, onFailure = () => { throw new Error("core discovery trapped"); }) =>
  (await loadCore(compiled, { onFailure })).neighbourDiscovery(clock);
// The core keeps holder entries to itself; `stale` reports them in every row.
const withoutHolders = (rows) => rows.map((row) => ({ ...row, contexts: row.contexts.map(({ holders, ...context }) => context) }));

test("seeded discovery sequences and scenarios match the JavaScript through WebAssembly", async () => {
  const sequences = Array.from({ length: 24 }, (_, index) => ({ name: `seed ${index + 1}`, ops: discoveryOps(index + 1, 300) }))
    .concat(discoveryScenarios);
  for (const { name, ops } of sequences) {
    const core = await loadCore(compiled, { onFailure: () => { throw new Error("core discovery trapped"); } });
    let discovery;
    const rows = withoutHolders(runDiscoveryOps(ops, (clock) => discovery = core.neighbourDiscovery(clock)));
    const expected = withoutHolders(runDiscoveryOps(ops));
    const first = rows.findIndex((row, index) => !isDeepStrictEqual(row, expected[index]));
    assert.deepEqual(rows[first], expected[first], `${name}, step ${first}: ${JSON.stringify(ops[first])}`);
    assert.equal(discovery.kind, "wasm", name);
  }
});

test("discovery keeps one object per context, window and attempt, with the swarm's own fields", async () => {
  let now = 1_792_000_000_000;
  const discovery = await coreDiscovery(() => now);
  const pubkey = "c".repeat(64), key = "b".repeat(64);
  const context = discovery.context("main", "main:0");
  assert.equal(discovery.demand("main", "main:0", key), context);
  assert.equal(discovery.contexts.get("main"), context);
  assert.deepEqual(context.keys, [key]);
  discovery.hint(pubkey, [key], "ticket");
  const found = discovery.choose(() => true, () => true, true);
  assert.equal(found.context, context);
  assert.deepEqual(found.candidate, { pubkey, have: [key], ticket: "ticket", at: now });
  const attempt = discovery.begin(found);
  const window = discovery.window;
  assert.equal(attempt.window, window);
  assert.equal(window.context, context);
  window.timer = "timer";
  attempt.negotiation = "negotiation";
  const dial = { pubkey };
  discovery.allocated(attempt, dial);
  now += 1000;
  discovery.demand("main", "main:0", "d".repeat(64));
  assert.equal(discovery.window, window);
  assert.equal(window.attempt, attempt);
  assert.equal(window.timer, "timer");
  assert.equal(attempt.negotiation, "negotiation");
  assert.equal(attempt.dial, dial);
  assert.equal(discovery.valid(attempt), true);
  assert.equal(discovery.begin(found), null, "a choice begins once");
  discovery.failed({ pubkey });
  assert.equal(window.attempt, attempt, "only the allocated dial fails the attempt");
  discovery.failed(dial);
  assert.equal(window.attempt, null);
  assert.equal(discovery.valid(attempt), false);
  // A new rendition is a new context; the window keeps the one it opened for.
  const next = discovery.context("main", "main:1");
  assert.notEqual(next, context);
  assert.equal(discovery.window.context, context);
  assert.equal(discovery.current(context), false);
  assert.equal(discovery.verified(context), false);
  assert.equal(discovery.end(window), true);
  assert.equal(discovery.end(window), false);
  discovery.counters.expired++;
  discovery.counters.staleBlocked += 2;
  const counters = discovery.snapshot().counters;
  assert.deepEqual(counters, { checks: 1, replacements: 0, expired: 1, opened: 0, verified: 0, staleHolder: 0, staleBlocked: 2,
    heldMiss: 0, rearmed: 0, victimUnhelpful: 0, victimServing: 0, victimConsumer: 0, unmetNoHint: 0, unmetIneligible: 0 });
});

test("discovery re-arm retains its exact interval and callback guards in JavaScript and WASM", async () => {
  for (const wasm of [false, true]) {
    let now = 0, calls = 0;
    const state = wasm ? await coreDiscovery(() => now) : new NeighbourDiscovery(() => now);
    const key = "a".repeat(64), pubkey = "b".repeat(64);
    const context = state.demand("main", "main:0", key);
    state.hint(pubkey, [key], "ticket");
    const attempt = state.begin(state.choose(() => true, () => true, false));
    assert.equal(state.replaced(attempt, "victim"), true);
    state.end();
    const stale = () => { calls++; return true; };
    now = 19_999;
    assert.equal(state.rearm(context, stale), false);
    assert.equal(calls, 0, "the host callback is not called before the bound");
    now = 20_000;
    assert.equal(state.rearm(context, stale), true);
    assert.equal(state.rearm(context, stale), false);
    assert.equal(calls, 1);
    assert.equal(state.snapshot().replacementRearmMs, 20_000);
    assert.equal(state.snapshot().counters.rearmed, 1);
    if (wasm) assert.equal(state.kind, "wasm", "no fallback hides the new core operation");
  }
});

test("discovery arguments the loader can pass match the JavaScript", async () => {
  const run = (discovery) => {
    const key = "b".repeat(64), peers = ["c", "d", "e"].map((value) => value.repeat(64));
    const out = [];
    out.push(discovery.context("video", "x"), discovery.demand("main", "r", 7) === undefined, discovery.demand("main", "r", "bad") === undefined);
    discovery.hint(peers[0], "not-a-list", "t");
    discovery.hint(peers[0], [key, 5, null, key, "bad", { key }], "x".repeat(3000));
    discovery.hint(peers[1], [key], 42);
    discovery.hint(peers[2], [key], "");
    discovery.hint(5, [key], "t");
    discovery.hint("bad", [key], "t");
    out.push([...discovery.candidates.values()].map(({ pubkey, have, ticket }) => [pubkey, have, ticket]));
    const context = discovery.demand("main", "r", key);
    for (const pubkey of [peers[0], 5, undefined]) {
      discovery.holderMiss(context, pubkey, key);
      discovery.holderMiss(null, pubkey, key);
      discovery.holderMiss({ mediaType: "main" }, pubkey, key);
      out.push(discovery.stale(context, pubkey), discovery.stale(undefined, pubkey), discovery.suppresses(pubkey));
      discovery.holderAhead(context, pubkey);
      discovery.forget(pubkey);
    }
    out.push(discovery.current({ mediaType: "main" }), discovery.verified(null), discovery.verified({ mediaType: "main" }));
    out.push(discovery.valid(null), discovery.valid({}), discovery.replaced(null, "x"), discovery.end(null), discovery.end({}), discovery.live({}));
    discovery.abandoned(null);
    discovery.failed(undefined);
    discovery.failed(0);
    const found = discovery.choose(() => true, () => true, 1);
    out.push(found && [found.candidate.pubkey, found.key]);
    const attempt = discovery.begin(found);
    out.push(discovery.replaced(attempt, 5), discovery.reserved(), discovery.live(), discovery.snapshot());
    discovery.clear();
    out.push(discovery.snapshot(), discovery.window, discovery.contexts.size);
    return out;
  };
  const now = () => 1_792_000_000_000;
  assert.deepEqual(run(await coreDiscovery(now)), run(new NeighbourDiscovery(now)));
});

test("a callback that throws propagates without retiring the core", async () => {
  const failures = [];
  const discovery = await coreDiscovery(() => 1_792_000_000_000, (error) => failures.push(error));
  discovery.demand("main", "r", "b".repeat(64));
  discovery.hint("c".repeat(64), ["b".repeat(64)], "t");
  assert.throws(() => discovery.choose(() => { throw new Error("host bug"); }, () => true, true), /host bug/);
  assert.throws(() => discovery.choose(() => true, () => { throw new Error("host bug"); }, true), /host bug/);
  assert.equal(discovery.kind, "wasm");
  assert.deepEqual(failures, []);
});

test("a discovery trap hands over to a fresh JavaScript discovery and keeps the counters", async () => {
  const failures = [];
  const core = await loadCore(stubCore(["rs_disc_call"]), { onFailure: (error) => failures.push(error) });
  const discovery = core.neighbourDiscovery(() => 1_792_000_000_000);
  const counters = discovery.counters;
  counters.opened = 3;
  assert.equal(discovery.kind, "wasm");
  const context = discovery.demand("main", "r", "b".repeat(64));
  assert.equal(discovery.kind, "js");
  assert.equal(core.retired, true);
  assert.equal(failures.length, 1);
  assert.ok(failures[0] instanceof WebAssembly.RuntimeError);
  // The fallback answers the call that trapped.
  assert.equal(discovery.contexts.get("main"), context);
  assert.deepEqual(context.keys, ["b".repeat(64)]);
  assert.equal(discovery.counters, counters);
  assert.equal(discovery.snapshot().counters.opened, 3);
  discovery.hint("c".repeat(64), ["b".repeat(64)], "t");
  assert.ok(discovery.choose(() => true, () => true, true));
  assert.equal(failures.length, 1);
  await assert.rejects((async () => { const core = await loadCore(compiled); core.neighbourDiscovery(); core.neighbourDiscovery(); })(), /already has/);
});

test("a core that answers malformed discovery results retires on first use", async () => {
  const failures = [];
  // rs_disc_call returns 0: an empty result, which is not JSON.
  const core = await loadCore(stubCore([]), { onFailure: (error) => failures.push(error) });
  const discovery = core.neighbourDiscovery(() => 1_792_000_000_000);
  assert.equal(discovery.context("main", "r").rendition, "r");
  assert.equal(discovery.kind, "js");
  assert.equal(failures.length, 1);
});

test("every peer budget vector computes identically through WebAssembly", async () => {
  const { encode, runBudgetCase } = await import("../scripts/generate-budget-vectors.mjs");
  const budget = JSON.parse(await readFile(new URL("../core/vectors/peer-budget.json", import.meta.url), "utf8"));
  const failures = [], instance = await loadCore(bytes, { onFailure: (error) => failures.push(error) });
  const wasm = instance.peerBudget();
  assert.ok(wasm, "the module exports the peer budget");
  assert.equal(wasm.kind, "wasm");
  const json = (value) => JSON.parse(JSON.stringify(value));
  for (const entry of budget.cases) {
    assert.deepEqual(json(encode(runBudgetCase(entry, wasm))), entry.expected, `${entry.fn} ${JSON.stringify(entry.input)}`);
  }
  // A host value that cannot be a number throws as the JavaScript does, and is not a trap.
  const geometry = { playableEnd: Symbol("end"), currentTime: 10, originReserveMs: 2000, originFallbackMs: 1200, sustainableMs: Infinity };
  assert.throws(() => wasm.bufferedPeerBudget(geometry), TypeError);
  assert.throws(() => runBudgetCase({ fn: "bufferedPeerBudget", input: geometry }), TypeError);
  assert.deepEqual(failures, []);
  assert.equal(wasm.kind, "wasm");
  // A retired core computes with the JavaScript from then on.
  instance.retire();
  assert.equal(wasm.kind, "js");
  for (const entry of budget.cases) assert.deepEqual(json(encode(runBudgetCase(entry, wasm))), entry.expected);
});

test("a module without the peer budget leaves the JavaScript budget in place", async () => {
  assert.equal((await loadCore(stubCore([]))).peerBudget(), null);
});

test("a trap in the peer budget retires the core and the call returns the JavaScript result", async () => {
  const { createCoreBudget } = await import("../src/browser/core-budget.mjs");
  const reference = await import("../src/browser/peer-budget.mjs");
  const memory = new WebAssembly.Memory({ initial: 1 });
  const trapping = new Proxy({}, { get: (_, name) => name === "memory" ? memory : () => { throw new WebAssembly.RuntimeError("unreachable"); } });
  let retired = false;
  const failures = [], budget = createCoreBudget(trapping, () => retired, (error) => { failures.push(error); retired = true; });
  const geometry = { playableEnd: 14.25, currentTime: 10, originReserveMs: 2000, originFallbackMs: 1200, sustainableMs: Infinity };
  assert.equal(budget.kind, "wasm");
  assert.deepEqual(budget.bufferedPeerBudget(geometry), reference.bufferedPeerBudget(geometry));
  assert.equal(failures.length, 1);
  assert.ok(failures[0] instanceof WebAssembly.RuntimeError);
  assert.equal(budget.kind, "js");
  assert.equal(budget.percentile([3, 1, 2], 0.9), 3);
  assert.equal(failures.length, 1, "a retired core is not called again");
});

test("every startup policy vector computes identically through WebAssembly", async () => {
  const { encode, runStartupCase } = await import("../scripts/generate-startup-vectors.mjs");
  const { STARTUP_EXPORTS } = await import("../src/browser/core-startup.mjs");
  const startup = JSON.parse(await readFile(new URL("../core/vectors/startup-policy.json", import.meta.url), "utf8"));
  const exported = WebAssembly.Module.exports(await WebAssembly.compile(bytes)).map((entry) => entry.name);
  assert.deepEqual(STARTUP_EXPORTS.filter((name) => !exported.includes(name)), []);
  const failures = [], instance = await loadCore(bytes, { onFailure: (error) => failures.push(error) });
  const wasm = instance.startupPolicy();
  assert.ok(wasm, "the module exports the startup policy");
  assert.equal(wasm.kind, "wasm");
  const json = (value) => JSON.parse(JSON.stringify(value));
  for (const entry of startup.cases) {
    assert.deepEqual(json(encode(runStartupCase(entry, wasm))), entry.expected, `${entry.fn} ${JSON.stringify(entry.input)}`);
  }
  // The fallback is returned as given, as the JavaScript returns it.
  const fallback = { service: "unchanged" };
  assert.equal(wasm.projectedServiceMs(NaN, 1, 1, 1, fallback), fallback);
  // A host value that cannot be a number throws as the JavaScript does, and is not a trap.
  assert.throws(() => wasm.headroomShort(Symbol("end"), 0, 2000), TypeError);
  assert.throws(() => runStartupCase({ fn: "headroomShort", input: { coveredEnd: Symbol("end"), target: 0, recovery: 2000 } }), TypeError);
  assert.throws(() => wasm.contiguousCoverage([{ start: 0n, duration: 2 }], 1), TypeError);
  assert.deepEqual(failures, []);
  assert.equal(wasm.kind, "wasm");
  // A retired core computes with the JavaScript from then on.
  instance.retire();
  assert.equal(wasm.kind, "js");
  for (const entry of startup.cases) assert.deepEqual(json(encode(runStartupCase(entry, wasm))), entry.expected);
});

test("a module without the startup policy leaves the JavaScript policy in place", async () => {
  assert.equal((await loadCore(stubCore([]))).startupPolicy(), null);
});

test("a trap in the startup policy retires the core and the call returns the JavaScript result", async () => {
  const { createCoreStartup } = await import("../src/browser/core-startup.mjs");
  const reference = await import("../src/browser/startup-policy.mjs");
  const memory = new WebAssembly.Memory({ initial: 1 });
  const trapping = new Proxy({}, { get: (_, name) => name === "memory" ? memory : () => { throw new WebAssembly.RuntimeError("unreachable"); } });
  let retired = false;
  const failures = [], startup = createCoreStartup(trapping, () => retired, (error) => { failures.push(error); retired = true; });
  const intervals = [{ start: 2, duration: 2 }, { start: 0, duration: 2 }];
  assert.equal(startup.kind, "wasm");
  assert.deepEqual(startup.contiguousCoverage(intervals, 1), reference.contiguousCoverage(intervals, 1));
  assert.equal(failures.length, 1);
  assert.ok(failures[0] instanceof WebAssembly.RuntimeError);
  assert.equal(startup.kind, "js");
  assert.equal(startup.headroomReleases(2000, 2000, true), false);
  assert.equal(failures.length, 1, "a retired core is not called again");
});

test("a core that answers an impossible coverage retires and the call returns the JavaScript result", async () => {
  const { createCoreStartup } = await import("../src/browser/core-startup.mjs");
  const reference = await import("../src/browser/startup-policy.mjs");
  const intervals = [{ start: 0, duration: 2 }, { start: 2, duration: 2 }];
  // An index past the intervals would otherwise reach the shell as an undefined row.
  for (const answer of [[1, 0, 4, 2, 0, 2], [1, 0, 4, 3, 0, 1, 2], [1, 0, 4, 1.5, 0], [1, 0, 4, 1, -1]]) {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const exports = { memory, rs_alloc: () => 1024, rs_free: () => {},
      rs_startup_coverage: () => { new Float64Array(memory.buffer, 2048, answer.length).set(answer); return 2048; } };
    let retired = false;
    const failures = [], startup = createCoreStartup(exports, () => retired, (error) => { failures.push(error); retired = true; });
    assert.deepEqual(startup.contiguousCoverage(intervals, 1), reference.contiguousCoverage(intervals, 1), JSON.stringify(answer));
    assert.equal(failures.length, 1, JSON.stringify(answer));
    assert.equal(startup.kind, "js");
  }
});
