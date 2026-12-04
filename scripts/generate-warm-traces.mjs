// Generate core/vectors/warm-ahead-traces.json: scripted runs of the real
// warm-ahead engine (src/browser/warm-ahead.mjs) through test/warm-ahead-traces.mjs.
// They characterise its job lifecycle (admission, authorisation, supply
// decisions, loads, verification, reuse, deadlines, cancellation and the
// startup reservoir) before any of it moves to the Rust core. Deterministic:
// a fake clock and scripted host answers, so a rerun writes the same file.
// test/proto-vectors.test.mjs replays every trace and fails on any difference.

import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runWarmTrace } from "../test/warm-ahead-traces.mjs";

const play = (sn) => ({ op: "play", sn });
const respond = (request, outcome) => ({ op: "respond", request, ...(outcome ? { outcome } : {}) });
const advance = (ms) => ({ op: "advance", ms });

/** The scripted cases: steady prefetch first, then the startup reservoir. */
export function warmTraceCases() {
  return [
    { name: "steady prefetch verifies the next fragment and serves it from the cache",
      options: { steady: true, reuseBudget: 25 }, ops: [play(0), respond(0), respond(1), play(1), advance(25), advance(8_000)] },
    { name: "a zero reuse budget starts origin beside the cache check and the cache wins",
      options: { steady: true }, ops: [play(0), respond(0), respond(1), play(1), advance(100)] },
    { name: "a genuine load of the warming fragment coalesces, promotes and completes from it",
      options: { steady: true }, ops: [play(0), respond(0), play(1), respond(1), advance(8_000)] },
    { name: "a promoted job whose only waiter aborts is cancelled",
      options: { steady: true }, ops: [play(0), respond(0), play(1), { op: "abort", player: 1 }, advance(100)] },
    { name: "the job deadline cancels unpromoted work and the queue moves on",
      options: { steady: true }, ops: [play(0), respond(0), advance(7_999), advance(1), advance(8_000)] },
    { name: "a body that fails verification is rejected and never cached",
      options: { steady: true, corrupt: [1] }, ops: [play(0), respond(0), respond(1), play(1), advance(100)] },
    { name: "a failed warm load reaches the coalesced genuine player",
      options: { steady: true }, ops: [play(0), respond(0), play(1), respond(1, "error"), advance(100)] },
    { name: "a supply refusal yields, is declined and returns once through HAVE",
      options: { steady: true, prefetch: { 1: [false, true] } }, ops: [play(0), respond(0), { op: "have", keys: [1] }, respond(1), respond(2), advance(100)] },
    { name: "a reconsidered refusal is final",
      options: { steady: true, prefetch: { 1: false } }, ops: [play(0), respond(0), { op: "have", keys: [1] }, respond(1), { op: "have", keys: [1] }, advance(100)] },
    { name: "a lease yield lapses at its deadline",
      options: { steady: true, prefetch: { 1: "lease", 2: "lease" } }, ops: [play(0), respond(0), advance(8_000), advance(100)] },
    { name: "a refused reservation rejects the job before any load",
      options: { steady: true, reserve: false }, ops: [play(0), respond(0), advance(100)] },
    { name: "an oversized permit is rejected before any reservation",
      options: { steady: true, sizes: { 1: 24 * 1024 * 1024 + 1 } }, ops: [play(0), respond(0), advance(100)] },
    { name: "nothing warms while the host disallows it",
      options: { steady: true }, ops: [{ op: "allowed", value: false }, play(0), respond(0), advance(100), { op: "allowed", value: true }, play(1)] },
    { name: "without steady mode or startup nothing warms",
      options: { steady: false }, ops: [play(0), respond(0), play(1), respond(1)] },
    { name: "clear during a held authorisation discards the job",
      options: { steady: true, hold: { authorise: true } }, ops: [play(0), { op: "clear" }, { op: "authorise", sn: 1 }, respond(0), advance(100)] },
    { name: "a held authorisation that rejects counts a rejection",
      options: { steady: true, hold: { authorise: true } }, ops: [play(0), { op: "authorise", sn: 1, reject: true }, respond(0), advance(100)] },
    { name: "a held authorisation that rejects after a clear is a cancellation, not a rejection",
      options: { steady: true, hold: { authorise: true } }, ops: [play(0), { op: "clear" }, { op: "authorise", sn: 1, reject: true }, respond(0), advance(100)] },
    { name: "a held verification that rejects after a clear is a cancellation, not a rejection",
      options: { steady: true, hold: { verify: true } }, ops: [play(0), respond(0), respond(1), { op: "clear" }, { op: "verify", sn: 1, reject: true }, advance(100)] },
    { name: "a body that outgrows its permit aborts the job before any read of its work mark",
      options: { steady: true, reenter: [{ host: "loaderAbort", at: 1, act: "mark", request: 1 }] },
      ops: [play(0), { op: "progress", request: 1, loaded: 5 }, respond(0), advance(100)] },
    { name: "a held verification completes after its genuine waiter arrives",
      options: { steady: true, hold: { verify: true } }, ops: [play(0), respond(0), respond(1), play(1), { op: "verify", sn: 1 }, advance(100)] },
    { name: "the work mark describes live steady work and nothing once it is cached",
      options: { steady: true }, ops: [play(0), { op: "mark", request: 1, method: "work" }, play(1),
        { op: "mark", request: 1, method: "work" }, respond(1), { op: "mark", request: 1, method: "work" }] },
    { name: "a reconsidered job can be abandoned before a genuine load claims it",
      options: { steady: true, prefetch: { 1: [false, true] } }, ops: [play(0), respond(0), { op: "have", keys: [1] }, respond(1),
        { op: "mark", request: 2, method: "work" }, { op: "mark", request: 2, method: "abandon" }, { op: "mark", request: 2, method: "abandon" }, advance(100)] },
    { name: "speculation defers when promoted work loses its reuse headroom during authorisation",
      options: { steady: true, reuseBudget: 25, hold: { authorise: true } }, ops: [play(0), { op: "authorise", sn: 1 }, respond(0), play(1),
        { op: "budget", value: 0 }, { op: "authorise", sn: 2 }, respond(1), advance(25), { op: "budget", value: 25 }, play(3), advance(100)] },
    { name: "contains reports warm and planned positions only",
      options: { steady: true }, ops: [play(0), { op: "contains", time: 1 }, { op: "contains", time: 2.5 }, respond(0), respond(1),
        { op: "contains", time: 2.5 }, { op: "contains", time: 99 }] },
    { name: "startup holds the first fragment and releases on headroom",
      options: { startup: 1.3 }, ops: [play(0), respond(0), respond(1), respond(2), advance(100)] },
    { name: "startup waits for the commit hook and releases after it accepts",
      options: { startup: 1.3, commit: true }, ops: [play(0), respond(0), respond(1), { op: "commit", accept: true }, advance(100)] },
    { name: "a refused startup commit fails startup",
      options: { startup: 1.3, commit: true }, ops: [play(0), respond(0), respond(1), { op: "commit", accept: false }, advance(100)] },
    { name: "a first fragment that fails verification fails startup",
      options: { startup: 1.3, corrupt: [0] }, ops: [play(0), respond(0), advance(100), play(1)] },
    { name: "an origin error on the first fragment fails startup",
      options: { startup: 1.3 }, ops: [play(0), respond(0, "error"), advance(100), play(1)] },
    { name: "a commit hook that never answers fails at the startup deadline",
      options: { startup: 1.3, commit: true }, ops: [play(0), respond(0), respond(1), advance(11_900), advance(100), play(1)] },
    { name: "with a recovery need beyond the horizon the reservoir hops one future per poll and fails at the deadline",
      options: { startup: 2.5, recovery: 60_000 }, ops: [play(0), respond(0), advance(11_900), advance(100), play(1)] },
    { name: "a large recovery need releases in the late window once coverage holds",
      options: { startup: 1.3, recovery: 60_000 }, ops: [play(0), respond(0), respond(1), advance(8_900), advance(100)] },
    { name: "a full reservoir with nothing in flight releases on capacity",
      options: { startup: 1.3, recovery: 60_000 }, ops: [play(0), respond(0), respond(1), respond(2), advance(100), respond(3), advance(100)] },
    { name: "two verified futures short of headroom extend to a fourth slot and release on headroom",
      options: { startup: 1.3, recovery: 6_000 }, ops: [play(0), respond(0), respond(1), respond(2), advance(100), respond(3), advance(100)] },
    { name: "measured source timing admits a startup future after its fresh permit",
      options: { startup: 2.5, recovery: 1_000 }, ops: [play(0), advance(200), respond(0), advance(300), respond(1), advance(100)] },
    { name: "the startup marks expose the reservoir to the peer path until release",
      options: { startup: 1.3 }, ops: [play(0), respond(0), { op: "mark", request: 1, method: "startupDependency" },
        { op: "mark", request: 1, method: "work" }, respond(1), { op: "mark", request: 1, method: "startupDependency" }] },
    { name: "a load from another rendition during startup clears before the startup target is asked again",
      options: { startup: 1.3 }, ops: [play(0), respond(0), { op: "play", sn: 1, level: 1 }, respond(1), advance(100)] },
    { name: "a caller abort cancels the startup reservoir",
      options: { startup: 1.3 }, ops: [play(0), { op: "abort", player: 0 }, respond(0), advance(100), play(1)] },
    { name: "a target that becomes unavailable cancels startup",
      options: { startup: 1.3 }, ops: [play(0), { op: "target", value: null }, respond(0), advance(100), play(1)] },
    { name: "a held startup authorisation rechecks after a future verifies",
      options: { startup: 1.3, hold: { authorise: true } }, ops: [play(0), { op: "authorise", sn: 0 }, respond(0),
        { op: "authorise", sn: 1 }, respond(1), { op: "authorise", sn: 0 }, { op: "authorise", sn: 1 }, advance(100)] },
    // Re-entrant and throwing hosts: each acts inside one host call, so the
    // guards re-checked after host calls decide what happens next.
    { name: "a clear inside the supply decision discards the authorised job",
      options: { steady: true, reenter: [{ host: "prefetch", at: 1, act: "clear" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a new demand inside authorisation cancels the job and plans from the new fragment",
      options: { steady: true, reenter: [{ host: "authorise", at: 1, act: "play", sn: 4 }] }, ops: [play(0), respond(0), respond(1), respond(2), advance(100)] },
    { name: "a player abort inside the reservation leaves the job running",
      options: { steady: true, reenter: [{ host: "reserve", at: 1, act: "abort", player: 0 }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a new demand inside the pump's admission check stops the stale admission",
      options: { steady: true, reenter: [{ host: "allowed", at: 2, act: "play", sn: 4 }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a demand set and withdrawn inside the pump's admission check, from no demand, leaves admission current",
      options: { steady: true, reenter: [{ host: "allowed", at: 1, act: "abort", player: 0 },
        { host: "allowed", at: 2, act: "play", sn: 4 }, { host: "allowed", at: 2, act: "abort", player: 1 }] },
      ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a new demand inside a HAVE reconsideration's allowed() check drops the stale reconsideration",
      options: { steady: true, prefetch: { 1: [false, true] }, reenter: [{ host: "allowed", at: 12, act: "play", sn: 1 }] },
      ops: [play(0), { op: "have", keys: [1] }, respond(1), respond(0), advance(100)] },
    { name: "a new demand inside the promoted job's reuse budget check stops headroom",
      options: { steady: true, reuseBudget: 25, reenter: [{ host: "reuseBudget", at: 1, act: "play", sn: 1 }] },
      ops: [play(0), respond(0), play(1), respond(1), advance(100)] },
    { name: "a host that stops allowing during admission ends the job before supply",
      options: { steady: true, reenter: [{ host: "allowed", at: 3, act: "disallow" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a next() that throws at demand plans nothing for that load",
      options: { steady: true, reenter: [{ host: "next", at: 1, act: "throw" }] }, ops: [play(0), respond(0), play(1), advance(100)] },
    { name: "an authorisation that throws rejects the job and the queue moves on",
      options: { steady: true, reenter: [{ host: "authorise", at: 1, act: "throw" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a supply decision that throws neither proceeds nor yields",
      options: { steady: true, reenter: [{ host: "prefetch", at: 1, act: "throw" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a clear inside verification discards the verified body",
      options: { steady: true, reenter: [{ host: "verify", at: 1, act: "clear" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a clear inside onVerified leaves the verified fragment cached and a later load reuses it",
      options: { steady: true, reenter: [{ host: "onVerified", at: 1, act: "clear" }] }, ops: [play(0), respond(0), respond(1), play(1), advance(100)] },
    { name: "a clear inside the reuse budget check cancels the promoted job",
      options: { steady: true, reuseBudget: 25, reenter: [{ host: "reuseBudget", at: 1, act: "clear" }] }, ops: [play(0), respond(0), play(1), respond(1), advance(100)] },
    { name: "a startup target that throws fails startup",
      options: { startup: 1.3, reenter: [{ host: "target", at: 2, act: "throw" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a recovery that throws fails startup as invalid",
      options: { startup: 1.3, reenter: [{ host: "recovery", at: 1, act: "throw" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a clear inside the release's authority batch cancels startup",
      options: { startup: 1.3, reenter: [{ host: "authorise", at: 3, act: "clear" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a player abort inside onReuse cancels the startup release",
      options: { startup: 1.3, reenter: [{ host: "onReuse", at: 1, act: "abort", player: 0 }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "a target moved inside the commit hook needs fresh coverage before release",
      options: { startup: 1.3, commit: true, reenter: [{ host: "commit", at: 1, act: "target", value: 3.5 }] },
      ops: [play(0), respond(0), respond(1), { op: "commit", accept: true }, advance(100)] },
    { name: "a player abort during a reconsidered row's re-parse drops the stale plan",
      options: { steady: true, prefetch: { 1: [false, true] }, reenter: [{ host: "next", at: 2, act: "abort", player: 0 }] },
      ops: [play(0), { op: "have", keys: [1] }, respond(1), advance(100)] },
    { name: "a clear inside the commit hook cancels startup before the hook answers",
      options: { startup: 1.3, commit: true, reenter: [{ host: "commit", at: 1, act: "clear" }] },
      ops: [play(0), respond(0), respond(1), { op: "commit", accept: true }, advance(100)] },
    { name: "changed future geometry cancels startup as context-changed",
      options: { startup: 1.3, reenter: [{ host: "next", at: 2, act: "geometry" }] }, ops: [play(0), respond(0), respond(1), advance(100)] },
    { name: "startup on a parent timeout shorter than the default deadline",
      options: { startup: 1.3, recovery: 60_000, parentMs: 4_000 }, ops: [play(0), respond(0), advance(4_000)] },
  ];
}

export async function generateWarmTraces() {
  const traces = [];
  for (const trace of warmTraceCases()) traces.push({ ...trace, expected: await runWarmTrace(trace) });
  return traces;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const traces = await generateWarmTraces();
  // One step per line, so a behaviour change shows as a readable diff.
  const json = traces.map((trace) => `    {\n      "name": ${JSON.stringify(trace.name)},\n      "options": ${JSON.stringify(trace.options)},
      "ops": ${JSON.stringify(trace.ops)},\n      "expected": [\n${trace.expected.map((step) => `        ${JSON.stringify(step)}`).join(",\n")}\n      ]\n    }`);
  const description = "Generated by scripts/generate-warm-traces.mjs from the JavaScript warm-ahead engine. Each step lists the host calls and player callbacks in order, the counted allowed() and next() calls, the snapshot fields that changed and the pending timers in ms. The Rust core does not replay these yet.";
  await writeFile(new URL("../core/vectors/warm-ahead-traces.json", import.meta.url),
    `{\n  "description": ${JSON.stringify(description)},\n  "traces": [\n${json.join(",\n")}\n  ]\n}\n`);
  console.log(`wrote ${traces.length} warm-ahead traces`);
}
