#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer, createConnection } from "node:net";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { chromium } from "playwright-core";
import { fingerprintFixtureExecutable, sameExecutableFile, selectFixtureFfmpeg } from "./support/broadcast-fixture-ffmpeg.mjs";

const { values } = parseArgs({ options: {
  chrome: { type: "string", default: process.env.CHROME_PATH || "/opt/google/chrome/chrome" },
  resultsDir: { type: "string", default: "artifacts/broadcast-parent-recovery" },
  mediamtx: { type: "string", default: process.env.MEDIAMTX_PATH || process.env.MEDIAMTX_BINARY || "artifacts/tools/mediamtx-v1.21.2/mediamtx" },
  ffmpeg: { type: "string" },
} });
const launchedAt = performance.now();
const repository = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
const recoveryLimitMs = 60_000;
const levels = [{ name: "low", level: 0, height: 360 }, { name: "high", level: 1, height: 720 }];
const receipt = { v: 1, kind: "relayswarm-broadcast-parent-recovery", at: new Date().toISOString(), ok: false, stage: "setup", failures: [],
  scope: { network: "loopback", producer: "synthetic FFmpeg H.264/AAC", router: "pinned MediaMTX", playback: "stock demo origin-only in installed headless Chrome", recoveryLimitMs, processAudit: "Linux /proc", nodeVersion: process.version },
  viewers: [], teardown: {} };
const children = [];
const signal = new AbortController();
let root, media, dirtyMarker, oldCli, newCli, router, producer, browser, base, selectedFfmpeg;
const log = (message) => console.error(`[broadcast-parent-recovery] ${message}`);
const ms = (since) => Math.round(performance.now() - since);
function fail(stage, error) {
  const message = String(error?.message ?? error);
  receipt.failures.push({ stage, message: (root ? message.replaceAll(root, "<fixture>") : message).slice(0, 1800) });
  log(`${stage}: ${receipt.failures.at(-1).message}`);
}
const onInterrupt = () => { signal.abort(new Error("Interrupted")); browser?.close().catch(() => {}); };
process.once("SIGINT", onInterrupt);
process.once("SIGTERM", onInterrupt);

function start(name, command, args) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  const record = { name, child, stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"]) child[stream].on("data", (data) => { record[stream] = (record[stream] + data).slice(-2500); });
  child.once("error", (error) => { record.error = error.message; });
  child.once("close", (code, signal) => { record.exit = { code, signal }; });
  children.push(record);
  return record;
}

async function until(label, deadline, probe, abort = signal.signal) {
  while (performance.now() < deadline) {
    abort.throwIfAborted();
    const value = await probe();
    if (value && performance.now() <= deadline) return value;
    await wait(125, undefined, { signal: abort });
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function ownedStop(record) {
  if (!record || record.exit) return;
  record.child.kill("SIGTERM");
  const force = setTimeout(() => record.child.kill("SIGKILL"), 5000);
  try { await until(`${record.name} exit`, performance.now() + 8000, () => record.exit, new AbortController().signal); }
  finally { clearTimeout(force); }
}

async function ifPresent(operation) {
  try { return await operation(); }
  catch (error) { if (["ENOENT", "ESRCH"].includes(error.code)) return null; throw error; }
}

async function processIdentity(pid) {
  const row = await ifPresent(() => readFile(`/proc/${pid}/stat`, "utf8"));
  if (!row) return null;
  const fields = row.slice(row.lastIndexOf(")") + 2).trim().split(/ +/u);
  assert.match(fields[19], /^\d+$/u, "Linux /proc start tick must be readable");
  return { pid, state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), startTicks: fields[19] };
}

const sameProcess = (a, b) => Boolean(a && b && a.pid === b.pid && a.startTicks === b.startTicks);
const live = (row) => row && row.state !== "Z" && row.state !== "X";

async function readableExecutable(operation) {
  try { return await ifPresent(operation); }
  catch (error) { if (["EACCES", "EPERM"].includes(error.code)) return null; throw error; }
}

async function isSelectedEncoder(exe, executable) {
  return executable === selectedFfmpeg.path
    && sameExecutableFile(await readableExecutable(() => stat(exe, { bigint: true })), selectedFfmpeg.fileIdentity)
    && await readableExecutable(() => readlink(exe)) === executable;
}

async function encoderWriters(generation = null) {
  // Include stock and selected paths, even after unlink, so a detached or
  // unexpected writer cannot satisfy the exclusion and retirement checks.
  const ids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));
  const found = await Promise.all(ids.map(async (pid) => {
    const exe = `/proc/${pid}/exe`;
    const executable = await readableExecutable(() => readlink(exe));
    if (executable === null) return null;
    const namedPath = executable.replace(/ \(deleted\)$/u, "");
    if (executable !== selectedFfmpeg.path && namedPath !== selectedFfmpeg.path && basename(namedPath) !== "ffmpeg") return null;
    const first = await processIdentity(Number(pid));
    const command = await ifPresent(() => readFile(`/proc/${pid}/cmdline`, "utf8"));
    if (!live(first) || !command) return null;
    const args = command.split("\0");
    const stagedLow = "/.encoder/low/index.m3u8";
    const low = args.find((arg) => arg.startsWith(`${media}/run-`) && arg.endsWith(stagedLow));
    const run = low?.slice(media.length + 1, -stagedLow.length);
    if (!run || (generation && run !== generation) || !args.includes(join(media, run, ".encoder", "high", "index.m3u8"))) return null;
    const selectedExecutable = await isSelectedEncoder(exe, executable);
    const current = await processIdentity(Number(pid));
    return sameProcess(first, current) && live(current)
      ? { ...current, run, selectedExecutable, selectedEncoder: selectedExecutable }
      : null;
  }));
  return found.filter(Boolean);
}

async function workerUnder(cli, run, deadline) {
  return until(`encoder descended from ${cli.name}`, deadline, async () => {
    const [worker, ...others] = await encoderWriters(run);
    if (!worker || others.length) return false;
    const group = await processIdentity(worker.parent);
    const guardian = group && await processIdentity(group.parent);
    const parent = guardian && await processIdentity(guardian.parent);
    if (!live(group) || !live(guardian) || group.group !== group.pid || worker.group !== group.group || !sameProcess(parent, cli.identity)) return false;
    assert.ok(worker.selectedEncoder, `${cli.name} did not start the selected FFmpeg executable`);
    return { worker, group, guardian };
  });
}

async function stableIdentities() {
  const entries = [".broadcast-lease.sqlite", ".broadcast-workers.sqlite"];
  return Object.fromEntries(await Promise.all(entries.map(async (name) => {
    const value = await lstat(join(media, name), { bigint: true });
    assert.ok(value.isFile() && value.nlink === 1n, `Expected a permanent regular lease inode for ${name}`);
    return [name, { device: String(value.dev), inode: String(value.ino) }];
  })));
}

async function generationFiles(run) {
  const snapshot = {};
  for (const { name } of levels) {
    const directory = join(media, run, ".encoder", name);
    const files = (await readdir(directory)).sort();
    assert.ok(files.includes("index.m3u8") && files.some((file) => /^segment-\d+\.ts$/u.test(file)), "Retired generation must contain original output");
    snapshot[name] = await Promise.all(files.map(async (file) => {
      const value = await lstat(join(directory, file), { bigint: true });
      assert.ok(value.isFile(), "Unexpected file in retired generation");
      return [file, value.ino, value.size, value.mtimeNs, value.ctimeNs].map(String);
    }));
  }
  return snapshot;
}

function playlist(text, name) {
  assert.ok(text.startsWith("#EXTM3U\n") && text.length <= 256 * 1024, `Malformed ${name} playlist`);
  const sequence = Number(text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)$/mu)?.[1]);
  const continuity = Number(text.match(/^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)$/mu)?.[1]);
  const durations = [...text.matchAll(/^#EXTINF:([\d.]+),/gmu)].map((match) => Number(match[1]));
  const paths = text.split("\n").filter((line) => line && !line.startsWith("#"));
  const pattern = new RegExp(`^\\.\\./(run-\\d+-[a-f0-9]{12})/${name}/segment-(\\d+)\\.ts$`, "u");
  const segments = paths.map((path) => path.match(pattern));
  const run = segments[0]?.[1];
  assert.ok(Number.isSafeInteger(sequence) && Number.isSafeInteger(continuity) && run && segments.length === durations.length
    && segments.every((segment, index) => segment?.[1] === run && Number(segment[2]) === sequence + index)
    && durations.every((duration) => Number.isFinite(duration) && duration > 0), `Unexpected ${name} generation geometry`);
  return { name, run, sequence, lastSequence: sequence + segments.length - 1, continuity, maxDuration: Math.max(...durations) };
}

async function position() {
  const bodies = await Promise.all(levels.map(({ name }) => ifPresent(() => readFile(join(media, name, "index.m3u8"), "utf8"))));
  if (bodies.includes(null)) return null;
  const playlists = levels.map(({ name }, index) => playlist(bodies[index], name));
  if (playlists[0].run !== playlists[1].run || playlists[0].continuity !== playlists[1].continuity) return null;
  const generation = Number(await readFile(join(media, ".generation"), "utf8"));
  assert.ok(Number.isSafeInteger(generation) && generation > 0, "Invalid broadcast generation counter");
  return { generation, run: playlists[0].run, continuity: playlists[0].continuity, playlists };
}

async function response(path) {
  try { return await fetch(new URL(path, base), { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(1200) }); }
  catch (error) { if (error instanceof TypeError || ["TimeoutError", "AbortError"].includes(error.name)) return null; throw error; }
}

async function endpoint() {
  const session = await response("/session.json");
  if (!session?.ok) { await session?.body?.cancel(); return null; }
  const { streamEvent, swarmId, manifest, relays } = await session.json();
  // The demo advertises localhost even when the listener binds 127.0.0.1.
  const loopbackRelay = `ws://localhost:${new URL(base).port}/relay`;
  assert.ok(streamEvent?.id && streamEvent?.pubkey && swarmId && new URL(manifest, base).origin === base
    && relays?.length === 1 && relays[0] === loopbackRelay, "Expected stock localhost streamer identity");
  const master = await response(manifest);
  if (!master?.ok) { await master?.body?.cancel(); return null; }
  const body = await master.text();
  assert.ok(body.includes("RESOLUTION=640x360") && body.includes("RESOLUTION=1280x720"), "Expected both stock broadcaster renditions");
  return { eventId: streamEvent.id, pubkey: streamEvent.pubkey, swarmId, manifest };
}

async function reservePorts() {
  const sockets = [createServer(), createServer(), createServer()];
  try {
    await Promise.all(sockets.map((socket) => new Promise((done, reject) => {
      socket.once("error", reject);
      socket.listen(0, "127.0.0.1", done);
    })));
    return sockets.map((socket) => socket.address().port);
  } finally { await Promise.all(sockets.map((socket) => new Promise((done) => socket.close(done)))); }
}

function listening(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(300, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("connect", () => finish(true));
  });
}

async function rememberProcess(record) {
  record.identity = await processIdentity(record.child.pid);
  assert.ok(live(record.identity), `${record.name} did not start`);
  return record;
}

function assertRunning(record) {
  assert.ok(!record.exit && !record.error, `${record.name} exited before its readiness gate (${record.exit?.code ?? record.exit?.signal ?? record.error ?? "unknown"})`);
}

async function sourceTracks(input) {
  return until("external source H.264/AAC tracks", performance.now() + 25_000, async () => {
    assertRunning(producer);
    const probe = start("source track probe", "ffprobe", ["-v", "error", "-rtsp_transport", "tcp", "-timeout", "3000000", "-show_entries", "stream=codec_name,codec_type", "-of", "json", input]);
    const exit = await until("source track probe exit", performance.now() + 5500, () => probe.exit);
    if (exit.code !== 0) return false;
    const { streams } = JSON.parse(probe.stdout);
    return streams.some((stream) => stream.codec_type === "video" && stream.codec_name === "h264")
      && streams.some((stream) => stream.codec_type === "audio" && stream.codec_name === "aac") && streams;
  });
}

async function retainedProcesses() {
  const current = await Promise.all([router, producer].map((record) => processIdentity(record.identity.pid)));
  assert.ok([router, producer].every((record, index) => !record.exit && live(current[index]) && sameProcess(record.identity, current[index])), "Router and source must remain the same processes throughout");
  const source = `/proc/${producer.identity.pid}/exe`;
  assert.ok(await isSelectedEncoder(source, await readableExecutable(() => readlink(source))), "The source must run the identified FFmpeg executable throughout");
  const observedProducer = await processIdentity(producer.identity.pid);
  assert.ok(live(observedProducer) && sameProcess(producer.identity, observedProducer), "Source changed during the executable check");
  receipt.encoder.producerVerified = true;
  return current;
}

async function startViewer(rendition) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const record = { name: rendition.name, navigations: 0, pageErrors: [], networkErrors: [] };
  receipt.viewers.push(record);
  const mediaError = (url, failure) => {
    const request = new URL(url);
    if (request.origin !== base || !request.pathname.startsWith("/media/") || record.networkErrors.length >= 32) return;
    const resource = request.pathname.endsWith(".m3u8") ? "playlist" : "fragment";
    record.networkErrors.push({ atMs: ms(launchedAt), resource, ...failure });
  };
  page.on("requestfailed", (request) => {
    const code = request.failure()?.errorText;
    mediaError(request.url(), { error: /^net::ERR_[A-Z_]{1,60}$/u.test(code) ? code : "unknown" });
  });
  page.on("response", (response) => {
    if (response.status() >= 400) mediaError(response.url(), { status: response.status() });
  });
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) record.navigations++; });
  page.on("pageerror", (error) => { if (record.pageErrors.length < 10) record.pageErrors.push(error.message.slice(0, 400)); });
  await page.goto(base);
  await page.waitForFunction(() => window.relaySwarmDemo?.ready() && !document.getElementById("start").disabled);
  assert.equal(await page.locator("#upload").isChecked(), false);
  await page.locator("#mode").selectOption("off");
  await page.locator("#start").click();
  await page.waitForFunction(() => !document.getElementById("quality").disabled);
  await page.locator("#quality").selectOption(String(rendition.level));
  return { page, record, ...rendition };
}

async function sample(viewer, minimumSequence, continuity) {
  const result = await viewer.page.evaluate(({ level, minimumSequence, continuity }) => {
    const player = window.relaySwarmDemo.report().player;
    const video = document.querySelector("video");
    const loaded = player.fragments.findLast((frag) => frag.level === level && Number.isSafeInteger(frag.sequence) && frag.sequence >= minimumSequence
      && frag.discontinuity === continuity && frag.mediaType === "main" && frag.part === null && frag.size > 0 && frag.source === "origin");
    if (!window.broadcastParentSources) window.broadcastParentSources = new Map();
    const sources = window.broadcastParentSources;
    if (!sources.has(video.currentSrc)) sources.set(video.currentSrc, sources.size + 1);
    const quality = video.getVideoPlaybackQuality();
    return { timeOrigin: performance.timeOrigin, sampledAt: performance.now(), mediaSourceEpoch: sources.get(video.currentSrc), time: video.currentTime,
      bufferedEnd: video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0,
      online: navigator.onLine,
      height: video.videoHeight, frames: quality.totalVideoFrames, droppedFrames: quality.droppedVideoFrames, audioBytes: video.webkitAudioDecodedByteCount ?? null,
      paused: video.paused, hlsLive: player.isLive, engine: player.engine, fatalErrors: player.fatalErrors, mediaError: video.error?.code ?? null,
      stalls: player.stalls, stallMs: player.stallMs, resumeAttempts: player.resumeAttempts,
      hlsErrors: player.errorRecords.slice(-12).map(({ atMs, details, type, fatal }) => ({ atMs, details, type, fatal })),
      automaticRecovery: player.mediaRecovery.outcome,
      fragment: loaded && { sequence: loaded.sequence, continuity: loaded.discontinuity, level: loaded.level, bytes: loaded.size, atMs: loaded.atMs } };
  }, { level: viewer.level, minimumSequence, continuity });
  viewer.record.lastSample = result;
  assert.equal(viewer.record.navigations, 1, `${viewer.name} navigated after its one initial load`);
  assert.equal(result.fatalErrors, 0, `${viewer.name} reported fatal HLS errors`);
  assert.equal(result.mediaError, null, `${viewer.name} reported a native media error`);
  assert.ok(Number.isSafeInteger(result.audioBytes), `${viewer.name} has no native decoded-audio counter`);
  return result;
}

async function observeDecode(viewer, position, deadline, afterCrash = null) {
  const expected = position.playlists[viewer.level];
  const get = async () => {
    const value = await sample(viewer, expected.sequence, expected.continuity);
    if (afterCrash) assert.equal(value.timeOrigin, afterCrash.timeOrigin, "Viewer document was replaced");
    return value;
  };
  const matches = (value) => value.fragment && value.hlsLive && value.engine.startsWith("hls.js ") && !value.paused && value.height === viewer.height;
  const presented = ({ frames, droppedFrames }) => frames - droppedFrames;
  const start = await until(`${viewer.name} origin fragment beyond the old playback boundary`, deadline, async () => {
    const value = await get();
    const pastOldBuffer = !afterCrash || value.mediaSourceEpoch !== afterCrash.mediaSourceEpoch || value.time > afterCrash.bufferedEnd + expected.maxDuration;
    return matches(value) && pastOldBuffer && presented(value) > 0 && value.audioBytes > 0 && value;
  });
  const end = await until(`${viewer.name} continuous fresh video and decoded audio`, deadline, async () => {
    const value = await get();
    return matches(value) && value.mediaSourceEpoch === start.mediaSourceEpoch && value.time >= start.time + 0.75
      && presented(value) >= presented(start) + 15 && value.audioBytes > start.audioBytes && value;
  });
  return { start, end, readyMs: ms(launchedAt) };
}

async function run() {
  assert.equal(process.platform, "linux", "This fixture needs Linux /proc to audit the actual detached worker and PID reuse");
  const own = await processIdentity(process.pid);
  assert.ok(own, "Linux /proc unavailable");
  const git = async (args) => (await exec("git", args, { cwd: repository, timeout: 3000, signal: signal.signal })).stdout.trim();
  const [[commit, tree], changes] = await Promise.all([
    git(["rev-parse", "HEAD", "HEAD^{tree}"]).then((stdout) => stdout.split("\n")),
    git(["status", "--porcelain", "--untracked-files=no"]),
  ]);
  receipt.source = { commit, tree, trackedDirty: Boolean(changes) };
  selectedFfmpeg = await selectFixtureFfmpeg(values.ffmpeg, { signal: signal.signal });
  const { path: ffmpeg, provenance } = selectedFfmpeg;
  Object.assign(receipt.scope, provenance);
  receipt.encoder = { version: provenance.ffmpegVersion, binarySha256: provenance.ffmpegBinarySha256, producerVerified: false };
  const binary = resolve(values.mediamtx);
  const verified = await exec(process.execPath, [fileURLToPath(new URL("./broadcast-browser.mjs", import.meta.url)), "--verify-mediamtx-only", "--mediamtx", binary], { timeout: 10_000, signal: signal.signal });
  Object.assign(receipt.scope, JSON.parse(verified.stdout));
  root = await mkdtemp(join(await realpath(tmpdir()), "relayswarm-parent-recovery-"));
  const state = join(root, "state");
  media = join(state, "media");
  dirtyMarker = join(media, ".broadcast-workers.sqlite.dirty");
  const [rtmpPort, rtspPort, playerPort] = await reservePorts();
  base = `http://127.0.0.1:${playerPort}`;
  const input = `rtsp://127.0.0.1:${rtspPort}/browser-live`;
  const args = [fileURLToPath(new URL("../scripts/broadcast.mjs", import.meta.url)), "--input", input, "--ffmpeg", ffmpeg, "--state-dir", state, "--host", "127.0.0.1", "--port", String(playerPort)];
  const config = join(root, "mediamtx.yml");
  await writeFile(config, `logLevel: warn\nrtsp: yes\nrtspAddress: 127.0.0.1:${rtspPort}\nrtspTransports: [tcp]\nrtmp: yes\nrtmpAddress: 127.0.0.1:${rtmpPort}\nhls: no\nwebrtc: no\nsrt: no\nmoq: no\nauthInternalUsers:\n- user: any\n  ips: [127.0.0.1, '::1']\n  permissions:\n  - action: publish\n    path: browser-live\n  - action: read\n    path: browser-live\npaths:\n  browser-live:\n    source: publisher\n    overridePublisher: false\n`, { mode: 0o600 });
  router = await rememberProcess(start("router", binary, [config]));
  await until("loopback MediaMTX", performance.now() + 10_000, async () => !router.exit && await listening(rtmpPort) && await listening(rtspPort));
  producer = await rememberProcess(start("producer", ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-re", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-re", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-b:v", "2000k", "-g", "60", "-keyint_min", "60", "-sc_threshold", "0", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-f", "flv", `rtmp://127.0.0.1:${rtmpPort}/browser-live`]));
  receipt.sourceStreams = await sourceTracks(input);
  receipt.sourceBefore = await retainedProcesses();
  receipt.stage = "initial-cli";
  oldCli = await rememberProcess(start("initial CLI", process.execPath, args));
  const initialDeadline = performance.now() + 50_000;
  const identity = await until("initial player and master", initialDeadline, () => { assertRunning(oldCli); return endpoint(); });
  const initial = await until("initial generation", initialDeadline, position);
  receipt.before = { identity, position: initial, cli: oldCli.identity, leaseFiles: await stableIdentities() };

  receipt.stage = "initial-browser-playback";
  browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 15_000 });
  receipt.scope.browserVersion = browser.version();
  const viewers = await Promise.all(levels.map(startViewer));
  await Promise.all(viewers.map(async (viewer) => { viewer.record.before = await observeDecode(viewer, initial, performance.now() + 30_000); }));
  const current = await until("stable pre-crash generation", performance.now() + 3000, position);
  assert.equal(current.run, initial.run, "The old CLI encoder restarted before the planned crash");
  const old = await workerUnder(oldCli, current.run, performance.now() + 3000);
  assert.ok(await ifPresent(() => lstat(dirtyMarker)), "The old guardian must own its active dirty marker");

  receipt.stage = "parent-sigkill-and-retirement";
  assert.ok(sameProcess(await processIdentity(oldCli.child.pid), oldCli.identity), "Refuse to signal any other process");
  const killedAt = performance.now();
  const deadline = killedAt + recoveryLimitMs;
  receipt.crash = { atMs: ms(launchedAt), oldWorkers: old };
  assert.ok(oldCli.child.kill("SIGKILL"), "Could not signal owned broadcaster parent");
  receipt.crash.parentExit = await until("parent SIGKILL", killedAt + 4000, () => oldCli.exit);
  assert.equal(receipt.crash.parentExit.signal, "SIGKILL");
  const down = await response("/session.json");
  if (down) await down.body?.cancel();
  receipt.crash.endpointStatus = down?.status ?? null;
  assert.equal(down, null, "Old listener still responded after its parent exited");
  const afterCrash = await Promise.all(viewers.map(async (viewer) => {
    const value = await sample(viewer, initial.playlists[viewer.level].sequence, initial.continuity);
    viewer.record.afterKill = value;
    return value;
  }));
  await until("original worker, group and guardian retirement and natural dirty-marker clearance", killedAt + 10_000, async () => {
    const rows = await Promise.all([old.worker, old.group, old.guardian].map(({ pid }) => processIdentity(pid)));
    if (sameProcess(rows[0], old.worker) || rows.slice(1).some((value, index) => live(value) && sameProcess(value, [old.group, old.guardian][index]))) return false;
    return !(await ifPresent(() => lstat(dirtyMarker))) && (await encoderWriters(old.worker.run)).length === 0;
  });
  receipt.crash.retirementMs = ms(killedAt);
  const frozen = await position();
  assert.equal(frozen?.run, initial.run, "Expected original publication after old worker retirement");
  const oldFiles = await generationFiles(frozen.run);
  receipt.crash.lastPublication = frozen;
  receipt.crash.sourceStillAlive = await retainedProcesses();

  receipt.stage = "same-state-cli-restart";
  newCli = await rememberProcess(start("replacement CLI", process.execPath, args));
  assert.ok(!sameProcess(newCli.identity, oldCli.identity), "Replacement parent must be a distinct process");
  const newIdentity = await until("replacement player and master", deadline, () => { assertRunning(newCli); return endpoint(); });
  const successor = await until("replacement generation", deadline, async () => {
    const candidate = await position();
    return candidate?.run !== frozen.run && candidate;
  });
  receipt.after = { identity: newIdentity, position: successor, cli: newCli.identity, killToHealthyMs: ms(killedAt) };
  receipt.after.leaseFiles = await stableIdentities();
  assert.deepEqual(newIdentity, identity, "Publisher identity changed across restart");
  assert.deepEqual(receipt.after.leaseFiles, receipt.before.leaseFiles, "A permanent lease inode changed");
  const oldTail = Math.max(...frozen.playlists.map(({ lastSequence }) => lastSequence));
  assert.ok(successor.generation > frozen.generation && successor.continuity > frozen.continuity
    && successor.playlists.every((value) => value.sequence > oldTail), "Both successor playlists must advance beyond the final old sequence and continuity");
  receipt.after.workers = await workerUnder(newCli, successor.run, deadline);
  receipt.stage = "same-document-browser-recovery";
  await Promise.all(viewers.map(async (viewer, index) => { viewer.record.recovered = await observeDecode(viewer, successor, deadline, afterCrash[index]); }));
  receipt.after.killToBothDecodedMs = ms(killedAt);
  assert.ok(receipt.after.killToBothDecodedMs <= recoveryLimitMs, "Recovered playback exceeded the declared outage limit");
  const final = await position();
  receipt.after.finalPosition = final;
  assert.ok(final?.run === successor.run && final.generation === successor.generation && final.continuity === successor.continuity
    && final.playlists.every((value, index) => value.sequence >= successor.playlists[index].sequence
      && value.lastSequence >= viewers[index].record.recovered.end.fragment.sequence), "Recovered sequence must still belong to the advancing successor generation");
  receipt.after.sourceStillAlive = await retainedProcesses();
  assert.deepEqual(await encoderWriters(frozen.run), [], "Retired generation still has a matching FFmpeg writer");
  assert.deepEqual(await generationFiles(frozen.run), oldFiles, "Retired generation file metadata changed after retirement");
  receipt.after.retiredGenerationUnchanged = { lowFiles: oldFiles.low.length, highFiles: oldFiles.high.length };
  assert.ok(viewers.every(({ record }) => record.navigations === 1 && record.pageErrors.length === 0), "Viewer navigation or uncaught page error during recovery");
  const finalEncoder = await fingerprintFixtureExecutable(ffmpeg, { signal: signal.signal });
  assert.ok(sameExecutableFile(finalEncoder.fileIdentity, selectedFfmpeg.fileIdentity)
    && finalEncoder.sha256 === receipt.encoder.binarySha256, "FFmpeg executable changed during recovery");
  receipt.stage = "finished";
  log(`recovered both original viewers in ${receipt.after.killToBothDecodedMs} ms`);
}

const wallLimit = setTimeout(onInterrupt, 175_000);
await mkdir(values.resultsDir, { recursive: true });
try { await run(); }
catch (error) { fail(receipt.stage, error); }
finally {
  clearTimeout(wallLimit);
  try { await browser?.close(); receipt.teardown.browserClosed = true; }
  catch (error) { fail("close-browser", error); }
  for (const record of children.toReversed()) {
    try { await ownedStop(record); }
    catch (error) { fail(`stop-${record.name}`, error); }
  }
  receipt.teardown.children = children.map(({ name, identity, exit, error, stderr }) => ({ name, identity, exit, error,
    ...(receipt.failures.length && stderr ? { stderr: stderr.replaceAll(root, "<fixture>") } : {}) }));
  if (root) {
    try {
      await until("all fixture encoders and guardian marker retired", performance.now() + 8000, async () =>
        (await encoderWriters()).length === 0 && !(await ifPresent(() => lstat(dirtyMarker))), new AbortController().signal);
      receipt.teardown.noEncoderWriter = true;
      receipt.teardown.noGuardianDirtyMarker = true;
      if (newCli && receipt.stage === "finished") {
        assert.deepEqual(newCli.exit, { code: 0, signal: null }, "Replacement CLI failed clean shutdown");
        receipt.teardown.leaseFiles = await stableIdentities();
        assert.deepEqual(receipt.teardown.leaseFiles, receipt.before.leaseFiles, "Permanent lease changed during shutdown");
      }
      assert.ok(children.every(({ exit }) => exit), "Owned child still running; preserve state");
      await rm(root, { recursive: true, force: true });
      receipt.teardown.scratchRemoved = true;
    } catch (error) { receipt.teardown.retainedScratch = root; fail("retire-owned-resources", error); }
  }
  process.removeListener("SIGINT", onInterrupt);
  process.removeListener("SIGTERM", onInterrupt);
  receipt.ok = receipt.stage === "finished" && receipt.failures.length === 0;
  const destination = join(values.resultsDir, "broadcast-parent-recovery.json");
  const temp = `${destination}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temp, destination);
  process.exitCode = receipt.ok ? 0 : 1;
}
