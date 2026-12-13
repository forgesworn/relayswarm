import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { reportFieldCost } from "../scripts/field-cost-report.mjs";

const durationMs = 1800000;
const mediaSha256 = "08cc5e7fd4ea0dcbd6415ba3d3e4caee67bcb3a32c45c2ebbef078c42d982960";
const revision = "e536132bead41ee473c206f588b6404a6dadc417";
const roomPlan = () => ({ version: 1, revision, mediaSha256, durationMs, viewers: [
  { role: "receiver", viewerMs: 1800000 }, { role: "seeder", viewerMs: 1800000 },
] });
const window = startMs => ({
  startMs, endMs: startMs + durationMs, mediaSha256,
  viewers: ["seeder", "receiver"].map(role => ({
    role, viewerMs: durationMs, qualitySampleMs: durationMs, atTargetMs: 1750000, liveLagP95Ms: 3000,
  })),
});
const snapshots = (window, startBytes, endBytes) => ({
  start: { atMs: window.startMs, egressBytes: startBytes, generation: "meter-epoch" },
  end: { atMs: window.endMs, egressBytes: endBytes, generation: "meter-epoch" },
});
function receipt() {
  const originOnly = window(100000000);
  const peerFirst = window(102000000);
  const meter = (meterId, first, second, tariff) => ({
    meterId, audience: "exclusive", tariff,
    snapshots: { originOnly: snapshots(originOnly, 0, first), peerFirst: snapshots(peerFirst, first + 100, first + 100 + second) },
  });
  return {
    version: 1,
    revision,
    quality: { width: 1920, height: 1080, minTargetPermille: 950, maxTargetDeltaPermille: 25,
      maxLiveLagP95Ms: 5000, maxLiveLagDeltaMs: 500 },
    windows: { originOnly, peerFirst },
    boundaries: {
      origin: meter("https-egress", 200, 100, { currency: "GBP", unitBytes: 100, referenceBytes: 50,
        tiers: [{ throughBytes: 100, microsPerUnit: 100 }, { throughBytes: null, microsPerUnit: 300 }] }),
      turn: meter("turn-egress", 0, 250, { currency: "GBP", unitBytes: 200, referenceBytes: 0,
        tiers: [{ throughBytes: null, microsPerUnit: 400 }] }),
      signalling: "includedInOrigin",
    },
  };
}

test("matches the full room, counts unbundled egress once and prices crossed tariff tiers", () => {
  const input = receipt();
  input.windows.peerFirst.viewers.reverse();
  const report = reportFieldCost(input, roomPlan());
  assert.deepEqual(report.roomCoverage, { status: "matched-plan", viewerCount: 2, durationMs });
  assert.equal(report.matchedViewerMs, 3600000);
  assert.deepEqual(report.providerEgress, {
    status: "assessed",
    perBoundary: {
      origin: { originOnly: 200, peerFirst: 100, delta: -100 },
      turn: { originOnly: 0, peerFirst: 250, delta: 250 },
      signalling: { includedIn: "origin" },
    },
    totalBytes: { originOnly: 200, peerFirst: 350, delta: 150 },
  });
  assert.deepEqual(report.incrementalCost, {
    status: "assessed", currency: "GBP",
    estimatedMicros: { originOnly: 500, peerFirst: 700, delta: 200 },
    estimatedMicrosPerViewerHour: { originOnly: 500, peerFirst: 700, delta: 200 },
  });
  assert.doesNotMatch(JSON.stringify(report), /https-egress|turn-egress|meter-epoch/u);
  assert.equal(JSON.stringify(report).includes(mediaSha256), false);
});

test("rounds cost after summing and labels unassessed legacy room coverage", () => {
  const input = receipt();
  for (const arm of Object.values(input.windows)) arm.viewers.pop();
  input.boundaries.origin.tariff = { currency: "GBP", unitBytes: 3, referenceBytes: 0,
    tiers: [{ throughBytes: null, microsPerUnit: 1 }] };
  input.boundaries.turn.tariff.tiers[0].microsPerUnit = 0;
  const report = reportFieldCost(input);
  assert.deepEqual(report.roomCoverage, { status: "unassessed", reason: "missing-room-plan" });
  assert.match(report.scope, /reported viewers only/u);
  assert.equal(report.matchedViewerMs, durationMs);
  assert.deepEqual(report.incrementalCost, {
    status: "assessed", currency: "GBP",
    estimatedMicros: { originOnly: 67, peerFirst: 33, delta: -33 },
    estimatedMicrosPerViewerHour: { originOnly: 133, peerFirst: 67, delta: -67 },
  });
});

test("rejects an identical viewer omission in both arms", () => {
  const input = receipt();
  for (const arm of Object.values(input.windows)) arm.viewers.shift();
  assert.equal(reportFieldCost(input).providerEgress.status, "assessed");
  assert.throws(() => reportFieldCost(input, roomPlan()), /viewer roles differ from the room plan/u);
});

test("accepts planned partial attendance and rejects equal unplanned exposure loss", () => {
  const input = receipt(), plan = roomPlan();
  plan.viewers.find(viewer => viewer.role === "receiver").viewerMs = 1200000;
  for (const arm of Object.values(input.windows)) {
    Object.assign(arm.viewers.find(viewer => viewer.role === "receiver"), { viewerMs: 1200000, qualitySampleMs: 1200000, atTargetMs: 1180000 });
  }
  assert.equal(reportFieldCost(input, plan).matchedViewerMs, 3000000);
  assert.throws(() => reportFieldCost(input, roomPlan()), /viewer exposure differs from the room plan/u);
});

test("binds the room plan to the exact source, media, window and unique roles", () => {
  const input = receipt();
  assert.throws(() => reportFieldCost(input, { ...roomPlan(), revision: "0".repeat(40) }), /plan source revision or media digest/u);
  assert.throws(() => reportFieldCost(input, { ...roomPlan(), mediaSha256: "f".repeat(64) }), /plan source revision or media digest/u);
  assert.throws(() => reportFieldCost(input, { ...roomPlan(), durationMs: durationMs + 1 }), /window duration differs/u);
  const plan = roomPlan();
  plan.viewers[0].role = plan.viewers[1].role;
  assert.throws(() => reportFieldCost(input, plan), /Invalid planned viewer role or exposure/u);
  plan.viewers[0].role = "another-receiver";
  assert.throws(() => reportFieldCost(input, plan), /viewer roles differ/u);
});

test("CLI requires a separate plan unless the operator explicitly reads a legacy receipt", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "relayswarm-field-cost-test-"));
  try {
    const input = receipt(), receiptPath = join(scratch, "receipt.json"), planPath = join(scratch, "plan.json");
    const command = fileURLToPath(new URL("../scripts/field-cost-report.mjs", import.meta.url));
    const run = (...args) => spawnSync(process.execPath, [command, ...args], { encoding: "utf8", timeout: 5000 });
    for (const arm of Object.values(input.windows)) arm.viewers.shift();
    await Promise.all([writeFile(receiptPath, JSON.stringify(input)), writeFile(planPath, JSON.stringify(roomPlan()))]);
    const missing = run(receiptPath);
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /FIELD-RECEIPT\.json ROOM-PLAN\.json/u);
    assert.equal(missing.stdout, "");
    const strict = run(receiptPath, planPath);
    assert.equal(strict.status, 1, strict.stderr);
    assert.match(strict.stderr, /viewer roles differ from the room plan/u);
    assert.equal(strict.stdout, "");
    const legacy = run("--legacy", receiptPath);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.equal(JSON.parse(legacy.stdout).roomCoverage.status, "unassessed");
    await writeFile(receiptPath, JSON.stringify(receipt()));
    const complete = run(receiptPath, planPath);
    assert.equal(complete.status, 0, complete.stderr);
    assert.equal(JSON.parse(complete.stdout).roomCoverage.status, "matched-plan");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("missing providers and rates are explicitly unassessed", () => {
  const input = receipt();
  delete input.boundaries.turn.tariff;
  let report = reportFieldCost(input, roomPlan());
  assert.equal(report.providerEgress.status, "assessed");
  assert.deepEqual(report.incrementalCost, { status: "unassessed", missingCounters: [], missingTariffs: ["turn"] });
  delete input.boundaries.origin.snapshots.peerFirst;
  delete input.boundaries.signalling;
  report = reportFieldCost(input, roomPlan());
  assert.equal(report.providerEgress.status, "unassessed");
  assert.deepEqual(report.providerEgress.missingCounters, ["origin", "signalling"]);
  assert.equal(report.providerEgress.perBoundary.origin, null);
  assert.equal("totalBytes" in report.providerEgress, false);
  assert.deepEqual(report.incrementalCost, { status: "unassessed", missingCounters: ["origin", "signalling"], missingTariffs: ["turn", "signalling"] });
});

const failures = [
  ["revision", input => { input.revision = "e536132"; }, /exact source revision/u],
  ["missing media digest", input => { delete input.windows.peerFirst.mediaSha256; }, /SHA-256 input media digest/u],
  ["malformed media digest", input => { input.windows.originOnly.mediaSha256 = "6c61"; }, /SHA-256 input media digest/u],
  ["different source media", input => { input.windows.peerFirst.mediaSha256 = "f".repeat(64); }, /Unmatched input media digest/u],
  ["duplicated meter", input => { input.boundaries.turn.meterId = input.boundaries.origin.meterId; }, /counted more than once/u],
  ["shared audience", input => { input.boundaries.turn.audience = "shared"; }, /exclusive provider/u],
  ["counter regression", input => { input.boundaries.origin.snapshots.peerFirst.end.egressBytes = 1; }, /counter reset/u],
  ["new epoch with higher counter", input => { input.boundaries.origin.snapshots.peerFirst.start.generation = "restarted"; }, /counter reset/u],
  ["truncated snapshot", input => { input.boundaries.turn.snapshots.peerFirst.end.atMs--; }, /complete playback window/u],
  ["overlapping playback", input => { input.windows.peerFirst = window(input.windows.originOnly.startMs + 1); }, /equally long and disjoint/u],
  ["duplicate viewer", input => { input.windows.peerFirst.viewers.push(input.windows.peerFirst.viewers[0]); }, /duplicate .* viewer role/u],
  ["unmatched exposure", input => { input.windows.peerFirst.viewers[0].viewerMs--; input.windows.peerFirst.viewers[0].qualitySampleMs--; }, /unmatched viewer/iu],
  ["partial quality sample", input => { input.windows.peerFirst.viewers[0].qualitySampleMs--; }, /unusable .* quality/iu],
  ["missing displayed quality", input => { input.windows.peerFirst.viewers[0].atTargetMs = 0; }, /unusable .* quality/iu],
  ["unmatched target share", input => { input.quality.maxTargetDeltaPermille = 5; input.windows.peerFirst.viewers[0].atTargetMs = 1720000; }, /unmatched displayed/iu],
  ["unmatched live lag", input => { input.windows.peerFirst.viewers[0].liveLagP95Ms = 3501; }, /unmatched displayed/iu],
  ["unbounded final tier missing", input => { input.boundaries.turn.tariff.tiers[0].throughBytes = 100; }, /tier bounds/u],
  ["mixed currencies", input => { input.boundaries.origin.tariff.currency = "EUR"; }, /single currency/u],
];
for (const [name, mutate, reason] of failures) {
  test("rejects " + name, () => {
    const input = receipt();
    mutate(input);
    assert.throws(() => reportFieldCost(input), reason);
  });
}

test("phase evidence catches a missing high-quality handoff despite matched aggregate playback", () => {
  const input = receipt(), plan = roomPlan();
  const phases = plan.viewers[0].phases = [0, 1].map(i => ({
    startMs: i * 900000, endMs: (i + 1) * 900000, width: i ? 1280 : 640, height: i ? 720 : 360,
  }));
  Object.assign(input.quality, { width: 640, height: 360 });
  assert.throws(() => reportFieldCost(input, plan), /Missing rendition phases/);
  for (const [arm, entry] of Object.entries(input.windows)) {
    entry.viewers.find(v => v.role === "receiver").phases = phases.map(phase => ({
      ...phase, frames: 10, audioBytes: 5000, verifiedPeerBytes: arm === "peerFirst" ? 8540 : 0,
    }));
  }
  assert.equal(reportFieldCost(input, plan).roomCoverage.matchedPhases, 2);
  for (const change of [{ startMs: 899999 }, { endMs: 1800001 }, { height: 240 }]) {
    const invalid = structuredClone(plan);
    Object.assign(invalid.viewers[0].phases[1], change);
    assert.throws(() => reportFieldCost(input, invalid), /Invalid rendition interval/);
  }
  for (const [key, value] of [["height", 360], ["frames", 0], ["audioBytes", 0], ["verifiedPeerBytes", 0], ["startMs", 899999]]) {
    const invalid = structuredClone(input);
    invalid.windows.peerFirst.viewers[1].phases[1][key] = value;
    assert.throws(() => reportFieldCost(invalid, plan), /planned phase/);
  }
  input.windows.originOnly.viewers[1].phases[0].verifiedPeerBytes = 1;
  assert.throws(() => reportFieldCost(input, plan), /planned phase/);
});

test("the private dashboard separates origin savings, total increase and unassessed cost", async () => {
  const { fieldDashboard } = await import("../scripts/field-dashboard.mjs");
  const input = receipt(), plan = roomPlan();
  const html = fieldDashboard(input, plan);
  assert.match(html, /100 B less/);
  assert.match(html, /150 B more/);
  assert.match(html, /GBP 0.000200 more/);
  assert.doesNotMatch(html, /https-egress|turn-egress|meter-epoch|<script|receiver|seeder/);
  assert.throws(() => fieldDashboard(input), /plan/);
  delete input.boundaries.turn;
  const missing = fieldDashboard(input, plan);
  assert.match(missing, /Total provider traffic<\/h2><strong>Unassessed/);
  assert.doesNotMatch(missing, /GBP/);
});
