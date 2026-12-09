import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const launcher = "scripts/qualify-broadcast-ffmpeg-builds.mjs";
const helper = "test/support/broadcast-fixture-ffmpeg.mjs";

const fakeFixture = `
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: Object.fromEntries(["ffmpeg", "chrome", "mediamtx", "resultsDir"].map(name => [name, { type: "string" }])) });
const ingest = basename(process.argv[1]) === "broadcast-browser.mjs";
const build = basename(values.ffmpeg);
const caseName = build + "/" + (ingest ? "ingest" : "parent-recovery");
await appendFile(process.env.FIXTURE_CALLS, caseName + "\\n");
const digest = async path => createHash("sha256").update(await readFile(path)).digest("hex");
const [commit, tree] = execFileSync("git", ["rev-parse", "HEAD", "HEAD^{tree}"], { encoding: "utf8" }).trim().split("\\n");
const ok = process.env.FIXTURE_OUTCOME !== "red" || caseName !== "stock/ingest";
const browserVersion = process.env.FIXTURE_OUTCOME === "different-chrome" && caseName === "in-house/parent-recovery" ? "Chrome 2" : "Chrome 1";
const receipt = { v: 1, kind: ingest ? "relayswarm-broadcast-browser-test" : "relayswarm-broadcast-parent-recovery", ok,
  failures: ok ? [] : ["controlled failure"],
  source: { commit, tree, trackedDirty: false },
  scope: { ffmpegBinarySha256: await digest(values.ffmpeg), ffmpegVersion: "ffmpeg version " + build, browserVersion,
    routerBinarySha256: await digest(values.mediamtx), routerArchiveSha256: "a".repeat(64),
    blockingPlaylistReload: true, playlistReloadProfile: "complete-segment-blocking" }
};
const file = ingest ? "broadcast-browser.json" : "broadcast-parent-recovery.json";
await writeFile(join(values.resultsDir, file), JSON.stringify(receipt));
console.log(caseName);
process.exitCode = ok ? 0 : 1;
`;

async function setup(t) {
  const scratch = await mkdtemp(join(tmpdir(), "paired-broadcast-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const checkout = join(scratch, "checkout");
  for (const path of [launcher, helper]) {
    const destination = join(checkout, path);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(new URL(`../${path}`, import.meta.url), destination);
  }
  await writeFile(join(checkout, "test/broadcast-browser.mjs"), fakeFixture);
  await writeFile(join(checkout, "test/broadcast-parent-recovery-browser.mjs"), fakeFixture);
  const git = (...args) => exec("git", args, { cwd: checkout });
  await git("init", "--quiet");
  await git("add", "--", ".");
  await git("-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Fixture inputs");

  const paths = Object.fromEntries(["stock", "in-house", "chrome", "mediamtx"].map(label => [label, join(scratch, label)]));
  const unexpectedCalls = join(scratch, "unexpected-executable-calls");
  for (const [label, path] of Object.entries(paths)) {
    await writeFile(path, `#!/bin/sh\nprintf '%s\\n' '${label}' >> "$UNEXPECTED_EXECUTABLE_CALLS"\nexit 1\n`, { mode: 0o700 });
  }
  const pin = sha256(await readFile(paths["in-house"]));
  const shim = join(scratch, "linux-platform.mjs");
  await writeFile(shim, `Object.defineProperty(process, "platform", { value: "linux" });\n`);
  return {
    pin,
    async run(name, outcome, pinArgs) {
      const results = join(scratch, name);
      const calls = join(scratch, `${name}-calls`);
      const args = ["--import", shim, launcher, "--mediamtx", paths.mediamtx, ...pinArgs, paths.stock, paths["in-house"], paths.chrome, results];
      const env = { ...process.env, FIXTURE_CALLS: calls, FIXTURE_OUTCOME: outcome, UNEXPECTED_EXECUTABLE_CALLS: unexpectedCalls };
      const result = await exec(process.execPath, args, { cwd: checkout, env, timeout: 30_000 }).then(value => ({ ...value, code: 0 }), error => error);
      await assert.rejects(readFile(unexpectedCalls), { code: "ENOENT" });
      return { process: result, results, calls };
    },
  };
}

const allCases = ["stock/ingest", "stock/parent-recovery", "in-house/ingest", "in-house/parent-recovery"];

test("missing or wrong independent pin never launches a build", async (t) => {
  const fixture = await setup(t);
  for (const [name, pinArgs, error] of [["missing", [], /Usage:/u], ["wrong", ["--in-house-sha256", "f".repeat(64)], /independently recorded/u]]) {
    const { process, results, calls } = await fixture.run(name, "green", pinArgs);
    assert.equal(process.code, 2);
    assert.match(process.stderr, error);
    await assert.rejects(readFile(calls), { code: "ENOENT" });
    await assert.rejects(readFile(join(results, "qualification.json")), { code: "ENOENT" });
  }
});

test("a red first fixture still runs all four cases and binds every receipt", async (t) => {
  const fixture = await setup(t);
  const { process, results, calls } = await fixture.run("red", "red", ["--in-house-sha256", fixture.pin]);
  assert.equal(process.code, 1);
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), allCases);
  const report = JSON.parse(await readFile(join(results, "qualification.json")));
  assert.equal(report.status, "fail");
  assert.deepEqual(report.cases.map(({ status }) => status), ["fail", "pass", "pass", "pass"]);
  assert.ok(Object.values(report.comparison).every(Boolean));
  for (const record of report.cases) {
    assert.deepEqual(record.sourceBefore, report.source);
    assert.deepEqual(record.sourceAfter, report.source);
    assert.equal(record.receipt.sha256, sha256(await readFile(join(results, record.receipt.path))));
    assert.equal((await readFile(join(results, record.build, record.fixture, "stdout.log"), "utf8")).trim(), `${record.build}/${record.fixture}`);
  }
});

test("all four valid cases only pass with matching Chrome evidence", async (t) => {
  const fixture = await setup(t);
  for (const [outcome, status, code] of [["green", "pass", 0], ["different-chrome", "fail", 1]]) {
    const { process, results } = await fixture.run(outcome, outcome, ["--in-house-sha256", fixture.pin]);
    assert.equal(process.code, code);
    const report = JSON.parse(await readFile(join(results, "qualification.json")));
    assert.equal(report.status, status);
    assert.deepEqual(report.cases.map(({ status }) => status), ["pass", "pass", "pass", "pass"]);
    assert.equal(report.comparison.chromeVersionMatches, status === "pass");
  }
});
