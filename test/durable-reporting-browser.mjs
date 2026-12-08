#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  chrome: { type: "string", default: process.env.CHROME_PATH || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/opt/google/chrome/chrome") },
  resultsDir: { type: "string", default: "artifacts/durable-reporting" },
  "operator-only": { type: "boolean", default: false },
} });
const operatorOnly = values["operator-only"];
const ttlMs = 300_000;
const fields = ["durationMs", "peerBytes", "uploadedBytes", "originMediaRequests", "originMediaBytes", "stalls", "stallMs", "fatalErrors"];
const zero = Object.fromEntries(fields.map((name) => [name, 0]));
const controller = new AbortController();
const { signal } = controller;
const receipt = { v: 1, kind: "relayswarm-durable-reporting", at: new Date().toISOString(), ok: false,
  scope: { network: "loopback", node: process.version, evidence: operatorOnly ? "HTTP and durable state" : "installed headless Chrome, synthetic H.264/AAC and durable state", ttlMs, clock: "unaltered host wall and monotonic clocks" },
  checkpoints: {}, teardown: {} };
const cliEntry = fileURLToPath(new URL("../demo/server.mjs", import.meta.url));
const token = randomBytes(32).toString("hex");
const processes = [];
let root, operatorState, browser, media, origin, active, phase = "setup";

function note(name, value) {
  receipt.checkpoints[name] = value;
  console.error(`[durable-reporting] ${name}`);
}

function stopWork() { controller.abort(new Error("Interrupted or fixture time limit reached")); browser?.close().catch(() => {}); }

function delay(ms) { return wait(ms, undefined, { signal }); }

function startCli(enable, port) {
  const child = spawn(process.execPath, [cliEntry, "--media-dir", media.directory, "--manifest", media.manifest,
    "--host", "127.0.0.1", "--port", String(port), "--operator-state", operatorState, "--operator-token-file", join(root, "token"),
    "--publisher-state", join(root, "publisher.json"), ...(enable ? ["--telemetry"] : [])], { stdio: ["ignore", "pipe", "pipe"] });
  const record = { child, enabled: enable, stderr: "" };
  processes.push(record);
  record.closed = new Promise((resolve) => { child.once("close", (code, signal) => { record.exit = { code, signal }; resolve(record.exit); }); });
  child.stderr.on("data", (chunk) => { record.stderr = (record.stderr + chunk).slice(-1500); });
  return new Promise((resolve, reject) => {
    let output = "";
    const startupSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const failure = (error) => { cleanup(); reject(error); };
    const aborted = () => failure(new Error("Timed out or interrupted waiting for local demo CLI"));
    const exited = (code, signal) => failure(new Error(`Demo CLI exited before readiness (${code ?? signal})`));
    const read = (chunk) => {
      output = (output + chunk).slice(-2500);
      const match = output.match(/^RelaySwarm field-test player: (http:\/\/localhost:(\d+))\r?\n/mu);
      if (!match) return;
      if (port && Number(match[2]) !== port) return failure(new Error("Replacement demo CLI bound a different port"));
      cleanup();
      record.base = match[1];
      resolve(record);
    };
    function cleanup() {
      startupSignal.removeEventListener("abort", aborted);
      child.stdout.off("data", read);
      child.off("exit", exited);
    }
    child.once("error", failure);
    child.once("exit", exited);
    child.stdout.on("data", read);
    startupSignal.addEventListener("abort", aborted, { once: true });
    if (startupSignal.aborted) aborted();
  });
}

async function stopCli(record, requireClean = true) {
  if (!record.exit) {
    record.child.kill("SIGTERM");
    const timer = setTimeout(() => { if (!record.exit) record.child.kill("SIGKILL"); }, 5000);
    try { await record.closed; }
    finally { clearTimeout(timer); }
  }
  if (requireClean) assert.deepEqual(record.exit, { code: 0, signal: null }, "Demo CLI must close cleanly and release its writer lease");
}

async function request(path, { authenticated = false, body } = {}) {
  const headers = authenticated ? { authorization: `Bearer ${token}` } : {};
  if (body) Object.assign(headers, { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" });
  const response = await fetch(new URL(path, origin), { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body),
    redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  return { status: response.status, body: await response.json() };
}

async function reports(expectedEnabled, expectedTotals) {
  const result = await request("/operator/status", { authenticated: true });
  assert.equal(result.status, 200);
  const { samples, enabled, totals, durable, ttlMs: configuredTtlMs } = result.body.reports;
  assert.equal(durable, true);
  assert.equal(configuredTtlMs, ttlMs);
  assert.equal(enabled, expectedEnabled);
  assert.equal(samples, expectedTotals ? 1 : 0);
  assert.deepEqual(totals, expectedTotals ?? zero);
  return { samples, enabled, totals, durable, ttlMs: configuredTtlMs, revision: result.body.policy.revision };
}

async function privateFile(path) {
  const stat = await lstat(path, { bigint: true });
  assert.ok(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o777n) === 0o600n && stat.uid === BigInt(process.getuid()), "Expected an owner-only private state file");
  return stat;
}

async function saved() {
  await privateFile(operatorState);
  return JSON.parse(await readFile(operatorState, "utf8"));
}

async function leaseIdentity() {
  const { dev, ino } = await privateFile(`${operatorState}.lease.sqlite`);
  return { device: String(dev), inode: String(ino) };
}

function validateEnvelope(value) {
  assert.deepEqual(Object.keys(value).sort(), ["reportId", "sequence", "v", "values"]);
  assert.equal(value.v, 1);
  assert.match(value.reportId, /^[a-f0-9]{32}$/u);
  assert.ok(Number.isSafeInteger(value.sequence) && value.sequence > 0);
  assert.deepEqual(Object.keys(value.values).sort(), [...fields].sort());
  assert.ok(fields.every((name) => Number.isSafeInteger(value.values[name]) && value.values[name] >= 0));
}

function syntheticReports() {
  const first = { v: 1, reportId: randomBytes(16).toString("hex"), sequence: 1, values: { ...zero, durationMs: 15000, originMediaRequests: 3, originMediaBytes: 300 } };
  const second = { ...first, sequence: 2, values: { ...first.values, durationMs: 30000, originMediaRequests: 5, originMediaBytes: 600 } };
  return [first, second];
}

async function stopBrowser() {
  if (!browser) return;
  await browser.close();
  browser = null;
  receipt.teardown.browserClosed = true;
}

async function viewer() {
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  let posts = 0;
  const pageErrors = [];
  page.on("request", (request) => {
    if (request.url() === `${origin}/reports` && request.method() === "POST") posts++;
  });
  page.on("pageerror", (error) => { if (pageErrors.length < 10) pageErrors.push(error.name); });
  await page.goto(origin);
  await page.waitForFunction(() => window.relaySwarmDemo?.ready() && !document.getElementById("start").disabled);
  const telemetry = page.locator("#telemetry");
  assert.equal(await telemetry.isChecked(), false);
  assert.equal(await page.locator("#upload").isChecked(), false);
  return { page, telemetry, postCount: () => posts, pageErrors };
}

async function browserReports(onAccept) {
  const { page, telemetry, postCount, pageErrors } = await viewer();
  await page.waitForFunction(() => !document.getElementById("telemetry").disabled);
  await page.evaluate(() => {
    window.reportingConsentEvents = [];
    document.getElementById("telemetry").addEventListener("change", (event) => {
      window.reportingConsentEvents.push({ trusted: event.isTrusted, checked: event.target.checked });
    });
  });
  await page.locator("#mode").selectOption("off");
  await page.locator("#start").click();
  await page.waitForFunction(() => {
    const video = document.querySelector("video");
    return video.currentTime > 0.25 && video.getVideoPlaybackQuality().totalVideoFrames > 5 && video.webkitAudioDecodedByteCount > 0;
  });
  const silentAt = performance.now();
  await delay(16_000);
  assert.equal(postCount(), 0, "Browser must be silent before explicit consent for a full reporting interval");
  note("default-silence", { elapsedMs: Math.round(performance.now() - silentAt), posts: postCount(), status: await reports(true) });
  const nextResponse = () => page.waitForResponse((response) => response.url() === `${origin}/reports` && response.request().method() === "POST", { timeout: 20_000 });
  const [first] = await Promise.all([nextResponse(), telemetry.check()]);
  assert.equal(first.status(), 200);
  await onAccept(first.request().postDataJSON(), 1);
  const second = await nextResponse();
  assert.equal(second.status(), 200);
  await telemetry.uncheck();
  await onAccept(second.request().postDataJSON(), 2);
  const consent = await page.evaluate(() => window.reportingConsentEvents);
  assert.deepEqual(consent, [{ trusted: true, checked: true }, { trusted: true, checked: false }]);
  const playback = await page.evaluate(() => {
    const video = document.querySelector("video"), report = window.relaySwarmDemo.report();
    return { mediaTime: video.currentTime, frames: video.getVideoPlaybackQuality().totalVideoFrames, decodedAudioBytes: video.webkitAudioDecodedByteCount,
      fatalErrors: report.player.fatalErrors, mediaError: video.error?.code ?? null };
  });
  assert.equal(playback.fatalErrors, 0);
  assert.equal(playback.mediaError, null);
  assert.ok(playback.mediaTime > 0 && playback.frames > 0 && playback.decodedAudioBytes > 0);
  await delay(16_000);
  assert.equal(postCount(), 2, "No further report may be sent after consent withdrawal");
  assert.deepEqual(pageErrors, []);
  note("trusted-consent-withdrawn", { consent, playback, posts: postCount(), silentForMs: 16000 });
  await page.close();
}

async function browserDisabled() {
  const { page, telemetry, postCount, pageErrors } = await viewer();
  assert.equal(await telemetry.isEnabled(), false);
  await page.locator("#mode").selectOption("off");
  await page.locator("#start").click();
  await page.waitForFunction(() => window.relaySwarmDemo.report().player.firstPlayingAtMs !== null);
  await delay(16_000);
  assert.equal(postCount(), 0);
  assert.deepEqual(pageErrors, []);
  note("disabled-browser-silence", { elapsedMs: 16000, posts: postCount() });
  await page.close();
}

async function run() {
  assert.ok(["darwin", "linux"].includes(process.platform), "Durable reporting requires POSIX private state");
  root = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-durable-reporting-"));
  operatorState = join(root, "operator.json");
  await writeFile(join(root, "token"), `${token}\n`, { mode: 0o600, flag: "wx" });
  if (operatorOnly) {
    // The HTTP-only path reads the normal catalogue and never plays its object.
    const directory = join(root, "media");
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "index.m3u8"), "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST\n");
    await writeFile(join(directory, "segment.ts"), "unused");
    media = { directory, manifest: "index.m3u8" };
  } else {
    const [{ createMediaFixture }, { chromium }] = await Promise.all([import("../demo/media-fixture.mjs"), import("playwright-core")]);
    media = await createMediaFixture({ sectionSeconds: 45 });
    browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 15_000 });
    receipt.scope.browserVersion = browser.version();
  }
  phase = "enabled-collector";
  active = await startCli(true, 0);
  origin = active.base;
  const port = Number(new URL(origin).port);
  const lease = await leaseIdentity();
  assert.equal((await request("/operator/status")).status, 401);
  note("enabled-collector", { ...(await reports(true)), lease });
  let prior, retained, acceptedMonotonic;
  async function onAccept(envelope, sequence) {
    acceptedMonotonic = performance.now();
    validateEnvelope(envelope);
    assert.equal(envelope.sequence, sequence);
    if (prior) {
      assert.equal(envelope.reportId, prior.reportId);
      assert.ok(envelope.values.durationMs > prior.values.durationMs);
      assert.ok(fields.every((name) => envelope.values[name] >= prior.values[name]));
    }
    const [entry, ...other] = (await saved()).reports;
    assert.equal(other.length, 0);
    assert.equal(entry.id, envelope.reportId);
    assert.equal(entry.sequence, sequence);
    assert.deepEqual(entry.values, envelope.values);
    assert.ok(Number.isSafeInteger(entry.at) && Math.abs(Date.now() - entry.at) < 5000, "Expected a just-accepted persistent report timestamp");
    prior = envelope;
    retained = entry;
    note(`accepted-${sequence}`, { sequence, ...(await reports(true, envelope.values)) });
  }
  phase = "two-cumulative-reports";
  if (operatorOnly) {
    for (const envelope of syntheticReports()) {
      assert.deepEqual(await request("/reports", { body: envelope }), { status: 200, body: { accepted: true } });
      await onAccept(envelope, envelope.sequence);
    }
  } else {
    await browserReports(onAccept);
    await stopBrowser();
  }
  const enabledPid = active.child.pid;
  phase = "restart-same-private-state";
  await stopCli(active);
  active = await startCli(true, port);
  assert.equal(active.base, origin);
  assert.notEqual(active.child.pid, enabledPid);
  assert.deepEqual(await leaseIdentity(), lease);
  assert.deepEqual((await saved()).reports, [retained], "Accepted report must survive a new collector process on the same private state");
  const duplicate = await request("/reports", { body: prior });
  assert.deepEqual(duplicate, { status: 200, body: { accepted: true, duplicate: true } });
  assert.deepEqual((await saved()).reports, [retained], "An exact duplicate must not change totals, identity or retention timestamp");
  note("durable-reopen-and-idempotence", { duplicate: duplicate.body.duplicate, preservedTimestamp: true, samePort: true, sameLease: true,
    ...(await reports(true, prior.values)) });

  phase = "natural-retention";
  // Two fixed observations bracket the expiry, with no browser, polling or
  // writes to the collector. Check both the durable wall and monotonic clocks.
  const stableAt = retained.at;
  await delay(Math.max(0, ttlMs - 5000 - (performance.now() - acceptedMonotonic)));
  const retainedAgeMs = Date.now() - stableAt;
  assert.ok(retainedAgeMs >= ttlMs - 7000 && retainedAgeMs < ttlMs, "Pre-expiry witness must be close to the original retention end");
  assert.deepEqual((await saved()).reports, [retained], "Durable samples must still exist just before their normal expiry");
  note("retained-before-expiry", { wallObservedAgeMs: retainedAgeMs, ...(await reports(true, prior.values)) });
  await delay(Math.max(0, ttlMs + 2000 - (performance.now() - acceptedMonotonic)));
  const elapsedMs = Math.round(performance.now() - acceptedMonotonic);
  const wallAgeMs = Date.now() - stableAt;
  assert.ok(elapsedMs >= ttlMs && elapsedMs <= ttlMs + 8000 && wallAgeMs >= ttlMs && wallAgeMs <= ttlMs + 8500,
    `Default retention was not observed within the declared window (${elapsedMs}ms monotonic, ${wallAgeMs}ms wall)`);
  assert.deepEqual((await saved()).reports, [], "Idle retention must erase the actual persisted samples before an operator read");
  const expired = await reports(true);
  note("naturally-expired", { ...expired, monotonicObservedAgeMs: elapsedMs, wallObservedAgeMs: wallAgeMs, privateStoreEmpty: true });

  phase = "reporting-restored-off";
  await stopCli(active);
  active = await startCli(false, port);
  assert.deepEqual(await leaseIdentity(), lease);
  const off = await reports(false);
  assert.equal(off.revision, expired.revision + 1);
  assert.deepEqual(await request("/reports", { body: prior }), { status: 403, body: { error: "Reporting is disabled." } });
  const restored = await saved();
  assert.equal(restored.telemetry, false);
  assert.deepEqual(restored.reports, []);
  note("reporting-restored-off", { ...off, attemptedReportStatus: 403, sameLease: true });
  if (!operatorOnly) {
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 15_000 });
    await browserDisabled();
  }
  phase = "finished";
}

function redact(value) {
  return value.replaceAll(token, "<private>").replace(/\b[0-9a-f]{32}\b/giu, "<report identity>");
}

function failure(stage, error) {
  receipt.failures ??= [];
  const message = redact(String(error?.message ?? error));
  receipt.failures.push({ stage, message: (root ? message.replaceAll(root, "<fixture>") : message).slice(0, 1800) });
  console.error(`[durable-reporting] ${stage}: ${receipt.failures.at(-1).message}`);
}

await mkdir(values.resultsDir, { recursive: true });
const wallLimit = setTimeout(stopWork, 425_000);
process.once("SIGINT", stopWork);
process.once("SIGTERM", stopWork);
try { await run(); }
catch (error) { failure(phase, error); }
finally {
  clearTimeout(wallLimit);
  process.removeListener("SIGINT", stopWork);
  process.removeListener("SIGTERM", stopWork);
  try { await stopBrowser(); }
  catch (error) { failure("close-browser", error); }
  for (const record of processes.toReversed()) {
    try { await stopCli(record, phase === "finished"); }
    catch (error) { failure("close-collector", error); }
  }
  receipt.teardown.collectors = processes.map(({ child, enabled, exit, stderr }) => ({ pid: child.pid, enabled, exit,
    ...(receipt.failures?.length && stderr ? { stderr: redact(stderr).replaceAll(root, "<fixture>") } : {}) }));
  try {
    await media?.close?.();
    if (root) await rm(root, { recursive: true, force: true });
    receipt.teardown.scratchRemoved = true;
  } catch (error) { failure("remove-owned-state", error); }
  receipt.ok = phase === "finished" && !receipt.failures?.length;
  const destination = join(values.resultsDir, operatorOnly ? "durable-reporting-http.json" : "durable-reporting-browser.json");
  const temporary = `${destination}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temporary, destination);
  process.exitCode = receipt.ok ? 0 : 1;
}
