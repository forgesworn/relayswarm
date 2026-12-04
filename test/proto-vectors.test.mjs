import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { normaliseContext, runVectorCase } from "./proto-vectors.mjs";

const vectors = JSON.parse(await readFile(new URL("../core/vectors/commitments.json", import.meta.url), "utf8"));

test("committed commitment vectors still match the JavaScript verifier", () => {
  assert.ok(vectors.cases.length > 100);
  for (const entry of vectors.cases) {
    assert.deepEqual(runVectorCase(entry, vectors.at), entry.expected, entry.name);
    assert.equal(entry.expected === null ? "reject" : "accept", entry.intent, entry.name);
    if (entry.context) assert.deepEqual(normaliseContext(entry.context), entry.normalised, entry.name);
  }
});

test("a remembered signature verdict never accepts a changed event", async () => {
  // Every vector again, now with every accepted signature remembered: a
  // rejection that differs from an accepted event in any field still rejects.
  for (const entry of vectors.cases) assert.deepEqual(runVectorCase(entry, vectors.at), entry.expected, `${entry.name} (warm)`);
  const { validStreamAuthorisation } = await import("../src/browser/segment-commitment.mjs");
  const stream = vectors.cases.find((entry) => entry.op === "stream" && entry.expected === true).event;
  assert.equal(validStreamAuthorisation(stream), true);
  assert.equal(validStreamAuthorisation(structuredClone(stream)), true);
  assert.equal(validStreamAuthorisation({ ...stream, content: `${stream.content} ` }), false);
  assert.equal(validStreamAuthorisation({ ...stream, created_at: stream.created_at + 1 }), false);
  assert.equal(validStreamAuthorisation({ ...stream, sig: [stream.sig] }), false);
  assert.equal(validStreamAuthorisation({ ...stream, sig: `${stream.sig.slice(0, -1)}${stream.sig.at(-1) === "0" ? "1" : "0"}` }), false);
  assert.equal(validStreamAuthorisation({ ...stream, id: stream.id.toUpperCase() }), false);
});

const traces = JSON.parse(await readFile(new URL("../core/vectors/link-traces.json", import.meta.url), "utf8"));
const { runLinkTrace } = await import("./link-traces.mjs");

test("committed link traces still match the JavaScript PeerLink", async () => {
  assert.ok(traces.traces.length > 40);
  for (const trace of traces.traces) assert.deepEqual(await runLinkTrace(trace), trace.expected, trace.name);
});

test("committed warm-ahead traces still match the JavaScript engine, also on the core's startup policy", async () => {
  const { warmTraceCases } = await import("../scripts/generate-warm-traces.mjs");
  const { runWarmTrace } = await import("./warm-ahead-traces.mjs");
  const { loadCore } = await import("../src/browser/core-wasm.mjs");
  const warm = JSON.parse(await readFile(new URL("../core/vectors/warm-ahead-traces.json", import.meta.url), "utf8"));
  const core = (await loadCore(await readFile(new URL("../src/browser/relayswarm-core.wasm", import.meta.url)))).startupPolicy();
  assert.equal(core.kind, "wasm");
  assert.ok(warm.traces.length > 25);
  // The committed file is the generator's current output: regenerate with
  // `npm run proto:warm` after any change to warm-ahead's behaviour.
  assert.deepEqual(warm.traces.map(({ name, options, ops }) => ({ name, options, ops })), warmTraceCases());
  for (const trace of warm.traces) {
    assert.deepEqual(await runWarmTrace(trace), trace.expected, trace.name);
    assert.deepEqual(await runWarmTrace(trace, { startupPolicy: core }), trace.expected, `${trace.name} (core startup policy)`);
  }
  assert.equal(core.kind, "wasm");
});

test("committed peer budget vectors still match the JavaScript budget", async () => {
  const { budgetCases, encode, runBudgetCase } = await import("../scripts/generate-budget-vectors.mjs");
  const budget = JSON.parse(await readFile(new URL("../core/vectors/peer-budget.json", import.meta.url), "utf8"));
  const json = (value) => JSON.parse(JSON.stringify(value));
  assert.ok(budget.cases.length > 400);
  for (const entry of budget.cases) assert.deepEqual(json(encode(runBudgetCase(entry))), entry.expected, `${entry.fn} ${JSON.stringify(entry.input)}`);
  // The committed file is the generator's current output: regenerate with
  // `npm run proto:budget` after changing src/browser/peer-budget.mjs.
  assert.deepEqual(json(budgetCases()), budget.cases);
});

test("committed startup policy vectors still match the JavaScript startup policy", async () => {
  const { encode, startupCases, runStartupCase } = await import("../scripts/generate-startup-vectors.mjs");
  const startup = JSON.parse(await readFile(new URL("../core/vectors/startup-policy.json", import.meta.url), "utf8"));
  const json = (value) => JSON.parse(JSON.stringify(value));
  assert.ok(startup.cases.length > 1000);
  for (const entry of startup.cases) assert.deepEqual(json(encode(runStartupCase(entry))), entry.expected, `${entry.fn} ${JSON.stringify(entry.input)}`);
  // The committed file is the generator's current output: regenerate with
  // `npm run proto:startup` after changing src/browser/startup-policy.mjs.
  assert.deepEqual(json(startupCases()), startup.cases);
});
