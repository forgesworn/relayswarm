import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const linux = { skip: process.platform !== "linux" && "Launcher requires Linux" };
const launcher = "scripts/qualify-live-ffmpeg-builds.sh";
const player = "test/playback-qualification-browser.mjs";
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
writeFileSync(join(output, "live-audience-delay.json"), JSON.stringify({
  source: { commit: process.env.RELAYSWARM_TEST_COMMIT, dirty: false },
  kind: "relayswarm-live-audience-delay", v: 2,
  media: {
    encoder: "ffmpeg version fixture-" + label,
    encoderBinarySha256: createHash("sha256").update(readFileSync(encoder)).digest("hex"),
    sha256: (label === "stock" ? "a" : "b").repeat(64),
  },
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

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "relayswarm-ffmpeg-launcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), bin = join(root, "bin");
  const stock = join(bin, "stock"), inHouse = join(bin, "in-house"), chrome = join(bin, "chrome");
  const results = join(root, "results");
  const encoderCalls = join(root, "encoder-calls"), playerCalls = join(root, "player-calls");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();

  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "test"));
  mkdirSync(bin);
  copyFileSync(new URL(`../${launcher}`, import.meta.url), join(repo, launcher));
  chmodSync(join(repo, launcher), 0o755);
  writeFileSync(join(repo, player), fakePlayer);
  git("init", "--quiet");
  git("add", launcher, player);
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

  return {
    run({ scenario = "success", pin = hash(inHouse) } = {}) {
      const result = spawnSync(join(repo, launcher), ["--audience-delay", "--in-house-sha256", pin, stock, inHouse, chrome, results], {
        cwd: repo, encoding: "utf8", timeout: 15_000,
        env: { ...env, RELAYSWARM_TEST_SCENARIO: scenario,
          RELAYSWARM_TEST_PLAYER_CALLS: playerCalls, RELAYSWARM_TEST_ENCODER_CALLS: encoderCalls,
          RELAYSWARM_TEST_COMMIT: git("rev-parse", "HEAD") },
      });
      assert.ifError(result.error);
      return result;
    },
    encodersInvoked: () => readFileSync(encoderCalls, "utf8").split("\n").filter(Boolean),
    playerInvocations: () => readFileSync(playerCalls, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)),
    buildsExist: () => existsSync(results),
    expectedInvocations: [[stock, "stock"], [inHouse, "in-house"]].map(([encoder, label]) => [
      "--chrome", chrome, "--ffmpeg", encoder,
      "--live-audience-delay", "--repeats", "2", "--observation-ms", "30000", "--warm-ahead", "off",
      "--resultsDir", join(results, label),
    ]),
  };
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
