#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { fingerprintFixtureExecutable, sameExecutableFile } from "../test/support/broadcast-fixture-ffmpeg.mjs";

const exec = promisify(execFile);
const checkout = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const digestPattern = /^[0-9a-f]{64}$/u;
const fixtures = [
  { name: "ingest", entry: "test/broadcast-browser.mjs", file: "broadcast-browser.json", kind: "relayswarm-broadcast-browser-test" },
  { name: "parent-recovery", entry: "test/broadcast-parent-recovery-browser.mjs", file: "broadcast-parent-recovery.json", kind: "relayswarm-broadcast-parent-recovery" },
];

const git = async (...args) => (await exec("git", args, { cwd: checkout, timeout: 5000 })).stdout.trim();
async function readSource() {
  const [revision, status] = await Promise.all([git("rev-parse", "HEAD", "HEAD^{tree}"), git("status", "--porcelain", "--untracked-files=all")]);
  const [commit, tree] = revision.split("\n");
  return { commit, tree, dirty: Boolean(status) };
}
const sameSource = (actual, expected) => actual.commit === expected.commit && actual.tree === expected.tree && actual.dirty === false;

async function canonicalPath(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = await canonicalPath(dirname(path));
    return join(parent, basename(path));
  }
}

async function runChild(args, output) {
  const stdout = await open(join(output, "stdout.log"), "wx", 0o600);
  try {
    const stderr = await open(join(output, "stderr.log"), "wx", 0o600);
    try {
      return await new Promise((done) => {
        const child = spawn(process.execPath, args, { cwd: checkout, stdio: ["ignore", stdout.fd, stderr.fd] });
        child.once("error", (error) => done({ code: null, signal: null, error: error.message }));
        child.once("close", (code, signal) => done({ code, signal, error: null }));
      });
    } finally { await stderr.close(); }
  } finally { await stdout.close(); }
}

async function matchingInputs(pinned) {
  for (const [name, input] of Object.entries(pinned)) {
    const actual = await lstat(input.path, { bigint: true });
    if (!sameExecutableFile(actual, input.fileIdentity)) throw new Error(`${name} executable changed during qualification.`);
  }
}

function checkReceipt(receipt, fixture, build, router, expectedSource) {
  const scope = receipt?.scope;
  if (receipt?.v !== 1 || receipt.kind !== fixture.kind || typeof receipt.ok !== "boolean" || !Array.isArray(receipt.failures)) throw new Error("Unexpected or incomplete fixture receipt.");
  if (scope?.ffmpegBinarySha256 !== build.sha256 || typeof scope.ffmpegVersion !== "string" || !/^ffmpeg version \S/u.test(scope.ffmpegVersion)) throw new Error("Fixture FFmpeg provenance does not match the pinned executable.");
  if (scope.routerBinarySha256 !== router.sha256 || typeof scope.routerArchiveSha256 !== "string" || !digestPattern.test(scope.routerArchiveSha256)) throw new Error("Fixture MediaMTX provenance does not match the pinned executable.");
  if (typeof scope.browserVersion !== "string" || !scope.browserVersion.trim()) throw new Error("Fixture did not observe its Chrome version.");
  if (fixture.name === "parent-recovery") {
    const source = receipt.source;
    if (source?.commit !== expectedSource.commit || source.tree !== expectedSource.tree || source.trackedDirty !== false) throw new Error("Parent-recovery receipt source does not match the clean checkout.");
  } else if (scope.blockingPlaylistReload !== true || scope.playlistReloadProfile !== "complete-segment-blocking") {
    throw new Error("Ingest receipt did not use the stock playlist reload profile.");
  }
  if (receipt.ok && receipt.failures.length !== 0) throw new Error("Passing fixture receipt includes failures.");
  return { ok: receipt.ok, ffmpegVersion: scope.ffmpegVersion, browserVersion: scope.browserVersion, routerArchiveSha256: scope.routerArchiveSha256 };
}

async function qualifyCase(results, buildName, fixture, binaries, source) {
  const build = binaries[buildName];
  const inputs = { [buildName]: build, chrome: binaries.chrome, mediamtx: binaries.mediamtx };
  const output = join(results, buildName, fixture.name);
  const record = { build: buildName, fixture: fixture.name, status: "incomplete", problems: [], sourceBefore: null, sourceAfter: null, exit: null, receipt: null };
  try {
    await mkdir(output, { mode: 0o700, recursive: true });
    record.sourceBefore = await readSource();
    if (!sameSource(record.sourceBefore, source)) throw new Error("Source checkout changed before the fixture.");
    await matchingInputs(inputs);
    const args = [fixture.entry, "--ffmpeg", build.path, "--chrome", binaries.chrome.path, "--mediamtx", binaries.mediamtx.path, "--resultsDir", output];
    try { record.exit = await runChild(args, output); }
    catch (error) { record.problems.push(error.message); }
    try {
      record.sourceAfter = await readSource();
      if (!sameSource(record.sourceAfter, source)) throw new Error("Source checkout changed during the fixture.");
      await matchingInputs(inputs);
    } catch (error) { record.problems.push(error.message); }
    const path = join(output, fixture.file);
    try {
      const bytes = await readFile(path);
      record.receipt = { path: relative(results, path), sha256: createHash("sha256").update(bytes).digest("hex") };
      const receipt = JSON.parse(bytes);
      if (typeof receipt?.ok === "boolean") record.receipt.reportedOk = receipt.ok;
      Object.assign(record.receipt, checkReceipt(receipt, fixture, build, binaries.mediamtx, source));
      if (!record.exit || record.exit.signal || record.exit.error || record.exit.code !== (record.receipt.ok ? 0 : 1)) throw new Error("Fixture exit does not agree with its receipt.");
      if (!record.problems.length) record.status = record.receipt.ok ? "pass" : "fail";
    } catch (error) { record.problems.push(error.message); }
  } catch (error) { record.problems.push(error.message); }
  return record;
}

function comparison(cases) {
  const matching = (rows, field) => rows.every(({ receipt }) => typeof receipt?.[field] === "string")
    && new Set(rows.map(({ receipt }) => receipt[field])).size === 1;
  return {
    chromeVersionMatches: matching(cases, "browserVersion"),
    routerArchiveMatches: matching(cases, "routerArchiveSha256"),
    encoderVersionsMatchWithinBuild: ["stock", "in-house"].every((build) => matching(cases.filter((row) => row.build === build), "ffmpegVersion")),
  };
}

async function writeReport(results, report) {
  const temp = join(results, "qualification.json.tmp");
  await writeFile(temp, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temp, join(results, "qualification.json"));
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    "in-house-sha256": { type: "string" },
    mediamtx: { type: "string", default: process.env.MEDIAMTX_PATH || process.env.MEDIAMTX_BINARY || join(checkout, "artifacts/tools/mediamtx-v1.21.2/mediamtx") },
  } });
  const expectedInHouseSha256 = values["in-house-sha256"]?.toLowerCase();
  if (positionals.length !== 4 || positionals.some((path) => !path) || !expectedInHouseSha256 || !digestPattern.test(expectedInHouseSha256)) {
    throw new Error("Usage: node scripts/qualify-broadcast-ffmpeg-builds.mjs --in-house-sha256 SHA256 [--mediamtx PATH] STOCK_FFMPEG IN_HOUSE_FFMPEG CHROME NEW_RESULTS_DIRECTORY");
  }
  if (process.platform !== "linux") throw new Error("Broadcaster parent recovery requires Linux /proc.");
  const source = await readSource();
  if (source.dirty) throw new Error("Use a clean source checkout for paired broadcaster qualification.");
  const [stock, inHouse, chrome, output] = positionals;
  const binaries = Object.fromEntries(await Promise.all(Object.entries({ stock, "in-house": inHouse, chrome, mediamtx: values.mediamtx }).map(async ([name, path]) =>
    [name, await fingerprintFixtureExecutable(await realpath(resolve(path)))])));
  if (binaries["in-house"].sha256 !== expectedInHouseSha256) throw new Error("The in-house executable does not match its independently recorded SHA-256.");
  if (binaries.stock.sha256 === binaries["in-house"].sha256) throw new Error("Supply distinct stock and in-house FFmpeg binaries.");
  const results = await canonicalPath(resolve(output));
  if (results === checkout) throw new Error("Choose a fresh results directory outside the checkout or under ignored artifacts/.");
  if (results.startsWith(`${checkout}/`)) {
    await git("check-ignore", "--", `${relative(checkout, results)}/`).catch(() => { throw new Error("Choose a fresh results directory outside the checkout or under ignored artifacts/."); });
  }
  await mkdir(dirname(results), { mode: 0o700, recursive: true });
  await mkdir(results, { mode: 0o700 });
  const report = { v: 1, kind: "relayswarm-paired-broadcaster-ffmpeg", status: "running", source, expectedInHouseSha256,
    binarySha256: Object.fromEntries(Object.entries(binaries).map(([name, { sha256 }]) => [name, sha256])), cases: [] };
  await writeReport(results, report);
  for (const build of ["stock", "in-house"]) {
    for (const fixture of fixtures) {
      console.error(`Running ${build} FFmpeg ${fixture.name}`);
      report.cases.push(await qualifyCase(results, build, fixture, binaries, source));
      await writeReport(results, report);
    }
  }
  report.comparison = comparison(report.cases);
  report.status = report.cases.every(({ status }) => status === "pass") && Object.values(report.comparison).every(Boolean) ? "pass" : "fail";
  await writeReport(results, report);
  console.log(`${report.status} ${join(results, "qualification.json")}`);
  process.exitCode = report.status === "pass" ? 0 : 1;
}

await main().catch((error) => { console.error(error.message); process.exitCode = 2; });
