// The Rust multi-holder Transfer and framing 2 through the WebAssembly
// module: ranged requests between real core links over in-memory channels,
// with the module's scheduler deciding who sends which pieces.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadCore } from "../src/browser/core-wasm.mjs";
import { commitmentPieceSize } from "../src/browser/segment-commitment.mjs";
import { stubCore } from "./core-stub.mjs";

const path = process.env.RELAYSWARM_CORE_WASM
  ? resolve(process.env.RELAYSWARM_CORE_WASM) : new URL("../src/browser/relayswarm-core.wasm", import.meta.url);
const compiled = await WebAssembly.compile(await readFile(path));
const KEY = "b".repeat(64);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

class Channel extends EventTarget {
  readyState = "open";
  ordered = true;
  maxRetransmits = null;
  maxPacketLifeTime = null;
  bufferedAmount = 0;
  peer = null;
  send(data) {
    const copy = typeof data === "string" ? data : data.slice(0);
    queueMicrotask(() => this.peer?.dispatchEvent(new MessageEvent("message", { data: copy })));
  }
  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }
}
class PC extends EventTarget { close() { this.closed = true; } }

function object(size) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 131 + 17) % 251;
  return bytes;
}
function commitment(bytes) {
  const pieceSize = commitmentPieceSize(bytes.length), pieces = [];
  for (let at = 0; at < bytes.length; at += pieceSize) pieces.push(digest(bytes.subarray(at, at + pieceSize)));
  return { size: bytes.length, sha256: digest(bytes), pieces, pieceSize };
}

/** A requesting link wired to a holder link that serves `serve(key)`. */
function pair(core, serve) {
  const near = new Channel(), far = new Channel();
  near.peer = far; far.peer = near;
  const requester = core.peerLink({ pubkey: "holder", channel: near, pc: new PC(), maxSegmentBytes: 1 << 24 });
  core.peerLink({ pubkey: "viewer", channel: far, pc: new PC(), maxSegmentBytes: 1 << 24, onRequest: async (_link, key) => serve(key) });
  return requester;
}

/** Carry out a transfer's commands until it delivers or fails. */
async function drive(transfer, state, { links, origin, now = 1_000 }) {
  const log = [];
  let delivered = null, failed = false;
  const queue = [state];
  while (queue.length) {
    const current = queue.shift();
    assert.ok(current, "the module did not fail");
    for (const command of current.commands) {
      log.push(command.t === "request" ? `${command.t}:${command.peer}:${command.p}` : command.t === "origin" ? `origin:${command.p}` : `${command.t}${command.peer ?? ""}`);
      if (command.t === "deliver") delivered = current.bytes;
      if (command.t === "fail") failed = true;
      if (command.t === "request") {
        const { start, end } = command.range;
        const bytes = await links.get(command.peer).request(KEY, 5_000, { range: { start, end, objectSize: transfer.size }, expectedSize: transfer.rangeBytes(command.range) });
        queue.push(bytes ? transfer.core.delivered(now, command.peer, command.range, bytes) : transfer.core.failed(now, command.peer));
      }
      if (command.t === "origin") queue.push(transfer.core.delivered(now, "origin", command.range, origin(command.range)));
    }
  }
  return { log, delivered, failed };
}

function setup(core, bytes, options = {}) {
  const c = commitment(bytes);
  const handle = core.transfer({ size: c.size, sha256: c.sha256, pieces: c.pieces, deadline: 1_000 + 10_000, maxHolders: 3, originReserveMs: 2_000, ...options });
  assert.ok(handle, "the module has a scheduler");
  const rangeBytes = ({ start, end }) => Math.min(end * c.pieceSize, c.size) - start * c.pieceSize;
  const slice = ({ start, end }) => bytes.slice(start * c.pieceSize, Math.min(end * c.pieceSize, c.size));
  return { transfer: { core: handle, size: c.size, rangeBytes }, slice };
}

test("two holders and the module's scheduler deliver a verified object over ranged requests", async () => {
  const failures = [], core = await loadCore(compiled, { onFailure: (error) => failures.push(error) });
  const bytes = object(5 * 65_536 + 1_000);
  const { transfer, slice } = setup(core, bytes);
  const links = new Map([[1, pair(core, () => bytes)], [2, pair(core, () => bytes)]]);
  const state = transfer.core.start(1_000, { peers: [[1, 50, 200], [2, 50, 200]], origin: [100, 500] });
  const { log, delivered } = await drive(transfer, state, { links, origin: slice });
  assert.ok(log.some((entry) => entry.startsWith("request:1:")) && log.some((entry) => entry.startsWith("request:2:")), log.join(" "));
  assert.ok(!log.some((entry) => entry.startsWith("origin:")), "origin is not needed on time");
  assert.deepEqual(delivered, bytes);
  assert.deepEqual(failures, []);
  transfer.core.free();
});

test("a holder serving altered bytes is banned and its pieces come from the other holder", async () => {
  const core = await loadCore(compiled);
  const bytes = object(4 * 65_536), altered = bytes.slice();
  altered[3 * 65_536 + 5] ^= 0xff;
  const { transfer, slice } = setup(core, bytes);
  const links = new Map([[1, pair(core, () => bytes)], [2, pair(core, () => altered)]]);
  const state = transfer.core.start(1_000, { peers: [[1, 50, 200], [2, 50, 200]], origin: [100, 500] });
  const { log, delivered } = await drive(transfer, state, { links, origin: slice });
  assert.ok(log.includes("ban2"), log.join(" "));
  assert.deepEqual(delivered, bytes);
});

test("peers that would be late hand the tail to a ranged origin fetch", async () => {
  const core = await loadCore(compiled);
  const bytes = object(675_108);
  const { transfer, slice } = setup(core, bytes, { deadline: 1_000 + 1_860 + 2_000 });
  const links = new Map([[1, pair(core, () => bytes)]]);
  const state = transfer.core.start(1_000, { peers: [[1, 700, 190]], origin: [150, 1_000] });
  assert.equal(state.late, false);
  const { log, delivered } = await drive(transfer, state, { links, origin: slice });
  const last = commitment(bytes).pieces.length;
  assert.ok(log.some((entry) => entry.startsWith("origin:") && entry.endsWith(`,${last}`)), log.join(" "));
  assert.deepEqual(delivered, bytes);
});

test("progress too slow for the floor abandons the peer and moves its pieces", async () => {
  const core = await loadCore(compiled);
  const bytes = object(6 * 65_536);
  const { transfer } = setup(core, bytes, { deadline: 1_000 + 4_000 });
  const state = transfer.core.start(1_000, { peers: [[1, null, 200], [2, null, 200]], origin: [100, 500], sharedFirstByteMs: 50 });
  const slow = state.commands.find((command) => command.t === "request" && command.peer === 2);
  assert.ok(slow, JSON.stringify(state.commands));
  const commands = [];
  for (const [at, received] of [[1_050, 1_000], [1_300, 2_000], [1_500, 3_000]]) commands.push(...transfer.core.progress(at, 2, received).commands);
  assert.ok(commands.some((command) => command.t === "abandon" && command.peer === 2), JSON.stringify(commands));
  assert.ok(!commands.some((command) => command.t === "request" && command.peer === 2), "no more work for the slow peer");
  transfer.core.free();
});

test("a module without a scheduler offers no transfer", async () => {
  const core = await loadCore(await WebAssembly.compile(stubCore([])));
  assert.equal(core.transfer({ size: 1, sha256: "a".repeat(64), pieces: ["a".repeat(64)], deadline: 1, maxHolders: 3, originReserveMs: 0 }), null);
});

test("pieces that do not fit the size are refused", async () => {
  const core = await loadCore(compiled);
  assert.equal(core.transfer({ size: 200_000, sha256: "a".repeat(64), pieces: ["a".repeat(64)], deadline: 1, maxHolders: 3, originReserveMs: 0 }), null);
});

async function probeCore({ legacy = false, withoutPeerOnly = false, withoutExclusiveOrigin = false, withoutAdaptive = false } = {}) {
  const instantiate = WebAssembly.instantiate, failures = [];
  let supported = false, allocations = 0;
  WebAssembly.instantiate = async (...args) => {
    const instance = await instantiate(...args);
    if (args[0] !== compiled) return instance;
    supported = Boolean(instance.exports.rs_xfer_capabilities?.() & 1);
    const exports = { ...instance.exports };
    const originalNew = exports.rs_xfer_new;
    exports.rs_xfer_new = (...args) => { allocations++; return originalNew(...args); };
    if (legacy) delete exports.rs_xfer_capabilities;
    else if (withoutAdaptive) exports.rs_xfer_capabilities = () => instance.exports.rs_xfer_capabilities() & ~8;
    else if (withoutPeerOnly) exports.rs_xfer_capabilities = () => (instance.exports.rs_xfer_capabilities?.() ?? 0) & ~2;
    else if (withoutExclusiveOrigin) exports.rs_xfer_capabilities = () => (instance.exports.rs_xfer_capabilities?.() ?? 0) & ~4;
    return { exports };
  };
  try {
    return { core: await loadCore(compiled, { onFailure: error => failures.push(error) }), failures, supported, get allocations() { return allocations; } };
  } finally { WebAssembly.instantiate = instantiate; }
}

test("a shared fast rate cannot enlarge a bounded refresh before its own verified piece", async () => {
  const { core, failures, supported } = await probeCore();
  assert.equal(supported, true, "rebuild the committed WASM for explicitly bounded probes");
  const bytes = object(6 * 1024 * 1024);
  const { transfer, slice } = setup(core, bytes, { deadline: 1_800, originReserveMs: 0 });
  try {
    const initial = transfer.core.start(1_000, { peers: [[1, 100, null]], origin: [0, 20_000],
      sharedFirstByteMs: 100, sharedRate: 20_000, probePeers: [1] });
    assert.deepEqual(initial.commands.filter(command => command.t === "request").map(command => command.p), [[0, 1]]);
    assert.deepEqual(initial.commands.filter(command => command.t === "origin").map(command => command.p), [[1, 64]],
      "the remaining 6MiB object is not queued behind the uncalibrated route");
    const progress = transfer.core.progress(1_100, 1, 1);
    assert.ok(!progress.commands.some(command => command.t === "request"));
    const unsolicited = transfer.core.delivered(1_110, 1, { start: 1, end: 2 }, slice({ start: 1, end: 2 }));
    assert.ok(!unsolicited.commands.some(command => command.t === "request"));
    const accepted = transfer.core.delivered(1_120, 1, { start: 0, end: 1 }, slice({ start: 0, end: 1 }));
    assert.ok(accepted.commands.some(command => command.t === "request" && command.peer === 1),
      "freshly verified data can unlock the existing measured rebalance");
    assert.ok(accepted.commands.filter(command => command.t === "request").every(command => command.p[1] - command.p[0] <= 4));
    assert.deepEqual(failures, []);
  } finally { transfer.core.free(); core.retire(); }
});

test("unsupported peer-only mode declines before allocation and preserves the ordinary mixed core", async () => {
  const tracked = await probeCore({ withoutPeerOnly: true }), bytes = object(200_000), c = commitment(bytes);
  const options = { size: c.size, sha256: c.sha256, pieces: c.pieces, deadline: 11_000, maxHolders: 3, originReserveMs: 0 };
  try {
    assert.equal(tracked.core.transfer({ ...options, peerOnly: true }), null);
    assert.equal(tracked.allocations, 0, "old modules do not allocate an ambiguous origin-backed transfer");
    assert.equal(tracked.core.retired, false);
    const mixed = tracked.core.transfer(options);
    try {
      const initial = mixed.start(1_000, { peers: [], origin: [0, 1_000] });
      const request = initial.commands.find(command => command.t === "origin");
      const result = mixed.delivered(1_010, "origin", request.range, bytes);
      assert.ok(result.finished);
      assert.deepEqual(result.bytes, bytes);
      assert.deepEqual(tracked.failures, []);
    } finally { mixed.free(); }
  } finally { tracked.core.retire(); }
});

test("exclusive origin requires its explicit capability before allocation and preserves legacy mixed transfers", async () => {
  const tracked = await probeCore({ withoutExclusiveOrigin: true }), bytes = object(200_000), c = commitment(bytes);
  const options = { size: c.size, sha256: c.sha256, pieces: c.pieces, deadline: 11_000, maxHolders: 3, originReserveMs: 0 };
  try {
    assert.equal(tracked.core.transfer({ ...options, exclusiveOrigin: true }), null);
    assert.equal(tracked.allocations, 0, "an older module cannot silently duplicate an exclusive origin range");
    assert.equal(tracked.core.retired, false);
    const mixed = tracked.core.transfer({ ...options, exclusiveOrigin: false });
    try {
      const initial = mixed.start(1_000, { peers: [], origin: [0, 1_000] });
      const request = initial.commands.find(command => command.t === "origin");
      const result = mixed.delivered(1_010, "origin", request.range, bytes);
      assert.ok(result.finished); assert.deepEqual(result.bytes, bytes);
    } finally { mixed.free(); }
    assert.deepEqual(tracked.failures, []);
  } finally { tracked.core.retire(); }
});

test("exclusive origin rejects nonboolean or peer-only combinations before allocation", async () => {
  const tracked = await probeCore(), bytes = object(1_024), c = commitment(bytes);
  const options = { size: c.size, sha256: c.sha256, pieces: c.pieces, deadline: 11_000, maxHolders: 3, originReserveMs: 0 };
  try {
    for (const exclusiveOrigin of [null, 1, "true", {}, []])
      assert.equal(tracked.core.transfer({ ...options, exclusiveOrigin }), null);
    assert.equal(tracked.core.transfer({ ...options, exclusiveOrigin: true, peerOnly: true }), null);
    assert.equal(tracked.allocations, 0);
    assert.equal(tracked.core.retired, false);
  } finally { tracked.core.retire(); }
});

test("a corrupt or cancelled probe never unlocks further work through the real module", async () => {
  const core = await loadCore(compiled), bytes = object(6 * 1024 * 1024);
  try {
    for (const corrupt of [false, true]) {
      const { transfer, slice } = setup(core, bytes, { deadline: 10_000, originReserveMs: 0 });
      try {
        const initial = transfer.core.start(1_000, { peers: [[1, 100, null]], origin: [0, 20_000], sharedRate: 20_000, probePeers: [1] });
        assert.deepEqual(initial.commands.filter(command => command.t === "request").map(command => command.p), [[0, 1]]);
        if (!corrupt) transfer.core.failed(1_100, 1);
        const response = slice({ start: 0, end: 1 });
        if (corrupt) response[0] ^= 1;
        const state = transfer.core.delivered(1_120, 1, { start: 0, end: 1 }, response);
        assert.ok(!state.commands.some(command => command.t === "request" && command.peer === 1));
        if (corrupt) assert.ok(state.commands.some(command => command.t === "ban" && command.peer === 1));
      } finally { transfer.core.free(); }
    }
  } finally { core.retire(); }
});

test("an older module safely skips bounded probes while retaining origin and ordinary holders", async () => {
  const { core, failures, supported } = await probeCore({ legacy: true });
  assert.equal(supported, true, "the compatibility test hides only the optional capability from the current module");
  const bytes = object(6 * 1024 * 1024);
  try {
    for (const ordinary of [false, true]) {
      const { transfer } = setup(core, bytes, { deadline: 1_800, originReserveMs: 0 });
      try {
        const state = transfer.core.start(1_000, { peers: [[1, 100, null], ...(ordinary ? [[2, 100, 20_000]] : [])],
          origin: [0, 20_000], sharedRate: 20_000, probePeers: [1] });
        assert.ok(state, "absence of an optional cap does not retire the module");
        assert.ok(!state.commands.some(command => command.t === "request" && command.peer === 1));
        if (ordinary) assert.ok(state.commands.some(command => command.t === "request" && command.peer === 2));
        else assert.deepEqual(state.commands.filter(command => command.t === "origin").map(command => command.p), [[0, 64]]);
        assert.deepEqual(failures, []);
      } finally { transfer.core.free(); }
    }
  } finally { core.retire(); }
});

test("adaptive scheduling gives a slow holder the short signed tail and keeps HTTP disjoint", async () => {
  const core = await loadCore(compiled);
  const bytes = object(10 * 65536 + 8192);
  for (const rate of [null, 20]) {
    const { transfer, slice } = setup(core, bytes, { deadline: 1600, originReserveMs: 0, adaptiveOrigin: true });
    const handle = transfer.core;
    try {
      const initial = handle.start(1000, { peers: [[1, 25, rate]], origin: [0, 2000], probePeers: rate === null ? [1] : [] });
      const peer = initial.commands.find(c => c.t === "request");
      assert.deepEqual(peer?.p, [10, 11]);
      const commands = [...initial.commands];
      let delivered;
      const owners = new Set();
      while (commands.length) {
        const command = commands.shift();
        if (command.t === "deliver") { delivered = true; continue; }
        if (!command.p) continue;
        for (let i = command.p[0]; i < command.p[1]; i++) {
          assert(!owners.has(i), "an issued piece must have only one owner");
          owners.add(i);
        }
        const result = handle.delivered(1100, command.peer ?? "origin", command.range, slice(command.range));
        commands.push(...result.commands);
      }
      assert.equal(owners.size, 11);
      assert.ok(delivered);
    } finally { handle.free(); }
  }
});

test("adaptive tail loss repairs only missing pieces and preserves the absolute deadline", async () => {
  const core = await loadCore(compiled);
  for (const reason of ["closed", "corrupt", "deadline"]) {
    const bytes = object(10 * 65536 + 8192);
    const { transfer, slice } = setup(core, bytes, { deadline: 1600, originReserveMs: 0, adaptiveOrigin: true });
    const handle = transfer.core;
    try {
      const initial = handle.start(1000, { peers: [[1, 25, 20]], origin: [0, 2000] });
      const prefix = initial.commands.find(c => c.t === "origin");
      const peer = initial.commands.find(c => c.t === "request");
      assert.deepEqual(prefix?.p, [0, 10]);
      assert.deepEqual(peer?.p, [10, 11]);
      handle.delivered(1100, "origin", prefix.range, slice(prefix.range));
      const broken = slice(peer.range); broken[0] ^= 1;
      const result = reason === "deadline" ? handle.tick(1600) : reason === "closed" ? handle.failed(1200, 1)
        : handle.delivered(1200, 1, peer.range, broken);
      const repair = result.commands.find(c => c.t === "origin");
      assert.deepEqual(repair?.p, [10, 11]);
      assert.equal(result.commands.some(c => c.t === "ban"), reason === "corrupt");
      const done = handle.delivered(1650, "origin", repair.range, slice(repair.range));
      assert.ok(done.commands.some(c => c.t === "deliver"));
      assert.deepEqual(new Uint8Array(done.bytes), bytes);
    } finally { handle.free(); }
  }
});

test("adaptive transfers require an explicit capability before allocation", async () => {
  const tracked = await probeCore({ withoutAdaptive: true });
  const c = commitment(object(65536 + 8192));
  const options = { ...c, deadline: 2000, maxHolders: 2, originReserveMs: 200 };
  assert.equal(tracked.core.transfer({ ...options, adaptiveOrigin: true }), null);
  assert.equal(tracked.allocations, 0);
  const legacy = tracked.core.transfer(options);
  assert.ok(legacy);
  legacy.free();
  tracked.core.retire();
});

test("adaptive probes can refill from a bounded queue while the HTTP prefix runs", async () => {
  const core = await loadCore(compiled), bytes = object(36 * 65536 + 8192);
  for (const outcome of ["fast", "deadline", "http-first"]) {
    const { transfer, slice } = setup(core, bytes, { deadline: 1600, originReserveMs: 0, adaptiveOrigin: true });
    const handle = transfer.core;
    try {
      const first = handle.start(1000, { peers: [[1, null, null]], probePeers: [1], origin: [0, 4000] });
      const prefix = first.commands.find(c => c.t === "origin"), probe = first.commands.find(c => c.t === "request");
      assert.deepEqual(prefix.p, [0, 20], "at most four unissued batches plus the probe");
      assert.deepEqual(probe.p, [36, 37]);
      const answer = (at, c) => handle.delivered(at, c.peer ?? "origin", c.range, slice(c.range));
      let final;
      if (outcome === "fast") {
        const seen = new Set();
        let next = probe;
        for (let i = 0; next; i++) {
          assert(i < 5);
          assert(next.p[1] - next.p[0] <= 4);
          for (let j = next.p[0]; j < next.p[1]; j++) {
            assert(j >= prefix.p[1] && !seen.has(j));
            seen.add(j);
          }
          const state = answer(1002 + 20 * i, next);
          assert(!state.commands.some(c => c.t === "origin"));
          next = state.commands.find(c => c.t === "request");
        }
        assert.equal(seen.size, 17);
        final = answer(1450, prefix);
      } else if (outcome === "deadline") {
        assert(handle.tick(1600).commands.some(c => c.t === "cancel"));
        const state = answer(1610, prefix);
        const repairs = state.commands.filter(c => c.t === "origin");
        assert.deepEqual(repairs.map(c => c.p), [[20, 36], [36, 37]]);
        for (const c of repairs) final = answer(1650, c);
      } else {
        const queued = answer(1100, prefix).commands.find(c => c.t === "origin");
        assert.deepEqual(queued.p, [20, 36]);
        assert.deepEqual(answer(1105, probe).commands, []);
        final = answer(1400, queued);
      }
      assert(final.commands.some(c => c.t === "deliver"));
      assert.deepEqual(new Uint8Array(final.bytes), bytes);
    } finally { handle.free(); }
  }
});
