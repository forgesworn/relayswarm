import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const linux = { skip: process.platform !== "linux" && "Launcher requires Linux" };
const launcher = "scripts/qualify-live-ffmpeg-builds.sh";
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");

// Supply finished receipts at the launcher's normal child-process boundary.
// No actual encoder, player, routing or origin process is invoked.
const fakePlayer = `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];
const encoder = option("--ffmpeg");
const label = basename(encoder);
const output = option("--resultsDir");
const scenario = process.env.RELAYSWARM_TEST_SCENARIO;
appendFileSync(process.env.RELAYSWARM_TEST_PLAYER_CALLS, JSON.stringify(args) + "\\n");
if (label === "stock" && scenario === "child-fail") process.exit(9);

mkdirSync(output);
const source = { commit: process.env.RELAYSWARM_TEST_COMMIT, dirty: false };
const media = {
  encoder: "ffmpeg version fixture-" + label,
  encoderBinarySha256: createHash("sha256").update(readFileSync(encoder)).digest("hex"),
  sha256: (label === "stock" ? "a" : "b").repeat(64),
};

if (basename(process.argv[1]) === "media-recovery-browser.mjs") {
  const journeys = [
    ["vod-repaired", "recovered"], ["live-repaired", "recovered"],
    ["repeated-corruption", "failed"], ["cancel-recovery", "cancelled"], ["progress-timeout", "failed"],
  ].map(([name, outcome]) => ({ name, ok: true, report: { player: { mediaRecovery: { outcome } } } }));
  const ok = label !== "stock" || scenario !== "recovery-fail";
  const receipt = {
    v: 1, kind: "real-mse-bounded-recovery", source, media, journeys, ok,
    failures: ok ? [] : ["MSE recovery failed"],
    scope: { network: "loopback HTTP", physicalDevices: false },
    browserVersion: "fixture-chrome",
  };
  if (label === "in-house") {
    if (scenario === "missing-journey") journeys.pop();
    if (scenario === "unexpected-outcome") journeys[0].report.player.mediaRecovery.outcome = "failed";
    if (scenario === "wrong-encoder") media.encoderBinarySha256 = "0".repeat(64);
    if (scenario === "chrome-drift") receipt.browserVersion = "different-chrome";
    if (scenario === "expired") receipt.expired = true;
  }
  writeFileSync(join(output, "media-recovery.json"), JSON.stringify(receipt));
  process.exit(ok ? 0 : 1);
}

if (basename(process.argv[1]) === "broadcast-parent-recovery-browser.mjs") {
  const receipt = {
    v: 1, kind: "relayswarm-broadcast-parent-recovery", ok: true, stage: "finished", failures: [],
    source: { commit: source.commit, tree: process.env.RELAYSWARM_TEST_TREE, trackedDirty: false },
    encoder: { version: media.encoder, binarySha256: media.encoderBinarySha256, producerVerified: true },
    scope: { network: "loopback", processAudit: "Linux /proc", recoveryLimitMs: 60000,
      browserVersion: "fixture-chrome", routerBinarySha256: "c".repeat(64), nodeVersion: process.version },
    crash: { parentExit: { signal: "SIGKILL" }, oldWorkers: { worker: { selectedEncoder: true } } },
    after: { killToBothDecodedMs: 10000, workers: { worker: { selectedEncoder: true } } },
    viewers: ["low", "high"].map(name => ({ name, navigations: 1, pageErrors: [],
      recovered: { start: { frames: 20, droppedFrames: 0, audioBytes: 40 }, end: { frames: 36, droppedFrames: 1, audioBytes: 75 } } })),
    teardown: { browserClosed: true, noEncoderWriter: true, noGuardianDirtyMarker: true, scratchRemoved: true },
  };
  if (label === "in-house") {
    if (scenario === "wrong-encoder") receipt.encoder.binarySha256 = "0".repeat(64);
    if (scenario === "wrong-producer") receipt.encoder.producerVerified = false;
    if (scenario === "wrong-worker") receipt.after.workers.worker.selectedEncoder = false;
    if (scenario === "wrong-tree") receipt.source.tree = "0".repeat(40);
    if (scenario === "stale-audio") receipt.viewers[1].recovered.end.audioBytes = 40;
    if (scenario === "writer-remains") receipt.teardown.noEncoderWriter = false;
    if (scenario === "chrome-drift") receipt.scope.browserVersion = "different-chrome";
    if (scenario === "router-drift") receipt.scope.routerBinarySha256 = "d".repeat(64);
  }
  writeFileSync(join(output, "broadcast-parent-recovery.json"), JSON.stringify(receipt));
  process.exit(0);
}

if (args.includes("--live-audience-horizon")) {
  const browserVersions = { donor: "fixture-chrome", audience: "fixture-chrome" };
  writeFileSync(join(output, "live-audience-horizon.json"), JSON.stringify({
    source, media,
    kind: "relayswarm-live-audience-horizon", v: 1,
    plan: { profile: "equal-peer-egress", sustained: true, repeats: 2, observationMs: 300000,
      targetLatencySeconds: { donor: 8, audience: 11 }, arms: ["stock", "audience-6s"],
      warmAhead: false, originMedia: "unpaced" },
    finishedAt: "2026-01-01T00:05:00Z", trials: Array.from({ length: 4 }, () => ({ egress: { browserVersions } })),
    environment: { platform: "linux", browser: "headless Chromium" },
    summary: { execution: { ok: true }, comparison: { status: "pass" } },
  }));
  process.exit(0);
}

writeFileSync(join(output, "live-audience-delay.json"), JSON.stringify({
  source, media,
  kind: "relayswarm-live-audience-delay", v: 2,
  plan: {
    profile: label === "in-house" && scenario === "wrong-profile" ? "equal-peer-egress" : "loopback",
    repeats: 2, observationMs: 30000, targetLatencySeconds: { donor: 8, audience: [8, 11] },
    warmAhead: false, originMedia: "unpaced",
    donorUploadBytesPerSecond: label === "in-house" && scenario === "plan-drift" ? 128000 : 1250000,
  },
  finishedAt: "2026-01-01T00:01:00Z", trials: [{}, {}, {}, {}],
  environment: { platform: "linux", browser: "headless Chromium", browserVersion: "fixture-chrome" },
  summary: { execution: { ok: true }, comparison: { status: label === "stock" && scenario === "verdict-fail" ? "fail" : "pass" } },
}));
`;

function fixture(t, profile = "audience-delay") {
  const root = mkdtempSync(join(tmpdir(), "relayswarm-ffmpeg-launcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), bin = join(root, "bin");
  const stock = join(bin, "stock"), inHouse = join(bin, "in-house"), chrome = join(bin, "chrome");
  const results = join(root, "results");
  const encoderCalls = join(root, "encoder-calls"), playerCalls = join(root, "player-calls");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  const recoveryProfile = profile === "media-recovery" || profile === "broadcast-parent-recovery";
  const sustainedHorizon = profile === "sustained-audience-horizon";
  const player = recoveryProfile ? `test/${profile}-browser.mjs` : "test/playback-qualification-browser.mjs";

  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "test"));
  mkdirSync(bin);
  copyFileSync(new URL(`../${launcher}`, import.meta.url), join(repo, launcher));
  chmodSync(join(repo, launcher), 0o755);
  writeFileSync(join(repo, player), fakePlayer);
  if (sustainedHorizon) {
    const browserSmoke = "test/support/peer-egress-browser-smoke.mjs";
    const seat = { browserVersion: "fixture-chrome" };
    const smoke = { ok: true, seats: { donor: seat, audience: seat } };
    mkdirSync(join(repo, "test/support"));
    writeFileSync(join(repo, browserSmoke), `console.log(JSON.stringify(${JSON.stringify(smoke)}));\n`);
    writeFileSync(join(bin, "sudo"), "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true,\"assessment\":{\"ok\":true}}'\n", { mode: 0o755 });
  }
  git("init", "--quiet");
  git("add", launcher, "test");
  git("-c", "user.name=Launcher fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Fixture launcher");

  writeFileSync(encoderCalls, "");
  writeFileSync(playerCalls, "");
  for (const [encoder, label] of [[stock, "stock"], [inHouse, "in-house"]]) {
    writeFileSync(encoder, `#!/bin/sh
[ "$#" -eq 1 ] && [ "$1" = '-version' ] || exit 91
printf '%s\\n' '${label}' >> "$RELAYSWARM_TEST_ENCODER_CALLS"
printf '%s\\n' 'ffmpeg version fixture-${label}'
`, { mode: 0o755 });
  }
  writeFileSync(chrome, "#!/bin/sh\nexit 92\n", { mode: 0o755 });

  const playbackFlags = sustainedHorizon
    ? ["--live-audience-horizon", "--sustained-live-comparison", "--equal-peer-egress",
      "--repeats", "2", "--observation-ms", "300000", "--warm-ahead", "off"]
    : ["--live-audience-delay", "--repeats", "2", "--observation-ms", "30000", "--warm-ahead", "off"];
  return {
    run({ scenario = "success", pin = hash(inHouse) } = {}) {
      const result = spawnSync(join(repo, launcher), [`--${profile}`, "--in-house-sha256", pin, stock, inHouse, chrome, results], {
        cwd: repo, encoding: "utf8", timeout: 15_000,
        env: { ...env, PATH: `${bin}:${env.PATH}`, RELAYSWARM_TEST_SCENARIO: scenario,
          RELAYSWARM_TEST_PLAYER_CALLS: playerCalls, RELAYSWARM_TEST_ENCODER_CALLS: encoderCalls,
          RELAYSWARM_TEST_COMMIT: git("rev-parse", "HEAD"), RELAYSWARM_TEST_TREE: git("rev-parse", "HEAD^{tree}") },
      });
      assert.ifError(result.error);
      return result;
    },
    encodersInvoked: () => readFileSync(encoderCalls, "utf8").split("\n").filter(Boolean),
    playerInvocations: () => readFileSync(playerCalls, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)),
    buildsExist: () => existsSync(results),
    expectedInvocations: [[stock, "stock"], [inHouse, "in-house"]].map(([encoder, label]) => [
      "--chrome", chrome, "--ffmpeg", encoder,
      ...(recoveryProfile ? [] : playbackFlags),
      "--resultsDir", join(results, label),
    ]),
  };
}

test("paired sustained audience horizon launches two calibrated five-minute pairs for each encoder", linux, t => {
  const f = fixture(t, "sustained-audience-horizon");
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.encodersInvoked(), ["stock", "in-house"]);
  assert.deepEqual(f.playerInvocations(), f.expectedInvocations);
  assert.match(result.stdout, /stock FFmpeg sustained-audience-horizon verdict: pass/);
  assert.match(result.stdout, /in-house FFmpeg sustained-audience-horizon verdict: pass/);
});

test("paired MSE recovery accepts both complete journeys with distinct media digests", linux, t => {
  const f = fixture(t, "media-recovery");
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.playerInvocations(), f.expectedInvocations);
  assert.match(result.stdout, /stock FFmpeg media-recovery verdict: pass/);
  assert.match(result.stdout, /in-house FFmpeg media-recovery verdict: pass/);
});

for (const [scenario, description, message] of [
  ["recovery-fail", "runs the second build after the first fails", /stock FFmpeg exited 1/],
  ["missing-journey", "rejects a partial receipt", /in-house FFmpeg did not produce a complete media-recovery receipt/],
  ["unexpected-outcome", "rejects an incorrect recovery outcome", /in-house FFmpeg did not produce a complete media-recovery receipt/],
  ["wrong-encoder", "rejects a receipt from a different encoder", /in-house FFmpeg did not produce a complete media-recovery receipt/],
  ["expired", "rejects an expired receipt", /in-house FFmpeg did not produce a complete media-recovery receipt/],
  ["chrome-drift", "rejects a different Chrome version", /Media recovery receipts must agree on the Chrome build/],
]) {
  test(`paired MSE recovery ${description}`, linux, t => {
    const f = fixture(t, "media-recovery");
    const result = f.run({ scenario });
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(f.playerInvocations(), f.expectedInvocations);
    assert.match(result.stderr, message);
  });
}

test("paired FFmpeg launcher rejects a wrong independent pin before starting either executable", linux, t => {
  const f = fixture(t);
  const result = f.run({ pin: "0".repeat(64) });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /does not match the SHA-256 supplied from its build record/);
  assert.deepEqual(f.encodersInvoked(), []);
  assert.deepEqual(f.playerInvocations(), []);
  assert.equal(f.buildsExist(), false);
});

test("paired broadcaster restart accepts both verified same-page recovery receipts", linux, t => {
  const f = fixture(t, "broadcast-parent-recovery");
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.playerInvocations(), f.expectedInvocations);
  assert.match(result.stdout, /stock FFmpeg broadcast-parent-recovery verdict: pass/);
  assert.match(result.stdout, /in-house FFmpeg broadcast-parent-recovery verdict: pass/);
});

for (const [scenario, description, message] of [
  ["child-fail", "attempts both builds after the first fails", /stock FFmpeg exited 9/],
  ["wrong-encoder", "rejects a different executable digest"],
  ["wrong-producer", "rejects missing producer verification"],
  ["wrong-worker", "rejects a worker with the wrong executable"],
  ["wrong-tree", "rejects a different source tree"],
  ["stale-audio", "rejects a recovered viewer without fresh decoded audio"],
  ["writer-remains", "rejects a surviving writer"],
  ["chrome-drift", "rejects different Chrome builds", /must agree on Chrome, MediaMTX and Node/],
  ["router-drift", "rejects different MediaMTX binaries", /must agree on Chrome, MediaMTX and Node/],
]) {
  test(`paired broadcaster restart ${description}`, linux, t => {
    const f = fixture(t, "broadcast-parent-recovery");
    const result = f.run({ scenario });
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(f.playerInvocations(), f.expectedInvocations);
    assert.match(result.stderr, message ?? /in-house FFmpeg did not produce a complete broadcast-parent-recovery receipt/);
  });
}

test("paired FFmpeg launcher accepts matching plans from distinct encoders", linux, t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.encodersInvoked(), ["stock", "in-house"]);
  assert.deepEqual(f.playerInvocations(), f.expectedInvocations);
  assert.match(result.stdout, /stock FFmpeg audience-delay verdict: pass/);
  assert.match(result.stdout, /in-house FFmpeg audience-delay verdict: pass/);
});

for (const [scenario, description, message, report] of [
  ["verdict-fail", "runs both builds when the stock comparison is red", /stock FFmpeg audience-delay verdict: fail/, "stdout"],
  ["child-fail", "runs the in-house build after the stock child fails", /stock FFmpeg exited 9/, "stderr"],
  ["wrong-profile", "rejects a receipt from the wrong profile", /in-house FFmpeg did not produce a complete audience-delay receipt/, "stderr"],
  ["plan-drift", "rejects individually valid receipts with different plans", /Receipts must agree on the plan/, "stderr"],
]) {
  test(`paired FFmpeg launcher ${description}`, linux, t => {
    const f = fixture(t);
    const result = f.run({ scenario });
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(f.playerInvocations(), f.expectedInvocations);
    assert.match(result[report], message);
    if (scenario === "verdict-fail") assert.match(result.stdout, /in-house FFmpeg audience-delay verdict: pass/);
  });
}
