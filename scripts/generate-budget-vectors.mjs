#!/usr/bin/env node
// Write core/vectors/peer-budget.json: inputs and the JavaScript outputs of the
// pure peer wait budget functions in src/browser/peer-budget.mjs, for the Rust
// core to match. Deterministic (hand-picked edge cases plus a seeded sweep), so
// regenerating without a JavaScript change leaves the file byte-identical.
// JSON has no NaN or Infinity: they are written as the strings "NaN",
// "Infinity" and "-Infinity", in inputs and outputs alike.

import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as reference from "../src/browser/peer-budget.mjs";

export const encode = (value) => {
  if (typeof value === "number" && !Number.isFinite(value)) return Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity";
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
  return value;
};

export const decode = (value) => {
  if (value === "NaN") return NaN;
  if (value === "Infinity") return Infinity;
  if (value === "-Infinity") return -Infinity;
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
  return value;
};

/** Run one case's function on its decoded input, with `budget` (the JavaScript by default). */
export function runBudgetCase({ fn, input }, budget = reference) {
  const args = decode(input);
  switch (fn) {
    case "percentile": return budget.percentile(args.values, args.fraction);
    case "originRecoveryReserveMs": return budget.originRecoveryReserveMs(args.reserveMs, args.originP90);
    case "durationMsOf": return budget.durationMsOf(args.duration);
    case "sustainableWait": return budget.sustainableWait(args.durationMs, args.originP90);
    case "bufferedPeerBudget": return budget.bufferedPeerBudget(args);
    case "unattachedPeerBudget": return budget.unattachedPeerBudget(args.originFallbackMs, args.sustainableMs);
    default: throw new Error(`Unknown budget function ${fn}`);
  }
}

// A small deterministic generator (mulberry32), so the sweep is reproducible.
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function budgetCases() {
  const cases = [];
  const add = (fn, input) => cases.push({ fn, input: encode(input) });
  const odd = [NaN, Infinity, -Infinity];

  // percentile: empty, unsorted, half-way rounding (JavaScript rounds .5 up,
  // towards +Infinity, also for negatives), fractions at and past the ends,
  // and negative or NaN fractions, which read a missing index.
  for (const values of [[], [7], [3, 1, 2], [2.5], [3.5], [-2.5], [-0.5], [0.49999999999999994], [1.5, 2.5, 0.5],
    [10, 20, 30, 40, 50, 60, 70, 80, 90, 100], [100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5], [1e15 + 0.5], [400.4, 400.5, 400.6]])
    for (const fraction of [0, 0.5, 0.9, 1, 1.5, -0.1, ...odd]) add("percentile", { values, fraction });

  // originRecoveryReserveMs: missing (null) and zero measurements count as zero.
  for (const reserveMs of [0, 2000, 2_000.5, ...odd])
    for (const originP90 of [null, 0, 1, 80, 1520, 1521, 4000, ...odd]) add("originRecoveryReserveMs", { reserveMs, originP90 });

  // durationMsOf: unusable values give null, including zero and negatives.
  for (const duration of [null, 0, -1, 0.001, 1, 2, 6.006, 1e305, 1e306, ...odd]) add("durationMsOf", { duration });

  // sustainableWait: either input missing gives a zero wait.
  for (const durationMs of [null, 0, 1000, 2000, 6006, ...odd])
    for (const originP90 of [null, 0, 400, 1520, 4000, ...odd]) add("sustainableWait", { durationMs, originP90 });

  // bufferedPeerBudget: no time ahead, exactly the reserve, caps from each
  // side, and the sustainable wait off (Infinity) or zero.
  for (const [playableEnd, currentTime] of [[10, 10], [12, 10], [12.5, 10], [14.25, 10], [9, 10], [3600.5, 3598], [NaN, 10], [12, NaN], [Infinity, 10]])
    for (const originReserveMs of [2000, 2500, 0])
      for (const originFallbackMs of [300, 1200])
        for (const sustainableMs of [Infinity, 0, 450, NaN])
          add("bufferedPeerBudget", { playableEnd, currentTime, originReserveMs, originFallbackMs, sustainableMs });

  for (const originFallbackMs of [0, 300, 1200, ...odd])
    for (const sustainableMs of [Infinity, 0, 450, ...odd]) add("unattachedPeerBudget", { originFallbackMs, sustainableMs });

  // A seeded sweep of realistic geometry, in whole and fractional seconds.
  const next = random(20261204);
  for (let i = 0; i < 200; i++) {
    const currentTime = Math.round(next() * 360_000) / 1000;
    const playableEnd = currentTime + Math.round((next() * 12 - 1) * 1000) / 1000;
    const originP90 = next() < 0.2 ? null : Math.round(next() * 4000);
    const originReserveMs = reference.originRecoveryReserveMs(2000, originP90);
    const durationMs = next() < 0.1 ? null : reference.durationMsOf(Math.round(next() * 8000) / 1000);
    const { sustainableMs } = next() < 0.5 ? { sustainableMs: Infinity } : reference.sustainableWait(durationMs, originP90);
    add("bufferedPeerBudget", { playableEnd, currentTime, originReserveMs, originFallbackMs: 1200, sustainableMs });
  }

  return cases.map((entry) => ({ ...entry, expected: encode(runBudgetCase(entry)) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const vectors = {
    description: "Peer wait budget arithmetic: inputs and the JavaScript outputs of src/browser/peer-budget.mjs. Non-finite numbers are the strings NaN, Infinity and -Infinity. Units: milliseconds, except playableEnd, currentTime and duration in seconds.",
    cases: budgetCases(),
  };
  // One case per line, so a change to the budget shows as changed cases.
  const text = `{"description":${JSON.stringify(vectors.description)},"cases":[\n${vectors.cases.map((entry) => JSON.stringify(entry)).join(",\n")}\n]}\n`;
  await writeFile(new URL("../core/vectors/peer-budget.json", import.meta.url), text);
  process.stdout.write(`wrote ${vectors.cases.length} peer budget cases\n`);
}
