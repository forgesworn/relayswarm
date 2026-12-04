#!/usr/bin/env node
// Write core/vectors/startup-policy.json: inputs and the JavaScript outputs of
// the warm-ahead startup reservoir arithmetic in src/browser/startup-policy.mjs,
// for the Rust core to match. Deterministic (hand-picked edge cases plus a
// seeded sweep), so regenerating without a JavaScript change leaves the file
// byte-identical. Non-finite numbers are encoded as in peer-budget.json.

import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as reference from "../src/browser/startup-policy.mjs";
import { decode, encode } from "./generate-budget-vectors.mjs";

export { decode, encode };

/** Run one case's function on its decoded input, with `policy` (the JavaScript by default). */
export function runStartupCase({ fn, input }, policy = reference) {
  const a = decode(input);
  switch (fn) {
    case "contiguousCoverage": return policy.contiguousCoverage(a.intervals.map(([start, duration]) => ({ start, duration })), a.target);
    case "headroomMs": return policy.headroomMs(a.coveredEnd, a.target);
    case "headroomReleases": return policy.headroomReleases(a.headroom, a.recovery, a.hookPending);
    case "hookCanWait": return policy.hookCanWait(a.headroom, a.remainingMs);
    case "inLateWindow": return policy.inLateWindow(a.now, a.deadline, a.entryAt);
    case "headroomShort": return policy.headroomShort(a.coveredEnd, a.target, a.recovery);
    case "aheadWindowExtends": return policy.aheadWindowExtends(a);
    case "extensionAdmits": return policy.extensionAdmits(a.candidateStart, a.coveredEnd, a.ownCovered, a.futuresCovered);
    case "candidateClearsRecovery": return policy.candidateClearsRecovery(a.start, a.duration, a.target, a.recovery, a.serviceMs);
    case "candidateLastReachable": return policy.candidateLastReachable(a.start, a.target, a.remainingMs, a.successorStart);
    case "projectedServiceMs": return policy.projectedServiceMs(a.ttfbMs, a.bodyMs, a.size, a.profileSize, a.fallbackMs);
    default: throw new Error(`Unknown startup function ${fn}`);
  }
}

// mulberry32, as in the budget generator.
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function startupCases() {
  const cases = [];
  const add = (fn, input) => cases.push({ fn, input: encode(input) });
  const odd = [NaN, Infinity, -Infinity];
  const next = random(20261205);
  const round = (value, places = 3) => Math.round(value * 10 ** places) / 10 ** places;

  // Coverage: the holding interval, contiguity within a millisecond (exactly
  // and just past it), overlap, unsorted input, equal starts (stable order),
  // the half-open end, and HLS-like accumulated starts.
  const sets = [
    [], [[0, 2]], [[2, 2]], [[0, 2], [2, 2], [4, 2]], [[4, 2], [0, 2], [2, 2]], [[0, 2], [2.001, 2]], [[0, 2], [2.0011, 2]],
    [[0, 2], [1, 3], [3.5, 1]], [[0, 2], [0, 3], [2, 1]], [[0, 3], [0, 2], [3, 1]], [[0, 2], [2, 2], [3, 0.5]],
    [[0, 2.002], [2.002, 2.002], [4.004, 2.002]], [[0.1, 0.2], [0.30000000000000004, 1]], [[10, 6.006], [16.006, 6.006], [22.012, 6.006], [28.018, 6.006]],
    [[5, 1], [7, 1]], [[0, 1e-9], [1e-9, 2]],
  ];
  for (const intervals of sets)
    for (const target of [0, 0.5, 1.999, 2, 2.0005, 3, 4.004, 5, 10, 16.006, 28.018, 40, -1])
      add("contiguousCoverage", { intervals, target });
  for (let i = 0; i < 120; i++) {
    const count = Math.floor(next() * 6), intervals = [];
    let at = round(next() * 20);
    for (let j = 0; j < count; j++) {
      const duration = round(0.5 + next() * 6);
      intervals.push([at, duration]);
      // Mostly contiguous, sometimes within the tolerance, sometimes a gap or overlap.
      const r = next();
      at = round(at + duration + (r < 0.6 ? 0 : r < 0.75 ? 0.0005 : r < 0.85 ? 0.002 : -0.5));
    }
    for (let j = intervals.length - 1; j > 0; j--) { const k = Math.floor(next() * (j + 1)); [intervals[j], intervals[k]] = [intervals[k], intervals[j]]; }
    add("contiguousCoverage", { intervals, target: round(next() * 30) });
  }

  for (const coveredEnd of [2, 4.004, 10, 0, ...odd]) for (const target of [0, 1.5, 2, 3.999, ...odd]) add("headroomMs", { coveredEnd, target });
  for (const headroom of [0, 1999, 2000, 2001, 2000.0000000000002, ...odd])
    for (const recovery of [0, 2000, ...odd]) for (const hookPending of [false, true]) add("headroomReleases", { headroom, recovery, hookPending });
  for (const headroom of [0, 3000, 3000.5, ...odd]) for (const remainingMs of [-1, 0, 3000, 3000.5, ...odd]) add("hookCanWait", { headroom, remainingMs });
  // Late window: the full lead, a lead clamped by a short lifetime, its boundary.
  for (const [deadline, entryAt] of [[12_000, 0], [13_000, 1000], [4000, 0], [4000, 3999], [1000, 1000], [5000, 6000], [12_000, NaN], [NaN, 0], [Infinity, 0]])
    for (const offset of [-7000, -3000.5, -3000, -2999.5, -2000, -1000, -0.5, 0, 1])
      add("inLateWindow", { now: Number.isFinite(deadline) ? deadline + offset : 1000, deadline, entryAt });
  for (const coveredEnd of [2, 4, 4.000000000000001, ...odd]) for (const target of [0, 2, ...odd]) for (const recovery of [0, 2000, 4000, NaN])
    add("headroomShort", { coveredEnd, target, recovery });

  // Ahead window: each condition false in turn, and its boundary.
  const window = { begin: 12, boundary: 14, lastStart: 14, end: 16, target: 10, remainingMs: 4000, recovery: 4500 };
  add("aheadWindowExtends", window);
  for (const [field, values] of Object.entries({ remainingMs: [0, -1, 2000, 2000.5, NaN], begin: [10, 9, 14, 13.999], target: [12, 11.999, NaN],
    lastStart: [14.001, 14.0011, 13.9989, NaN], end: [16.5, 15.999], recovery: [4000, 3999.999, 4000.001, Infinity, NaN] }))
    for (const value of values) add("aheadWindowExtends", { ...window, [field]: value });

  for (const candidateStart of [4, 4.001, 4.0011, 3.999, 3.9989, NaN])
    for (const coveredEnd of [4, null, NaN]) for (const ownCovered of [false, true]) for (const futuresCovered of [0, 1, 2, 3])
      add("extensionAdmits", { candidateStart, coveredEnd, ownCovered, futuresCovered });

  for (const [start, duration] of [[10, 2], [10, 2.002], [11.9, 0.1], [0, 0], [NaN, 2], [10, Infinity]])
    for (const target of [8, 9.5, 10, ...odd]) for (const recovery of [0, 2000, 2500]) for (const serviceMs of [0, 500, NaN])
      add("candidateClearsRecovery", { start, duration, target, recovery, serviceMs });

  for (const start of [10, 11.999, 12, 12.5, NaN]) for (const remainingMs of [-1, 0, 2000, 2000.5, Infinity, NaN])
    for (const successorStart of [null, 11, 12, 12.0005, 14, NaN]) add("candidateLastReachable", { start, target: 10, remainingMs, successorStart });

  for (const [ttfbMs, bodyMs, profileSize] of [[40, 400, 1_000_000], [0, 0, 1_000_000], [-50, 10, 1000], [40, 400, 0], [NaN, 400, 1000], [40, Infinity, 1000], [1e308, 1e308, 1]])
    for (const size of [0, 1, 500_000, 2_000_000, 33_554_432]) for (const fallbackMs of [0, 750, NaN])
      add("projectedServiceMs", { ttfbMs, bodyMs, size, profileSize, fallbackMs });

  return cases.map((entry) => ({ ...entry, expected: encode(runStartupCase(entry)) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const description = "Warm-ahead startup reservoir arithmetic: inputs and the JavaScript outputs of src/browser/startup-policy.mjs. Intervals are [start, duration]. Non-finite numbers are the strings NaN, Infinity and -Infinity. Units: seconds for positions and durations, milliseconds for times.";
  const cases = startupCases();
  // One case per line, so a change to the policy shows as changed cases.
  const text = `{"description":${JSON.stringify(description)},"cases":[\n${cases.map((entry) => JSON.stringify(entry)).join(",\n")}\n]}\n`;
  await writeFile(new URL("../core/vectors/startup-policy.json", import.meta.url), text);
  process.stdout.write(`wrote ${cases.length} startup policy cases\n`);
}
