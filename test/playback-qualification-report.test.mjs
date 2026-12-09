import assert from "node:assert/strict";
import { test } from "node:test";
import { fixturePlaylistSegments } from "./playback-qualification-fixture.mjs";
import { projectAcceptedMedia } from "./playback-qualification-media.mjs";
import { evaluatePairedPlaybackGates, PLAYBACK_MODES, summarizePlaybackQualification } from "./playback-qualification-report.mjs";

const [origin, steadyOff, steadyOn] = PLAYBACK_MODES;
const visibleVideo = { documentState: "visible", videoCssVisible: true, videoIntersection: 1 };

function receipt(repeats, regimes = [{ id: "cold", roles: ["viewer"], healthyStart: true, sharingRoles: [] }]) {
  const trials = [];
  for (let trial = 1; trial <= repeats; trial++) {
    for (const { id: regime, roles } of regimes) {
      for (const mode of PLAYBACK_MODES) {
        trials.push({ trial, regime, mode, failures: [], viewers: roles.map(role => ({
          role, firstFrameMs: 300 + trial * 10, elapsedMediaMs: 5000, fourKMediaMs: 4000, timeTo4kMs: 1000, timeToSustained4kMs: 3000,
          fourKWindow: { horizonMs: 5000, coveredMs: 5000, fourKMs: 4000 },
          stalledMs: 0, droppedFrames: 1, presentedFrames: 120, totalVideoFrames: 125, fatalErrors: 0, liveLatencyMs: null,
          visibility: { atClick: { ...visibleVideo }, atCapture: { ...visibleVideo } },
          verifiedPeerBytes: mode === origin ? 0 : 50, consumedMediaBytes: 1000,
          originBodyBytes: 1100, originIncompleteBytes: 100, originOverlappingBodyBytes: 50,
          originRequests: 4, originIncompleteRequests: 1, originFailedRequests: 0, firstOriginRequestMs: 100, firstOriginResponseMs: 200,
        })) });
      }
    }
  }
  return { v: 2, plan: { profile: "loopback", repeats, observationMs: 5000, startupTimeoutMs: 25_000, regimes }, trials, failures: [] };
}

function receiptWithRoomHttp(repeats = 2) {
  const record = receipt(repeats, [{ id: "ahead-seeder", roles: ["leader", "joiner"], healthyStart: true, sharingRoles: ["leader", "joiner"] }]);
  record.v = 3;
  for (const attempt of record.trials) {
    const extraSeederBytes = attempt.mode === steadyOff ? 350 : 100;
    const joinerBytes = attempt.mode === origin ? 1100 : 900;
    attempt.roomHttp = { captureEpochMs: 10000, viewers: [
      { role: "joiner", originBodyBytes: joinerBytes, originIncompleteBytes: 100, originOverlappingBodyBytes: 50,
        originUnlocatedBodyBytes: 0, originRequests: 4, originIncompleteRequests: 1, originFailedRequests: 0 },
      { role: "leader", originBodyBytes: 1100 + extraSeederBytes, originIncompleteBytes: 100 + extraSeederBytes, originOverlappingBodyBytes: 50,
        originUnlocatedBodyBytes: 0, originRequests: 5, originIncompleteRequests: 2, originFailedRequests: 1 },
    ] };
  }
  return record;
}

function receiptWithNavigation(repeats) {
  const record = receiptWithRoomHttp(repeats);
  record.v = 4;
  for (const { mode, viewers } of record.trials) {
    for (const viewer of viewers) {
      const extra = mode === steadyOn && viewer.role === "joiner" ? 12 : 0;
      viewer.navigation = { navigationToReadyMs: 60 + extra, clientResponseEndMs: 30,
        clientEncodedBodyBytes: 200_000, clientDecodedBodyBytes: 800_000 };
    }
  }
  return record;
}

test("reports paired navigation readiness and JavaScript body sizes by viewer role", () => {
  const { execution, cohorts: [leader, joiner] } = summarizePlaybackQualification(receiptWithNavigation());
  assert.equal(execution.ok, true);
  assert.equal(joiner.metrics[origin].clientEncodedBodyBytes.p50, 200_000);
  assert.equal(joiner.metrics[origin].clientDecodedBodyBytes.p50, 800_000);
  assert.equal(joiner.metrics[origin].clientResponseEndMs.p50, 30);
  assert.equal(joiner.metrics[steadyOn].navigationToReadyMs.p50, 72);
  assert.equal(joiner.againstOrigin[steadyOn].navigationToReadyMs.p95, 12);
  assert.equal(leader.againstOrigin[steadyOn].navigationToReadyMs.p95, 0);
});

test("rejects missing and invalid v4 navigation samples without excluding v3 receipts", () => {
  const record = receiptWithNavigation();
  const [missing, empty, late, inconsistent] = record.trials.map(({ viewers }) => viewers[1]);
  delete missing.navigation;
  empty.navigation.clientEncodedBodyBytes = 0;
  late.navigation.clientResponseEndMs = late.navigation.navigationToReadyMs + 1;
  inconsistent.navigation.clientDecodedBodyBytes = inconsistent.navigation.clientEncodedBodyBytes - 1;
  const { execution, cohorts: [leader, joiner] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, false);
  assert.equal(execution.completeAttempts, 2);
  assert.equal(execution.issues.filter(issue => issue.endsWith("incomplete navigation sample for joiner")).length, 4);
  assert.equal(joiner.againstOrigin[steadyOn].navigationToReadyMs.n, 0);
  assert.equal(leader.againstOrigin[steadyOn].navigationToReadyMs.n, 0);
  const prior = summarizePlaybackQualification(receiptWithRoomHttp());
  assert.equal(prior.execution.ok, true);
  assert.equal(prior.cohorts[0].metrics[origin].navigationToReadyMs.n, 0);
});

test("compares both roles at the room cutoff, including partial bodies received after the seeder's own sample", () => {
  const record = receiptWithRoomHttp();
  record.trials.reverse();
  const { execution, acceptance, rooms: [room] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, true);
  assert.equal(room.regime, "ahead-seeder");
  assert.equal(room.metrics[origin].originBodyBytes.p50, 2300);
  assert.equal(room.metrics[steadyOff].originIncompleteBytes.p50, 550);
  assert.equal(room.metrics[steadyOff].originFailedRequests.p50, 1);
  assert.deepEqual(room.againstOrigin[steadyOff].originBodyBytes, { n: 2, min: 50, p50: 50, p95: 50, max: 50 });
  assert.equal(room.againstOrigin[steadyOn].originBodyBytes.p50, -200);
  assert.equal(acceptance.servingCost, "not-assessed");
});

test("omits room pairs when a role, counter or successful attempt is missing", () => {
  const record = receiptWithRoomHttp();
  const attempt = (trial, mode) => record.trials.find(row => row.trial === trial && row.mode === mode);
  delete attempt(1, origin).roomHttp;
  attempt(2, steadyOff).roomHttp.viewers[0].originBodyBytes = -1;
  attempt(2, steadyOn).roomHttp.viewers[1].role = "joiner";
  const { execution: missingMeasurements } = summarizePlaybackQualification(record);
  assert.equal(missingMeasurements.ok, false);
  assert.equal(missingMeasurements.issues.filter(message => message.endsWith("incomplete room HTTP sample")).length, 3);
  attempt(1, steadyOff).failures.push("fixture closed early");
  const { execution, rooms: [room] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, false);
  assert.equal(room.metrics[origin].originBodyBytes.n, 1);
  assert.equal(room.metrics[steadyOn].originBodyBytes.n, 1);
  assert.equal(room.metrics[steadyOff].originBodyBytes.n, 0);
  for (const mode of [steadyOff, steadyOn]) assert.equal(room.againstOrigin[mode].originBodyBytes.n, 0);
});

test("summarises nearest-rank timing and coverage without turning loopback into product acceptance", () => {
  const record = receipt(20);
  for (const { mode, viewers } of record.trials) if (mode === steadyOn) viewers[0].firstFrameMs += 73;
  const { execution, acceptance, cohorts: [cohort], rooms: [room] } = summarizePlaybackQualification(record);
  assert.deepEqual(execution, { ok: true, expectedAttempts: 60, completeAttempts: 60, issues: [] });
  assert.equal(room.metrics[origin].originBodyBytes.n, 0);
  assert.equal(acceptance.product, "not-assessed");
  assert.equal(acceptance.servingCost, "not-assessed");
  assert.deepEqual(cohort.metrics[origin].firstFrameMs, { n: 20, min: 310, p50: 400, p95: 490, max: 500 });
  assert.equal(cohort.metrics[origin].droppedFrameShare.p95, 1 / 125);
  assert.deepEqual(cohort.startup[steadyOn].added, { status: "pass", statistic: "p95", limit: 100, observed: 73, withinTarget: true, samples: 20, expected: 20 });
  assert.equal(cohort.quality[steadyOff].liveLatencyMs.status, "not-applicable");
  assert.equal(cohort.sharing[steadyOn].status, "not-applicable");
});

test("scores UHD share at the planned media-time horizon across uneven raw capture endpoints", () => {
  const record = receipt(20);
  const elapsedByMode = { [origin]: 5033.333, [steadyOff]: 4933.333, [steadyOn]: 5000 };
  for (const { mode, viewers: [viewer] } of record.trials) {
    viewer.elapsedMediaMs = elapsedByMode[mode];
    viewer.fourKMediaMs = viewer.elapsedMediaMs - 2000;
    viewer.fourKWindow.fourKMs = 3000;
    if (mode === steadyOn) {
      viewer.firstFrameMs += 33;
      viewer.timeTo4kMs += 33;
      viewer.timeToSustained4kMs += 33;
    }
  }
  const { execution, cohorts: [cohort] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, true);
  assert.equal(cohort.metrics[steadyOff].fourKMediaMs.p95, elapsedByMode[steadyOff] - 2000);
  assert.equal(cohort.metrics[steadyOff].elapsedMediaMs.p95, elapsedByMode[steadyOff]);
  assert.ok(cohort.againstOrigin[steadyOff].rawFourKShare.p95 < 0);
  for (const mode of PLAYBACK_MODES) assert.equal(cohort.metrics[mode].fourKShare.p95, 0.6);
  assert.equal(cohort.quality[steadyOff].fourKShare.status, "pass");
  assert.equal(cohort.quality[steadyOn].fourKShare.status, "pass");
  assert.equal(cohort.quality[steadyOn].timeTo4kMs.status, "fail");
  assert.equal(cohort.quality[steadyOn].timeToSustained4kMs.status, "fail");
  assert.equal(cohort.againstOrigin[steadyOn].firstFrameTo4kMs.p95, 0);
  assert.equal(cohort.againstOrigin[steadyOn].firstFrameToSustained4kMs.p95, 0);
});

test("partial, mismatched or impossible UHD window evidence leaves matched quality incomplete", () => {
  const record = receipt(20);
  const score = (trial, mode) => record.trials.find(attempt => attempt.trial === trial && attempt.mode === mode).viewers[0].fourKWindow;
  score(1, origin).coveredMs = 4999.999;
  score(2, steadyOff).horizonMs = 4999;
  score(2, steadyOn).fourKMs = 5000.001;
  const { execution, cohorts: [cohort] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, true);
  for (const mode of [steadyOff, steadyOn]) {
    assert.equal(cohort.quality[mode].fourKShare.status, "incomplete");
    assert.equal(cohort.quality[mode].fourKShare.samples, 18);
    assert.equal(cohort.againstOrigin[mode].rawFourKShare.n, 20);
  }
  assert.equal(cohort.startup[steadyOn].added.status, "pass");
});

test("legacy receipts preserve raw UHD observations without qualifying fixed-window shares", () => {
  const record = receipt(20);
  record.v = 1;
  for (const { viewers: [viewer] } of record.trials) delete viewer.fourKWindow;
  const { execution, cohorts: [cohort] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, true);
  assert.equal(cohort.metrics[origin].rawFourKShare.p95, 0.8);
  assert.equal(cohort.metrics[origin].fourKShare.n, 0);
  assert.deepEqual(cohort.quality[steadyOn].fourKShare,
    { status: "incomplete", statistic: "min", limit: 0, observed: null, withinTarget: null, samples: 0, expected: 20 });
});

test("requires visible in-viewport video at both samples on both sides of a drop-rate pair", () => {
  const record = receipt(20);
  record.trials.find(({ trial, mode }) => trial === 1 && mode === origin).viewers[0].visibility.atClick.videoIntersection = 0.8;
  record.trials.find(({ trial, mode }) => trial === 2 && mode === steadyOn).viewers[0].visibility.atCapture.documentState = "hidden";
  record.trials.find(({ trial, mode }) => trial === 3 && mode === steadyOn).viewers[0].visibility.atCapture.videoCssVisible = false;
  for (const { mode, viewers } of record.trials) if (mode === steadyOff) delete viewers[0].visibility;

  const { execution, cohorts: [cohort] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, true);
  assert.deepEqual(cohort.againstOrigin[steadyOn].rawDroppedFrameShare, { n: 20, min: 0, p50: 0, p95: 0, max: 0 });
  assert.equal(cohort.metrics[steadyOff].rawDroppedFrameShare.p95, 1 / 125);
  assert.deepEqual(cohort.quality[steadyOn].droppedFrameShare,
    { status: "incomplete", statistic: "p95", limit: 0, observed: 0, withinTarget: true, samples: 17, expected: 20 });
  assert.deepEqual(cohort.quality[steadyOff].droppedFrameShare,
    { status: "incomplete", statistic: "p95", limit: 0, observed: null, withinTarget: null, samples: 0, expected: 20 });
  assert.equal(cohort.startup[steadyOn].added.status, "pass");
});

test("visible video drop-rate comparisons keep the zero-increase limit", () => {
  const record = receipt(20);
  for (const { mode, viewers } of record.trials) if (mode === steadyOn) viewers[0].droppedFrames++;
  const { cohorts: [cohort] } = summarizePlaybackQualification(record);
  assert.equal(cohort.quality[steadyOff].droppedFrameShare.status, "pass");
  assert.equal(cohort.quality[steadyOn].droppedFrameShare.status, "fail");
  assert.equal(cohort.quality[steadyOn].droppedFrameShare.observed, 1 / 125);
});

test("pairs matched trials independently of row order and keeps small samples unqualified", () => {
  const record = receipt(2);
  const firstFrameMs = { [origin]: [100, 1000], [steadyOff]: [200, 1001], [steadyOn]: [1010, 110] };
  for (const { mode, trial, viewers } of record.trials) viewers[0].firstFrameMs = firstFrameMs[mode][trial - 1];
  record.trials.reverse();
  const { execution, cohorts: [cohort] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, true);
  assert.equal(cohort.againstOrigin[steadyOn].firstFrameMs.p95, 910);
  assert.equal(cohort.steadyOnMinusOff.firstFrameMs.p95, 810);
  assert.equal(cohort.startup[steadyOn].added.status, "insufficient-samples");
  assert.equal(cohort.startup[steadyOn].added.withinTarget, false);
});

test("only eligible roles receive the per-viewer sharing target and each missed trial stays visible", () => {
  const record = receipt(20, [{ id: "ahead-seeder", roles: ["leader", "joiner"], healthyStart: false, sharingRoles: ["joiner"] }]);
  const missed = record.trials.find(({ trial, mode }) => trial === 4 && mode === steadyOn).viewers[1];
  missed.verifiedPeerBytes = 49;
  const { cohorts: [leader, joiner] } = summarizePlaybackQualification(record);
  assert.equal(leader.sharing[steadyOn].status, "not-applicable");
  assert.equal(joiner.startup[steadyOn].added.status, "not-applicable");
  assert.equal(joiner.sharing[steadyOff].status, "pass");
  assert.equal(joiner.sharing[steadyOn].status, "fail");
  assert.deepEqual(joiner.sharing[steadyOn].belowTargetTrials, [4]);
  assert.equal(joiner.metrics[steadyOn].originIncompleteRequests.p95, 1);
  assert.equal(joiner.metrics[steadyOn].originIncompleteBytes.p95, 100);
  assert.equal(joiner.metrics[steadyOn].originOverlappingBodyBytes.p95, 50);
  assert.equal(joiner.metrics[steadyOn].firstOriginResponseMs.p95, 200);
});

test("one measured shortfall fails an eligible per-viewer share even below the tail sample minimum", () => {
  const record = receipt(1, [{ id: "ahead-seeder", roles: ["joiner"], healthyStart: true, sharingRoles: ["joiner"] }]);
  record.trials.find(attempt => attempt.mode === steadyOn).viewers[0].verifiedPeerBytes = 0;
  const { cohorts: [joiner] } = summarizePlaybackQualification(record);
  assert.equal(joiner.sharing[steadyOff].status, "insufficient-samples");
  assert.equal(joiner.sharing[steadyOn].status, "fail");
  assert.equal(joiner.startup[steadyOn].added.status, "insufficient-samples");
});

test("paired gate status requires successful execution and every applicable target for the chosen candidate", () => {
  const regimes = [{ id: "ahead-seeder", roles: ["leader", "joiner"], healthyStart: true, sharingRoles: ["joiner"] }];
  const record = receiptWithMatchedMedia(20, 2_000_000);
  record.plan.regimes = regimes;
  const shortfall = record.trials.find(row => row.trial === 4 && row.mode === steadyOn).viewers[1];
  shortfall.verifiedPeerBytes = 49;
  for (const { mode, viewers } of record.trials) if (mode === steadyOn) viewers[0].stalledMs = 100;

  const summary = summarizePlaybackQualification(record);
  assert.equal(summary.execution.ok, true);
  assert.deepEqual(evaluatePairedPlaybackGates(summary, steadyOff), { candidate: steadyOff, ok: true, failedGates: [] });
  const missed = evaluatePairedPlaybackGates(summary, steadyOn);
  assert.equal(missed.ok, false);
  assert.deepEqual(missed.failedGates.map(({ role, metric, status }) => [role, metric, status]), [
    ["leader", "stalledMs", "fail"],
    ["joiner", "verifiedPeerShare", "fail"],
  ]);

  const smoke = summarizePlaybackQualification(receipt(1, regimes));
  assert.equal(smoke.execution.ok, true);
  assert.equal(evaluatePairedPlaybackGates(smoke, steadyOff).ok, false);
  record.failures.push("fixture close failed");
  assert.deepEqual(evaluatePairedPlaybackGates(summarizePlaybackQualification(record), steadyOff), {
    candidate: steadyOff, ok: false, failedGates: [],
  });
});

test("an optional absolute 4K floor rejects equally degraded origin and candidate arms", () => {
  const record = receiptWithMatchedMedia(20, 2_000_000);
  const existing = summarizePlaybackQualification(record);
  assert.equal(evaluatePairedPlaybackGates(existing, steadyOff).ok, true);
  assert.equal(Object.hasOwn(existing.thresholds, "min4kShare"), false);
  assert.equal(Object.hasOwn(existing.cohorts[0], "absoluteFourKShare"), false);

  record.plan.min4kShare = 0.9;
  const summary = summarizePlaybackQualification(record);
  assert.equal(summary.thresholds.min4kShare, 0.9);
  assert.equal(summary.cohorts[0].quality[steadyOff].fourKShare.status, "pass");
  const result = evaluatePairedPlaybackGates(summary, steadyOff);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failedGates.map(({ mode, role, metric, status, observed }) => [mode, role, metric, status, observed]), [
    [origin, "leader", "absoluteFourKShare", "fail", 0.8],
    [steadyOff, "leader", "absoluteFourKShare", "fail", 0.8],
    [origin, "joiner", "absoluteFourKShare", "fail", 0.8],
    [steadyOff, "joiner", "absoluteFourKShare", "fail", 0.8],
  ]);
});

test("the absolute 4K floor accepts the exact threshold and checks every role of both selected arms", () => {
  const record = receiptWithMatchedMedia(20, 2_000_000);
  record.plan.min4kShare = 0.9;
  for (const { mode, viewers } of record.trials) {
    if (mode === steadyOn) continue;
    for (const viewer of viewers) {
      viewer.fourKWindow.fourKMs = 4500;
      viewer.fourKMediaMs = 4500;
    }
  }
  const score = () => evaluatePairedPlaybackGates(summarizePlaybackQualification(record), steadyOff);
  assert.equal(score().ok, true);

  record.trials.find(({ trial, mode }) => trial === 1 && mode === origin).viewers[1].fourKWindow.fourKMs--;
  const result = score();
  assert.equal(result.ok, false);
  assert.deepEqual(result.failedGates.map(({ mode, role, metric, samples }) => [mode, role, metric, samples]), [
    [origin, "joiner", "absoluteFourKShare", 20],
  ]);
});

test("the absolute 4K floor requires enough complete visible fixed-window samples", () => {
  const record = receipt(20);
  record.plan.min4kShare = 0.8;
  record.trials.find(({ trial, mode }) => trial === 1 && mode === origin).viewers[0].visibility.atCapture.videoIntersection = 0.99;
  record.trials.find(({ trial, mode }) => trial === 1 && mode === steadyOff).viewers[0].fourKWindow.coveredMs = 4999.999;
  const summary = summarizePlaybackQualification(record);
  assert.equal(summary.execution.ok, true);
  const result = evaluatePairedPlaybackGates(summary, steadyOff);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failedGates.filter(({ metric }) => metric === "absoluteFourKShare").map(({ mode, status, samples }) => [mode, status, samples]), [
    [origin, "incomplete", 19],
    [steadyOff, "incomplete", 19],
  ]);

  const small = receipt(19);
  small.plan.min4kShare = 0.8;
  assert.equal(summarizePlaybackQualification(small).cohorts[0].absoluteFourKShare[origin].status, "insufficient-samples");

  const historical = receipt(20);
  historical.v = 1;
  historical.plan.min4kShare = 0.8;
  for (const { viewers: [viewer] } of historical.trials) delete viewer.fourKWindow;
  const [cohort] = summarizePlaybackQualification(historical).cohorts;
  assert.equal(cohort.metrics[origin].rawFourKShare.n, 20);
  assert.equal(cohort.absoluteFourKShare[origin].samples, 0);
  assert.equal(cohort.absoluteFourKShare[origin].status, "incomplete");
});

test("rejects malformed absolute 4K floors in receipt plans", () => {
  const record = receipt(20);
  for (const invalid of [0, -0.1, 1.001, NaN, Infinity, "0.9", true, null]) {
    record.plan.min4kShare = invalid;
    assert.throws(() => summarizePlaybackQualification(record), /Invalid minimum 4K share/u);
  }
});

test("an empty run, failed attempt, retry, or absent role cannot qualify a cohort", () => {
  const empty = receipt(1);
  empty.trials = [];
  const noAttempts = summarizePlaybackQualification(empty);
  assert.equal(noAttempts.execution.completeAttempts, 0);
  assert.equal(noAttempts.execution.ok, false);
  assert.equal(noAttempts.cohorts[0].startup[steadyOn].added.status, "incomplete");

  const record = receipt(2);
  record.trials[0].failures.push("first frame deadline elapsed");
  record.trials.push({ ...record.trials[0], failures: [] });
  record.trials[1].viewers = [];
  record.trials[4].viewers[0].fatalErrors = 1;
  record.trials[5].failures.push("fixture terminates during playback");
  record.failures.push("cleanup timed out");
  const { execution, cohorts: [cohort] } = summarizePlaybackQualification(record);
  assert.equal(execution.ok, false);
  assert.equal(execution.completeAttempts, 2);
  for (const message of [/cleanup timed out/u, /duplicate attempt/u, /first frame deadline/u, /missing viewer/u, /fatal error/u, /fixture terminates/u]) {
    assert.ok(execution.issues.some(issue => message.test(issue)));
  }
  assert.equal(cohort.againstOrigin[steadyOn].firstFrameMs.n, 0);
  assert.equal(cohort.startup[steadyOn].added.status, "incomplete");
});

test("late first frames and playback that freezes after startup fail execution", () => {
  const record = receipt(1);
  record.trials[0].viewers[0].firstFrameMs = 25_001;
  Object.assign(record.trials[1].viewers[0], { elapsedMediaMs: 67, fourKMediaMs: 0 });
  const { execution } = summarizePlaybackQualification(record);
  assert.equal(execution.completeAttempts, 1);
  assert.equal(execution.ok, false);
  assert.ok(execution.issues.some(issue => issue.includes("first-frame deadline")));
  assert.ok(execution.issues.some(issue => issue.includes("insufficient rendered media progress")));
});

test("a plan can tighten timing but cannot elevate the topology or loosen the initial targets", () => {
  const record = receipt(1);
  record.plan.startupTargets = { maxAddedFirstFrameP95Ms: 75 };
  assert.equal(summarizePlaybackQualification(record).thresholds.maxAddedFirstFrameP95Ms, 75);
  record.plan.startupTargets.maxAddedFirstFrameP95Ms = 101;
  assert.throws(() => summarizePlaybackQualification(record), /Invalid startup target/u);
  record.plan.profile = "field";
  assert.throws(() => summarizePlaybackQualification(record), /Expected a loopback plan/u);
});

function receiptWithMatchedMedia(repeats, candidateResidualReduction = 0) {
  const record = receiptWithNavigation(repeats);
  const target = 6_441_068, extra = 6_537_700;
  record.v = 5;
  record.media = { sha256: "a".repeat(64), objects: [[1, 6, target], [1, 7, extra], [0, 6, 901_000]] };
  for (const { mode, roomHttp } of record.trials) {
    for (const viewer of roomHttp.viewers) {
      const leader = viewer.role === "leader";
      const candidate = mode !== origin;
      const total = candidate ? (leader ? 86_778_775 : 86_958_627) - candidateResidualReduction : (leader ? 85_482_244 : 85_639_744);
      const matched = target - (candidate ? (leader ? 477_292 : 573_440) : 0);
      viewer.originBodyBytes = total;
      viewer.matchedMedia = candidate
        ? { acceptedBefore: 2, acceptedAfter: 2, accepted: [[0, target], [1, extra]],
          http: [[0, matched, 2], [1, extra, 1], [2, total - matched - extra, leader ? 2 : 1]] }
        : { acceptedBefore: 1, acceptedAfter: 1, accepted: [[0, target]], http: [[0, matched, 1], [2, total - matched, leader ? 4 : 3]] };
    }
  }
  return record;
}

test("paired qualification requires strictly lower matched and whole-room HTTP in sharing regimes", () => {
  const regressions = summary => evaluatePairedPlaybackGates(summary, steadyOff).failedGates;
  const cold = summarizePlaybackQualification(receipt(20));
  assert.equal(evaluatePairedPlaybackGates(cold, steadyOff).ok, true);

  const matchedSavingsOnly = summarizePlaybackQualification(receiptWithMatchedMedia(20));
  assert.equal(matchedSavingsOnly.execution.ok, true);
  assert.deepEqual(regressions(matchedSavingsOnly).map(({ metric, status, observed }) => [metric, status, observed]), [
    ["originBodyBytes", "fail", 2_615_414],
  ]);

  const wholeRoomSavingsOnly = receiptWithMatchedMedia(20, 2_000_000);
  for (const { trial, mode, roomHttp } of wholeRoomSavingsOnly.trials) {
    if (trial > 2 || mode !== steadyOff) continue;
    for (const viewer of roomHttp.viewers) {
      const [target, , residual] = viewer.matchedMedia.http;
      const originalBytes = wholeRoomSavingsOnly.media.objects[0][2];
      residual[1] -= originalBytes - target[1];
      target[1] = originalBytes;
    }
  }
  assert.deepEqual(regressions(summarizePlaybackQualification(wholeRoomSavingsOnly)).map(({ metric, status, observed }) => [metric, status, observed]), [
    ["matchedOriginBodyBytes", "fail", 0],
  ]);

  const missingAttribution = receiptWithMatchedMedia(20, 2_000_000);
  delete missingAttribution.trials.find(({ mode }) => mode === steadyOff).roomHttp.viewers[0].matchedMedia;
  const incomplete = summarizePlaybackQualification(missingAttribution);
  assert.equal(incomplete.execution.ok, true);
  assert.deepEqual(regressions(incomplete).map(({ metric, status, samples }) => [metric, status, samples]), [
    ["matchedOriginBodyBytes", "incomplete", 19],
  ]);
});

test("reports matched accepted work when extra accepted and unfinished media raise raw room HTTP", () => {
  const summary = summarizePlaybackQualification(receiptWithMatchedMedia());
  const { matchedMedia, rooms: [room] } = summary;
  assert.equal(summary.execution.ok, true);
  assert.equal(matchedMedia.status, "complete");
  assert.equal(matchedMedia.comparisons.length, 4);
  const pair = matchedMedia.comparisons.find(row => row.trial === 1 && row.mode === steadyOff);
  assert.equal(pair.commonObjects, 2);
  assert.equal(pair.commonAcceptedBytes, 12_882_136);
  assert.equal(pair.candidateMatchedBytes, 11_831_404);
  assert.equal(pair.matchedDeltaBytes, -1_050_732);
  assert.equal(pair.residualDeltaBytes, 3_666_146);
  assert.deepEqual(pair.viewers.map(({ role, matchedDeltaBytes }) => [role, matchedDeltaBytes]),
    [["leader", -477_292], ["joiner", -573_440]]);
  assert.equal(pair.originOnlyMatchedBytes + pair.originOnlyResidualBytes, 171_121_988);
  assert.equal(pair.candidateMatchedBytes + pair.candidateResidualBytes, 173_737_402);
  assert.equal(room.againstOrigin[steadyOff].originBodyBytes.p95, 2_615_414);
});

test("keeps fixed-work evidence unavailable for historical receipts and incomplete for bad provenance", () => {
  assert.deepEqual(summarizePlaybackQualification(receiptWithNavigation()).matchedMedia, { status: "unavailable" });
  const record = receiptWithMatchedMedia();
  const candidate = record.trials.find(({ trial, mode }) => trial === 1 && mode === steadyOff);
  const media = candidate.roomHttp.viewers.find(viewer => viewer.role === "joiner").matchedMedia;
  const check = (change, expected) => {
    const original = structuredClone(media);
    change(media);
    const summary = summarizePlaybackQualification(record);
    assert.equal(summary.execution.ok, true, "fixed-work attribution is independent of the existing gates");
    assert.equal(summary.matchedMedia.status, "incomplete");
    const result = summary.matchedMedia.comparisons.find(row => row.trial === 1 && row.mode === steadyOff);
    assert.equal(result.status, "incomplete");
    assert.equal(result.matchedDeltaBytes, undefined);
    assert.equal(result.viewers.find(viewer => viewer.role === "joiner").candidateReason, expected);
    Object.assign(media, original);
  };
  check(sample => { sample.accepted[1] = sample.accepted[0]; }, "invalid-acceptance");
  check(sample => { sample.accepted[0][1]++; }, "invalid-acceptance");
  check(sample => { sample.acceptedBefore++; }, "invalid-acceptance");
  check(sample => { sample.acceptedAfter++; }, "invalid-acceptance");
  check(sample => { sample.http[1][0] = sample.http[0][0]; }, "invalid-attribution");
  check(sample => { sample.http[0][0] = 3; }, "invalid-attribution");
  check(sample => { sample.http[0][1]--; }, "invalid-attribution");
  check(sample => { sample.http[0][2]--; }, "invalid-attribution");
  const control = record.trials.find(({ trial, mode }) => trial === 1 && mode === origin).roomHttp.viewers[0].matchedMedia;
  control.http[0][1]--; control.http[1][1]++;
  const comparison = summarizePlaybackQualification(record).matchedMedia.comparisons
    .find(row => row.trial === 1 && row.mode === steadyOff);
  assert.equal(comparison.viewers.find(viewer => viewer.role === "joiner").originReason, "invalid-attribution");
  record.media.objects.push(record.media.objects[0]);
  assert.equal(summarizePlaybackQualification(record).matchedMedia.comparisons[0].reason, "invalid-fixture");
});

test("does not match across roles or score a failed room", () => {
  const record = receiptWithMatchedMedia();
  const row = record.trials.find(({ trial, mode }) => trial === 1 && mode === steadyOff);
  const { matchedMedia } = row.roomHttp.viewers.find(viewer => viewer.role === "joiner");
  matchedMedia.acceptedBefore = matchedMedia.acceptedAfter = 1;
  matchedMedia.accepted = [[1, record.media.objects[1][2]]];
  const comparison = () => summarizePlaybackQualification(record).matchedMedia.comparisons
    .find(pair => pair.trial === 1 && pair.mode === steadyOff);
  assert.equal(comparison().viewers.find(viewer => viewer.role === "joiner").reason, "no-common-accepted-objects");
  row.failures.push("viewer closed early");
  assert.equal(comparison().reason, "missing-room");
});

test("indexes the fixture from its HLS sequence and requires exact unambiguous full callbacks", () => {
  assert.deepEqual(fixturePlaylistSegments("#EXTM3U\r\n#EXT-X-MEDIA-SEQUENCE:26\r\n#EXTINF:2,\r\nsegment-00001.ts\r\n#EXTINF:2,\r\nsegment-00007.ts\r\n"), [
    { path: "segment-00001.ts", sequence: 26 }, { path: "segment-00007.ts", sequence: 27 },
  ]);
  assert.throws(() => fixturePlaylistSegments("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:bad\nsegment-00001.ts\n"), /Invalid synthetic/);
  assert.throws(() => fixturePlaylistSegments("#EXTM3U\nsegment-00001.ts\nsegment-00001.ts\n"), /Invalid synthetic/);
  const fragment = { playlist: "/media/uhd/index.m3u8", mediaType: "main", level: 1, sequence: 26, discontinuity: 0,
    size: 1000, part: null, rangeStart: null, rangeEnd: null };
  const fixture = { media: { objects: [[1, 26, 1000]] },
    objectIdsByFragment: new Map([[JSON.stringify([fragment.playlist, 1, 26]), 0]]) };
  const project = (row, count = 1, after = { count, timeOrigin: 1 }) =>
    projectAcceptedMedia({ count, timeOrigin: 1, fragments: [row] }, after, fixture);
  assert.deepEqual(project(fragment), [[0, 1000]]);
  assert.equal(project(fragment, 2), null);
  assert.equal(project(fragment, 1, { count: 2, timeOrigin: 1 }), null);
  assert.equal(project(fragment, 1, { count: 1, timeOrigin: 2 }), null);
  for (const change of [{ playlist: "/media/hd/index.m3u8" }, { size: 997 }, { level: 0 },
    { sequence: 1 }, { discontinuity: 1 }, { part: 0 }, { rangeEnd: 1000 }]) {
    assert.equal(project({ ...fragment, ...change }), null);
  }
  assert.equal(projectAcceptedMedia({ count: 2, timeOrigin: 1, fragments: [fragment, fragment] },
    { count: 2, timeOrigin: 1 }, fixture), null);
});

test("live accepted-object projection excludes callbacks beyond the HTTP cutoff", () => {
  const fragment = { playlist: "/media/uhd/index.m3u8", mediaType: "main", level: 1, sequence: 26, discontinuity: 0,
    size: 1000, part: null, rangeStart: null, rangeEnd: null };
  const fixture = { media: { objects: [[1, 26, 1000], [1, 27, 1000]] }, objectIdsByFragment: new Map([
    [JSON.stringify([fragment.playlist, 1, 26]), 0], [JSON.stringify([fragment.playlist, 1, 27]), 1],
  ]) };
  const before = { count: 2, timeOrigin: 1000, capturedEpochMs: 2001.5, fragments: [
    { ...fragment, acceptedEpochMs: 2000.5 }, { ...fragment, sequence: 27, acceptedEpochMs: 2001 },
  ] };
  const after = { count: 3, timeOrigin: 1000, capturedEpochMs: 2002 };
  const options = { cutoffEpochMs: 2000.5 };
  assert.deepEqual(projectAcceptedMedia(before, after, fixture, options), [[0, 1000]]);
  assert.equal(projectAcceptedMedia(before, after, fixture, { cutoffEpochMs: 2001.6 }), null);
  assert.equal(projectAcceptedMedia(before, { ...after, timeOrigin: 1001 }, fixture, options), null);
  assert.equal(projectAcceptedMedia(before, { ...after, count: 1 }, fixture, options), null);
  assert.equal(projectAcceptedMedia({ ...before, count: 3 }, after, fixture, options), null);
  assert.equal(projectAcceptedMedia({ ...before, fragments: before.fragments.toReversed() }, after, fixture, options), null);
  assert.equal(projectAcceptedMedia({ ...before, fragments: [before.fragments[0], fragment] }, after, fixture, options), null);
});

test("native accepted-object projection keeps the same sequence in different continuities distinct", () => {
  const fragment = { playlist: "/media/stream.m3u8", mediaType: "main", level: 0, sequence: 26, discontinuity: 0,
    size: 1000, part: null, rangeStart: null, rangeEnd: null };
  const resumed = { ...fragment, discontinuity: 1, size: 1200 };
  const fixture = { media: { objects: [[0, 26, 1000], [0, 26, 1200]] }, objectIdsByFragment: new Map([
    [JSON.stringify([fragment.playlist, 0, 26, 0]), 0],
    [JSON.stringify([fragment.playlist, 0, 26, 1]), 1],
  ]) };
  const before = { count: 2, timeOrigin: 1000, fragments: [fragment, resumed] };
  const after = { count: 2, timeOrigin: 1000 };
  const options = { matchDiscontinuities: true };
  assert.deepEqual(projectAcceptedMedia(before, after, fixture, options), [[0, 1000], [1, 1200]]);
  assert.equal(projectAcceptedMedia(before, after, fixture), null);
  for (const change of [{ discontinuity: 2 }, { size: 1000 }, { rangeStart: 0 }]) {
    assert.equal(projectAcceptedMedia({ ...before, fragments: [fragment, { ...resumed, ...change }] }, after, fixture, options), null);
  }
});
