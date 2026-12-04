#!/usr/bin/env node
// Build the core's C library, compile the handwritten Swift or Kotlin facade
// with a small program and check its answers: every shared commitment vector,
// one transfer from a holder and origin, a piece range exchanged between two
// peer links, the link's channel-state calls, every recorded peer link trace,
// the seeded peer selection and neighbour discovery sequences that
// `npm run proto:traces` records from the JavaScript, and every peer wait
// budget vector and every warm-ahead startup policy vector. Swift needs swiftc;
// Kotlin needs a C compiler, kotlinc and a JDK.
//
//   node scripts/ffi-smoke.mjs swift|kotlin
//   node scripts/ffi-smoke.mjs swift|kotlin <label> -- <command> [args...]
//
// The second form checks a program built elsewhere, such as the smokes that
// scripts/ffi-apple.mjs and scripts/ffi-android.mjs build against the
// packaged libraries, and reports it under <label>.
//
// The program reads one line per input and prints one JSON line per result.
// Strings travel as "." plus base64, so no field is empty; "-" is none.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { commitmentPieceSize } from "../src/browser/segment-commitment.mjs";

const language = process.argv[2];
if (language !== "swift" && language !== "kotlin") throw new Error("usage: ffi-smoke.mjs swift|kotlin [<label> -- <command> [args...]]");
const separator = process.argv.indexOf("--");
const prebuilt = separator > 0 ? process.argv.slice(separator + 1) : null;
if (prebuilt && (prebuilt.length === 0 || separator !== 4)) throw new Error("usage: ffi-smoke.mjs swift|kotlin <label> -- <command> [args...]");
const label = prebuilt ? process.argv[3] : `${language} bindings`;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const core = join(root, "core");
const ffi = join(core, "relayswarm-ffi");
const libraryDir = join(core, "target/debug");
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: core, maxBuffer: 256 * 1024 * 1024, ...options });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// --- input -------------------------------------------------------------------

const str = (value) => (value == null ? "-" : `.${Buffer.from(value, "utf8").toString("base64")}`);
const raw = (bytes) => (bytes == null ? "-" : `.${Buffer.from(bytes).toString("base64")}`);
const list = (items) => (items.length === 0 ? "-" : items.map(str).join(","));
const flag = (value) => (value ? "1" : "0");
// The trace recorder's bytes for a `{len, seed}` spec.
const traceBytes = ({ len, seed }) => Uint8Array.from({ length: len }, (_, index) => (seed + index * 31) & 255);

const vectors = JSON.parse(readFileSync(join(core, "vectors/commitments.json"), "utf8"));
const traces = JSON.parse(readFileSync(join(core, "vectors/link-traces.json"), "utf8")).traces;
const budgets = JSON.parse(readFileSync(join(core, "vectors/peer-budget.json"), "utf8")).cases;
const startups = JSON.parse(readFileSync(join(core, "vectors/startup-policy.json"), "utf8")).cases;
const EPOCH = 1_792_000_000_000;

// Recorded from the JavaScript into core/target, so they are regenerated here
// when missing rather than skipped.
const recorded = join(core, "target/js-traces/selection-traces.json");
if (!existsSync(recorded)) execFileSync(process.execPath, [join(root, "scripts/generate-selection-traces.mjs")], { cwd: root, stdio: "inherit" });
const { selection: selections, discovery: discoveries } = JSON.parse(readFileSync(recorded, "utf8"));
const pad = (name, fill) => fill.repeat(64 - (name.length - 1)) + name.slice(1);
// The names and sizes tests/selection_traces.rs reads state with.
const LINKS = ["l0", "l1", "l2", "l3", "l4"];
const MEDIA = ["main", "audio", "video"];
const PEERS = ["p0", "p1", "p2", "p3"].map((name) => pad(name, "c"));
const PROJECT_SIZES = [0, 1000, 670000], STATE_SIZE = 670000;
const linkId = (name) => {
  const id = LINKS.indexOf(name);
  if (id < 0) throw new Error(`unknown link ${name}`);
  return id;
};
// Doubles travel as JavaScript prints them; "-" is none.
const num = (value) => (value == null ? "-" : String(value));

const piece = 65_536, size = 6 * piece + 1_000;
const object = Buffer.from(Array.from({ length: size }, (_, i) => (i * 7 + 1) & 255));
const pieces = [];
for (let at = 0; at < size; at += piece) pieces.push(sha256(object.subarray(at, at + piece)));
// Pieces 2 to 6, the last one short.
const span = { start: 2, end: 7 };

function step(input) {
  const [[op, value]] = Object.entries(input);
  switch (op) {
    case "text": return `text ${str(value)}`;
    case "binary": return `binary ${raw(traceBytes(value))}`;
    case "request": return `request ${str(value.key)} ${value.timeoutMs} ${value.expectedSize ?? "-"}`;
    case "abort": return `abort ${flag(value === "abandon")}`;
    case "advance": return `advance ${value}`;
    case "serve": return `serve ${raw(value && traceBytes(value))}`;
    case "drain": return "drain";
    case "close": return `close ${str(value)}`;
    case "sendHave": return `sendHave ${list(value)}`;
    case "sendHaveChange": return `sendHaveChange ${list(value.add)} ${list(value.del)}`;
    case "sendContribution": return `sendContribution ${flag(value.serving)} ${str(value.rendition)}`;
    case "sendFetching": return `sendFetching ${str(value.k)} ${value.ms}`;
    default: throw new Error(`unknown trace input ${op}`);
  }
}

// One selection operation at time `now`; every line prints the state after it.
function selectionStep(op, now) {
  switch (op.op) {
    case "advance": return "noop";
    case "observe": return `observe ${now} ${num(op.firstByteMs)} ${num(op.bytes)} ${num(op.flowMs)} ${num(op.totalFlowMs)}`;
    case "record": return `record ${now} ${linkId(op.link)} ${num(op.elapsedMs)} ${num(op.bytes)}`;
    case "forget": return `forget ${linkId(op.link)}`;
    case "select": {
      // Each link as id/pubkey/closed/busy/hasKey.
      const links = op.links.map((link) => [linkId(link.name), pad(link.name, "e"), flag(link.closed), flag(link.busy), flag(link.has.includes(op.key))].join("/"));
      return `select ${num(op.size)} ${num(op.deadlineMs ?? Infinity)} ${op.tried.length === 0 ? "-" : op.tried.join(",")} ${links.length === 0 ? "-" : links.join(",")}`;
    }
    default: throw new Error(`unknown selection op ${op.op}`);
  }
}

// One discovery operation at time `now`. Strings default to empty, as the
// Rust replay reads them, and `have` keeps only strings.
function discoveryStep(op, now) {
  const text = (name) => str(op[name] ?? "");
  switch (op.op) {
    case "advance": case "noop": return `noop ${now}`;
    case "context": return `context ${now} ${text("mediaType")} ${text("rendition")}`;
    case "demand": return `demand ${now} ${text("mediaType")} ${text("rendition")} ${text("key")}`;
    case "hint": return `hint ${now} ${text("pubkey")} ${list(op.have.filter((key) => typeof key === "string"))} ${str(typeof op.ticket === "string" ? op.ticket : null)}`;
    case "holderMiss": return `holderMiss ${now} ${text("mediaType")} ${text("pubkey")} ${text("key")}`;
    case "holderAhead": return `holderAhead ${now} ${text("mediaType")} ${text("pubkey")}`;
    case "forget": return `forget ${now} ${text("pubkey")}`;
    case "choose": return `choose ${now} ${list(op.eligible)} ${list(op.unmet)} ${flag(op.room)} ${flag(op.begin)}`;
    case "replaced": return `replaced ${now} ${str(op.victim)}`;
    case "allocated": return `allocated ${now} ${op.dial}`;
    case "abandoned": return `abandoned ${now}`;
    case "failed": return `failed ${now} ${op.dial}`;
    case "end": return `end ${now}`;
    case "verified": return `verified ${now} ${text("mediaType")}`;
    case "clear": return `clear ${now}`;
    default: throw new Error(`unknown discovery op ${op.op}`);
  }
}

function input() {
  const lines = [`at ${vectors.at}`];
  for (const entry of vectors.cases) {
    // The options segment-commitment.mjs takes, with the reduced context.
    const options = { streamEvent: entry.streamEvent, swarmId: entry.swarmId, context: entry.normalised };
    for (const name of ["revokedDelegationIds", "delegationRevocations", "key", "maxSegmentBytes", "delegation"]) {
      if (name in entry) options[name] = entry[name];
    }
    lines.push(`case ${entry.op} ${str(JSON.stringify(entry.event ?? null))} ${str(JSON.stringify(options))}`);
  }
  lines.push(`transfer ${size} ${raw(object)} ${sha256(object)} ${pieces.join(",")}`);
  lines.push(`range ${size} ${raw(object)} ${sha256(object)} ${span.start} ${span.end}`);
  for (const trace of traces) {
    const { maxSegmentBytes, maxQueuedRequests, drainTimeoutMs, reliable } = trace.config;
    lines.push(`trace ${EPOCH} ${maxSegmentBytes} ${maxQueuedRequests} ${drainTimeoutMs} ${flag(reliable)}`);
    for (const { in: entry } of trace.steps) lines.push(step(entry));
    lines.push("end");
  }
  for (const sequence of selections) {
    lines.push(`selection ${PROJECT_SIZES.join(",")} ${STATE_SIZE} ${LINKS.length}`);
    let now = EPOCH;
    for (const op of sequence.ops) lines.push(selectionStep(op, (now += op.op === "advance" ? op.ms : 0)));
    lines.push("selected");
  }
  for (const sequence of discoveries) {
    lines.push(`discovery ${list(PEERS)} ${list(MEDIA)}`);
    let now = EPOCH;
    for (const op of sequence.ops) lines.push(discoveryStep(op, (now += op.op === "advance" ? op.ms : 0)));
    lines.push("discovered");
  }
  // Doubles as JavaScript prints them, which Swift and Kotlin parse, NaN and
  // infinities included; "-" is null, or an empty list.
  const budgetField = (value) => value === null ? "-" : Array.isArray(value) ? (value.length ? value.join(",") : "-") : String(value);
  for (const { fn, input: args } of budgets) lines.push(`budget ${fn} ${Object.values(args).map(budgetField).join(" ")}`);
  lines.push("budgeted");
  // The same, with intervals as start:duration pairs and booleans as text.
  const startupField = (value) => Array.isArray(value) ? (value.length ? value.map(([start, duration]) => `${start}:${duration}`).join(",") : "-") : budgetField(value);
  for (const { fn, input: args } of startups) lines.push(`startup ${fn} ${Object.values(args).map(startupField).join(" ")}`);
  lines.push("started");
  return `${lines.join("\n")}\n`;
}

// --- output ------------------------------------------------------------------

const fingerprint = (base64) => {
  const bytes = Buffer.from(base64, "base64");
  return { len: bytes.length, sha: sha256(bytes).slice(0, 16) };
};
// Swift prints `sendError`, Kotlin `SEND_ERROR`; the recorder `send-error`.
const outcome = (name) => name.replace(/([a-z])([A-Z])/g, "$1-$2").replaceAll("_", "-").toLowerCase();

/// Events in the recorder's order: resolutions land after the step's other
/// events, as promise settlement does.
function record(events) {
  const log = [], resolutions = [];
  for (const [kind, ...args] of events) {
    switch (kind) {
      case "sendText": log.push({ sendText: args[0] }); break;
      case "sendBinary": log.push({ sendBinary: fingerprint(args[0]) }); break;
      case "closed": log.push({ closed: args[0] }); break;
      case "result": {
        const [name, receivedBytes, metadataReceived, draining, closeReason] = args;
        log.push({ result: { outcome: outcome(name), receivedBytes, metadataReceived, draining, closeReason } });
        break;
      }
      case "resolved": resolutions.push({ resolved: args[0] === null ? null : fingerprint(args[0]) }); break;
      case "haveChanged": log.push({ haveChanged: args[0] }); break;
      case "scheduleChanged": log.push({ scheduleChanged: true }); break;
      case "serveRequest": log.push({ serveRequest: args[0] }); break;
      case "serveRange": log.push({ serveRange: args }); break;
      case "uploadCancelled": log.push({ uploadCancelled: args[0] }); break;
      case "progress": log.push({ progress: args }); break;
      default: throw new Error(`unknown event ${kind}`);
    }
  }
  return [...log, ...resolutions];
}

function state([have, fetching, renditions, serving, rendition, busy, outboundInFlight, closed, bytesIn, bytesOut]) {
  return { have, fetching, renditions, serving, rendition, busy, outboundInFlight, closed, bytesIn, bytesOut };
}

/// Deep equality with numbers compared as doubles, as the Rust replay does.
function same(left, right) {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => same(value, right[index]));
  }
  if (left !== null && right !== null && typeof left === "object" && typeof right === "object") {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => key in right && same(left[key], right[key]));
  }
  return left === right;
}

/// A step the program printed as arrays, in the shape the recorder wrote.
function selectionState([result, firstByteMs, rate, project, minimum, lastObservedAt, turn, order, links]) {
  return {
    result: result === null ? null : LINKS[result], firstByteMs, rate, project, minimum, lastObservedAt, turn, order,
    links: links.map(([attempts, latencyMs, throughputBytesPerSecond, failureRate, consecutiveFailures, lastSelected, estimate]) =>
      ({ attempts, latencyMs, throughputBytesPerSecond, failureRate, consecutiveFailures, lastSelected, estimate })),
  };
}

// Swift prints `main`, Kotlin `MAIN`.
const media = (name) => name.toLowerCase();

/// A discovery step the program printed as arrays, in the recorder's shape.
function discoveryState(op, [result, valid, live, reserved, suppresses, stale, current, window, contexts, candidates, snapshot]) {
  if (op.op === "choose" && result !== null) {
    const [mediaType, pubkey, key, begun] = result;
    result = { mediaType: media(mediaType), pubkey, key, ...(op.begin ? { begun } : {}) };
  }
  const [count, contextCount, requestedKeys, replacementSpent, opportunityActive, remainingMs, vacancyReserved,
    [checks, replacements, expired, opened, verified, staleHolder, staleBlocked, heldMiss, rearmed, victimUnhelpful, victimServing, victimConsumer, unmetNoHint, unmetIneligible]] = snapshot;
  return {
    result, valid, live, reserved, suppresses, stale, current,
    window: window && (([mediaType, createdAt, expiresAt, vacant, victim, attempt]) => ({
      mediaType: media(mediaType), createdAt, expiresAt, vacant, victim,
      attempt: attempt && (([pubkey, key, ticket, dial]) => ({ pubkey, key, ticket, dial }))(attempt),
    }))(window),
    contexts: contexts.map(([mediaType, rendition, keys, lastDemandAt, activityAt, spent, holders]) =>
      ({ mediaType: media(mediaType), rendition, keys, lastDemandAt, activityAt, spent, holders })),
    candidates,
    snapshot: {
      v: 1, candidateCapacity: 64, candidates: count, contexts: contextCount, requestedKeys, replacementSpent, replacementRearmMs: 20000,
      opportunityActive, remainingMs, vacancyReserved,
      counters: { checks, replacements, expired, opened, verified, staleHolder, staleBlocked, heldMiss, rearmed, victimUnhelpful, victimServing, victimConsumer, unmetNoHint, unmetIneligible },
    },
  };
}

function checkDiscovery(results) {
  assert.equal(results.length, discoveries.length, "one result per discovery sequence");
  const differences = [];
  discoveries.forEach((sequence, index) => {
    const steps = results[index].discovery;
    assert.equal(steps.length, sequence.expected.length, `discovery seed ${sequence.seed} steps`);
    const at = sequence.expected.findIndex((expected, step) => !same(discoveryState(sequence.ops[step], steps[step]), expected));
    if (at >= 0) {
      differences.push(`discovery seed ${sequence.seed} step ${at} ${JSON.stringify(sequence.ops[at])}\n  expected ${JSON.stringify(sequence.expected[at])}\n  got      ${JSON.stringify(discoveryState(sequence.ops[at], steps[at]))}`);
    }
  });
  assert.deepEqual(differences, [], `discovery differs through ${language}:\n${differences.join("\n")}`);
  return discoveries.reduce((sum, sequence) => sum + sequence.ops.length, 0);
}

function checkSelection(results) {
  assert.equal(results.length, selections.length, "one result per selection sequence");
  const differences = [];
  selections.forEach((sequence, index) => {
    const steps = results[index].selection;
    assert.equal(steps.length, sequence.expected.length, `selection seed ${sequence.seed} steps`);
    const at = sequence.expected.findIndex((expected, step) => !same(selectionState(steps[step]), expected));
    if (at >= 0) {
      differences.push(`selection seed ${sequence.seed} step ${at} ${JSON.stringify(sequence.ops[at])}\n  expected ${JSON.stringify(sequence.expected[at])}\n  got      ${JSON.stringify(selectionState(steps[at]))}`);
    }
  });
  assert.deepEqual(differences, [], `selection differs through ${language}:\n${differences.join("\n")}`);
  return selections.reduce((sum, sequence) => sum + sequence.ops.length, 0);
}

// The budget vectors' encoding: "NaN", "Infinity" and "-Infinity" stand for
// themselves. Numbers compare by value, so -0 equals 0, as JSON writes it.
const budgetNumber = (value) => value === "NaN" ? NaN : value === "Infinity" ? Infinity : value === "-Infinity" ? -Infinity : value;
function sameBudget(got, expected) {
  if (got === null || expected === null || typeof expected === "boolean") return got === expected;
  if (typeof expected === "object") {
    return typeof got === "object" && Object.keys(got).length === Object.keys(expected).length
      && Object.keys(expected).every((key) => key in got && sameBudget(got[key], expected[key]));
  }
  const a = budgetNumber(got), b = budgetNumber(expected);
  return typeof a === "number" && (a === b || (Number.isNaN(a) && Number.isNaN(b)));
}

function checkBudget(outputs) {
  assert.equal(outputs.length, budgets.length, "one result per budget vector");
  const differences = budgets.flatMap((entry, index) => sameBudget(outputs[index], entry.expected) ? []
    : [`${entry.fn} ${JSON.stringify(entry.input)}\n  expected ${JSON.stringify(entry.expected)}\n  got      ${JSON.stringify(outputs[index])}`]);
  assert.deepEqual(differences, [], `peer budget differs through ${language}:\n${differences.join("\n")}`);
  return budgets.length;
}

function checkStartup(outputs) {
  assert.equal(outputs.length, startups.length, "one result per startup policy vector");
  const differences = startups.flatMap((entry, index) => sameBudget(outputs[index], entry.expected) ? []
    : [`${entry.fn} ${JSON.stringify(entry.input)}\n  expected ${JSON.stringify(entry.expected)}\n  got      ${JSON.stringify(outputs[index])}`]);
  assert.deepEqual(differences, [], `startup policy differs through ${language}:\n${differences.join("\n")}`);
  return startups.length;
}

function check(output) {
  const results = output.trim().split("\n").map((line) => JSON.parse(line));
  const [first, second, third] = results;
  const links = results.slice(3, 3 + traces.length);
  const selected = checkSelection(results.slice(3 + traces.length, 3 + traces.length + selections.length));
  const discovered = checkDiscovery(results.slice(3 + traces.length + selections.length, -2));
  const budgeted = checkBudget(results.at(-2).budget);
  const started = checkStartup(results.at(-1).startup);
  assert.equal(first.vectors.length, vectors.cases.length);
  const differ = vectors.cases.filter((entry, index) => JSON.stringify(first.vectors[index]) !== JSON.stringify(entry.expected));
  for (const entry of differ) console.error(entry.name, JSON.stringify(first.vectors[vectors.cases.indexOf(entry)]), JSON.stringify(entry.expected));
  assert.deepEqual(differ.map(({ name }) => name), [], `vectors differ through ${language}`);

  assert.equal(Buffer.from(second.delivered, "base64").equals(object), true, "the transfer delivers the object");
  assert.ok(second.log.some((line) => line.startsWith("request 1 ")), "the holder is asked for pieces");

  const pieceSize = commitmentPieceSize(size);
  const wanted = object.subarray(span.start * pieceSize, Math.min(span.end * pieceSize, size));
  const { range, ...channel } = third;
  assert.ok(range !== null && Buffer.from(range, "base64").equals(wanted), "the holder serves the piece range");
  assert.deepEqual(channel, { heldBack: true, closedSends: 0, openSends: 1, unreliableAbortCloses: true, reliableAbortCloses: false },
    "channel state reaches the link");

  assert.equal(links.length, traces.length, "one result per link trace");
  const differences = [];
  traces.forEach((trace, index) => {
    trace.expected.forEach((expected, at) => {
      const [events, snapshot] = links[index].steps[at];
      const got = { events: record(events), state: state(snapshot) };
      for (const part of ["events", "state"]) {
        if (JSON.stringify(got[part]) !== JSON.stringify(expected[part])) {
          differences.push(`${trace.name} step ${at}: ${part}\n  expected ${JSON.stringify(expected[part])}\n  got      ${JSON.stringify(got[part])}`);
        }
      }
    });
  });
  assert.deepEqual(differences, [], `link traces differ through ${language}:\n${differences.join("\n")}`);
  const steps = traces.reduce((sum, trace) => sum + trace.steps.length, 0);
  console.log(`${label}: ${vectors.cases.length} vectors match; ${traces.length} link traces (${steps} steps) match; transfer ${second.log.join(", ")}; range of ${wanted.length} bytes; ${selections.length} selection sequences (${selected} steps) and ${discoveries.length} discovery sequences (${discovered} steps) match`);
  console.log(`${label}: ${budgeted} peer budget vectors match`);
  console.log(`${label}: ${started} startup policy vectors match`);
}

// --- build and run -----------------------------------------------------------

function runAndCheck(command, args) {
  const output = execFileSync(command, args, { input: input(), maxBuffer: 256 * 1024 * 1024 }).toString("utf8");
  if (process.env.RELAYSWARM_FFI_OUTPUT) writeFileSync(resolve(process.env.RELAYSWARM_FFI_OUTPUT), output);
  check(output);
}

if (prebuilt) {
  const [command, ...args] = prebuilt;
  runAndCheck(command, args);
} else {
  const work = mkdtempSync(join(tmpdir(), "relayswarm-ffi-"));
  try {
    run("cargo", ["build", "--locked", "-p", "relayswarm-ffi", "--lib"], { stdio: "inherit" });
    let program;
    if (language === "swift") {
      const binary = join(work, "smoke");
      run("swiftc", ["-O", "-module-name", "smoke", "-I", join(ffi, "include"),
        "-Xcc", `-fmodule-map-file=${join(ffi, "include/module.modulemap")}`,
        join(ffi, "swift/relayswarm_ffi.swift"), join(ffi, "smoke/main.swift"),
        "-L", libraryDir, "-lrelayswarm_ffi", "-Xlinker", "-rpath", "-Xlinker", libraryDir, "-o", binary], { stdio: "inherit" });
      program = [binary, []];
    } else {
      const darwin = process.platform === "darwin";
      const javaHome = process.env.JAVA_HOME ?? (darwin
        ? run("/usr/libexec/java_home", []).toString("utf8").trim()
        : dirname(dirname(run("readlink", ["-f", run("which", ["java"]).toString("utf8").trim()]).toString("utf8").trim())));
      const jni = join(work, darwin ? "librelayswarm_jni.dylib" : "librelayswarm_jni.so");
      run("cc", ["-shared", "-fPIC", "-Wall", "-Wextra", "-Werror",
        `-I${join(javaHome, "include")}`, `-I${join(javaHome, "include", darwin ? "darwin" : "linux")}`, `-I${join(ffi, "include")}`,
        join(ffi, "jni/relayswarm_jni.c"), `-L${libraryDir}`, "-lrelayswarm_ffi", "-Wl,-rpath", `-Wl,${libraryDir}`, "-o", jni], { stdio: "inherit" });
      const smoke = join(work, "smoke.jar");
      run("kotlinc", ["-nowarn", "-include-runtime", "-d", smoke, join(ffi, "kotlin/uniffi/relayswarm_ffi/relayswarm_ffi.kt"), join(ffi, "smoke/Main.kt")], { stdio: "inherit" });
      program = ["java", [`-Djava.library.path=${work}:${libraryDir}`, "-cp", smoke, "MainKt"]];
    }
    const [command, args] = program;
    runAndCheck(command, args);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
