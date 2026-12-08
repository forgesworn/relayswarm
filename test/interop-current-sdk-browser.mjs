#!/usr/bin/env node
// Current, unadapted public SDK APIs consuming signed real HLS bytes from Chrome
// running the production hls.js/RelaySwarm loader. No Swift wire adapter exists.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { createHlsPublisher } from "../src/hls-publisher.mjs";
import { createCommitmentDelegation, createCommitmentRevocation } from "../src/publisher-state.mjs";
import { createFmp4Fixture } from "./support/fmp4-fixture.mjs";
import { startLocalRelay } from "./support/local-relay.mjs";
const execute = promisify(execFile), digest = (value) => createHash("sha256").update(value).digest("hex");
const sdk = resolve(process.env.RELAYSWARM_KIT_DIR ?? "../relayswarm-kit");
const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const pieceMode = process.argv.includes("--pieces");
const transportOnly = process.argv.includes("--transport-only");
const defaultEvidence = transportOnly ? "artifacts/current-sdk-browser-transport.json" : "artifacts/current-sdk-browser-interop.json";
const evidenceFlag = process.argv.indexOf("--evidence"), evidencePath = resolve(evidenceFlag < 0 ? defaultEvidence : process.argv[evidenceFlag + 1]);
if (transportOnly && !pieceMode) throw new Error("--transport-only requires --pieces.");
if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("The current SDK transport binary requires macOS arm64.");
await mkdir(dirname(evidencePath), { recursive: true });
const sourceFiles = ["src/relay-session.mjs", "src/browser/hls-swarm.mjs", "src/browser/peer-link.mjs", "src/browser/segment-commitment.mjs", "src/browser/core-wasm.mjs", "src/browser/core-peer-link.mjs", "src/browser/relayswarm-core.wasm", "src/hls-publisher.mjs", "src/hls-media-catalogue.mjs", "src/publisher-state.mjs"];
if (transportOnly) sourceFiles.push("test/interop-current-sdk-browser.mjs", "test/support/local-relay.mjs");
const javascriptHead = (await execute("git", ["rev-parse", "HEAD"])).stdout.trim();
const sourceHashes = Object.fromEntries(await Promise.all(sourceFiles.map(async (path) => [path, digest(await readFile(path))])));
// Observe pending native connections in the decoder-free fixture. SDK peer
// references begin at channel acceptance and cannot expose a failed handshake.
function observeTransport() {
  const rows = [];
  let connection = 0, dropped = 0;
  class ObservedConnection extends RTCPeerConnection {
    constructor(config) {
      super(config);
      const id = ++connection;
      const note = (event, channel) => {
        if (rows.length === 64) { dropped++; return; }
        rows.push({ id, event, atMs: performance.now(), ice: this.iceConnectionState, connection: this.connectionState,
          dtls: this.sctp?.transport?.state ?? null, sctp: this.sctp?.state ?? null, channel: channel?.readyState ?? null });
      };
      note("created");
      for (const event of ["iceconnectionstatechange", "connectionstatechange"]) this.addEventListener(event, () => note(event));
      this.addEventListener("datachannel", ({ channel }) => {
        note("datachannel", channel);
        if (channel.readyState === "open") note("open", channel);
        else channel.addEventListener("open", () => note("open", channel), { once: true });
      });
    }
  }
  return { ObservedConnection, snapshot: () => ({ timeOriginMs: performance.timeOrigin, capacity: 64, dropped, rows }) };
}
const viewerSource = `import Hls from "hls.js";
import {createHlsSwarm} from "${resolve("src/browser/hls-swarm.mjs")}";
const config=await fetch('/configuration.json').then(r=>r.json()), scenario=new URLSearchParams(location.search).get('scenario');
const microphone=await navigator.mediaDevices.getUserMedia({audio:true});microphone.getTracks().forEach(t=>t.stop());
const transport=config.transportOnly?(${observeTransport.toString()})():null;
let checks=0;
const swarm=createHlsSwarm({mode:config.pieceMode?'peer-first':'shadow',
 ...(config.pieceMode?{coreWasm:'/relayswarm-core.wasm',multiHolder:true,getCommitment:async()=>null}:{}),swarmId:config.swarmId,relays:[config.relayUrl],streamEvent:config.streamEvent,serve:true,
 ...(transport?{RTCPeerConnectionImpl:transport.ObservedConnection}:{}),
 maxPeers:2,maxUploadPeers:2,maxUploadBytesPerSession:4*1024*1024,maxUploadBytesPerSecond:2*1024*1024,iceServers:[],shadowSampleRate:1,
 presenceIntervalMs:1000,ticket:'browser-admission',admit:async(_pub,ticket)=>{if(ticket!=='fixture-admission')return false;checks++;
 if(scenario==='revoke-during'&&checks===3){await fetch('/revoke-during',{method:'POST'});await new Promise(r=>setTimeout(r,500));}return true;},
 testHooks:{corruptUploads:scenario==='corrupt'}});
const video=document.querySelector('video'),hls=new Hls({enableWorker:false,startLevel:0,autoStartLoad:true,maxBufferLength:30,maxMaxBufferLength:30});
let fragments=0;hls.on(Hls.Events.FRAG_LOADED,()=>fragments++);swarm.attach(hls);
if (!transport) { hls.loadSource('/media/master.m3u8');hls.attachMedia(video);video.muted=true;video.play().catch(()=>{}); }
async function seed(expected) {
  const url=new URL(expected.path,location.href).href, baseurl=new URL(expected.playlist,location.href).href;
  const frag={url,baseurl,sn:expected.sequence,cc:expected.discontinuity,level:expected.level,type:expected.mediaType,start:0,duration:2};
  const loader=new hls.config.fLoader(hls.config);
  const loadPolicy={...hls.config.fragLoadPolicy.default,timeoutRetry:null,errorRetry:null};
  try {
    const body=await new Promise((resolve,reject)=>loader.load({url,frag,part:null,responseType:'arraybuffer'},
      {loadPolicy,timeout:loadPolicy.maxLoadTimeMs,maxRetry:0,retryDelay:0,maxRetryDelay:0}, {
        onSuccess:response=>resolve(response.data),onError:()=>reject(new Error('Fixture origin failed')),
        onTimeout:()=>reject(new Error('Fixture origin timed out')),onAbort:()=>reject(new Error('Fixture origin aborted'))
      }));
    const hash=await crypto.subtle.digest('SHA-256',body);
    return {bytes:body.byteLength,sha256:Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('')};
  } finally { loader.destroy(); }
}
window.interop={swarm,hls,video,fragments:()=>fragments,checks:()=>checks,
 ...(transport?{seed, snapshot:()=>transport.snapshot()}: {})};`;

async function createTransportFixture(directory) {
  await mkdir(join(directory, "low"), { recursive: true });
  const bytes = Buffer.from(Uint8Array.from({ length: 108_347 }, (_, index) => (index * 131 + 17) % 251));
  await Promise.all([
    writeFile(join(directory, "master.m3u8"), "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=450000\nlow/index.m3u8\n"),
    writeFile(join(directory, "low/index.m3u8"), "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\nsegment-00000.m4s\n#EXT-X-ENDLIST\n"),
    writeFile(join(directory, "low/segment-00000.m4s"), bytes),
  ]);
  return { directory };
}
function client(path) {
  const process = spawn(join(sdk, ".build/debug/relayswarm-interop"), [path], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", error = "";
  process.stdout.on("data", (chunk) => { output += String(chunk); if (output.length > 65536) process.kill("SIGTERM"); });
  process.stderr.on("data", (chunk) => { error = (error + String(chunk)).slice(-4000); });
  const done = new Promise((resolvePromise, reject) => {
    process.once("error", reject); process.once("exit", (code) => code === 0 ? resolvePromise(output.trim().split("\n").map((line) => JSON.parse(line))) : reject(new Error(`Current SDK fixture exited ${code}: ${error}`)));
  }); done.catch(() => {});
  return { process, done };
}
let work, fixture, relay, server, browser; const clients = [];
const sdkHead = (await execute("git", ["-C", sdk, "rev-parse", "HEAD"])).stdout.trim();
if (transportOnly) assert.equal(sdkHead, "f312c0a0229397050dd115aa4c854d31477f665d", "Transport diagnostic requires the exact CI SDK revision.");
const sdkFiles = (await execute("git", ["-C", sdk, "ls-files", "--cached", "--others", "--exclude-standard", "Sources", "Tests/Interop", "Package.swift", "Package.resolved"])).stdout.trim().split("\n");
const sdkSourceHashes = Object.fromEntries(await Promise.all(sdkFiles.map(async (path) => [path, digest(await readFile(join(sdk, path)))])));
const transportScope = "Two Chrome holders and the pinned macOS arm64 Swift SDK over native framing-2 WebRTC, loopback synthetic bytes without decoding";
const transportRun = { phase: "swift-build", holders: [], sdkReceipt: null, sdkWaitMs: null };
async function transportObservation() {
  const holders = await Promise.all(transportRun.holders.map(async ({ page, seed, have }, index) => {
    const observed = await page.evaluate(() => {
      const { swarm, snapshot } = window.interop;
      const metrics = swarm.metrics();
      return { native: snapshot(), browserTransport: metrics.transportDiagnostics, uploadedBytes: metrics.bytes.uploaded };
    }).catch(() => null);
    return { holder: index + 1, seed, have, observed };
  }));
  return { phase: transportRun.phase, browserVersion: browser?.version() ?? null,
    sdkReceipt: transportRun.sdkReceipt, sdkWaitMs: transportRun.sdkWaitMs, holders };
}
try {
  await execute("swift", ["build", "--package-path", sdk, "--jobs", "4", "--product", "relayswarm-interop"], { timeout: 180000, maxBuffer: 2 * 1024 * 1024 });
  work = await mkdtemp(join(tmpdir(), "current-sdk-interop-"));
  transportRun.phase = "fixture";
  fixture = transportOnly ? await createTransportFixture(join(work, "media")) : await createFmp4Fixture({ seconds: 8 });
  const authorKey = generateSecretKey(), delegateKey = generateSecretKey();
  const publisher = await createHlsPublisher({ mediaDir: fixture.directory, secretKey: authorKey, pieceCommitments: pieceMode });
  const expected = { path: "/media/low/segment-00000.m4s", playlist: "/media/low/index.m3u8", level: 0, sequence: 0, discontinuity: 0, mediaType: "main" };
  const realBytes = await readFile(join(fixture.directory, "low/segment-00000.m4s"));
  const delegation = createCommitmentDelegation({ secretKey: authorKey, streamEvent: publisher.streamEvent, swarmId: publisher.swarmId, delegatePubkey: getPublicKey(delegateKey), renditions: [expected.playlist] });
  const delegated = await createHlsPublisher({ mediaDir: fixture.directory, streamEvent: publisher.streamEvent, swarmId: publisher.swarmId, commitmentSecretKey: delegateKey, delegation, pieceCommitments: pieceMode });
  const revocation = createCommitmentRevocation({ secretKey: authorKey, streamEvent: publisher.streamEvent, swarmId: publisher.swarmId, delegation });
  relay = await startLocalRelay();
  const bundle = await build({ stdin: { contents: viewerSource, resolveDir: process.cwd(), sourcefile: "current-sdk-viewer.mjs" }, bundle: true, format: "esm", platform: "browser", write: false, logLevel: "silent" });
  let revocations = [];
  server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://fixture.invalid");
    try {
      if (url.pathname === "/") return response.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><video autoplay muted playsinline></video><script type="module" src="/viewer.js"></script>');
      if (url.pathname === "/viewer.js") return response.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0].contents);
      if (url.pathname === "/relayswarm-core.wasm") return response.writeHead(200, { "content-type": "application/wasm" }).end(await readFile("src/browser/relayswarm-core.wasm"));
      if (url.pathname === "/configuration.json") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ swarmId: publisher.swarmId, streamEvent: publisher.streamEvent, relayUrl: relay.url, pieceMode, ...(transportOnly && { transportOnly }) }));
      if (url.pathname === "/revoke-during") { revocations = [revocation]; return response.writeHead(200).end(); }
      if (url.pathname === "/policy.json") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ revocations }));
      if (url.pathname === "/commitment") {
        const scenario = url.searchParams.get("scenario");
        const event = await (scenario?.startsWith("delegate") || scenario?.startsWith("revoke") ? delegated : publisher).commitment(expected);
        if (scenario === "tampered") event.content += " ";
        return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(event));
      }
      if (url.pathname.startsWith("/media/")) {
        const file = await publisher.media(url.pathname), bytes = await readFile(file);
        return response.writeHead(200, { "content-type": file.endsWith("m3u8") ? "application/vnd.apple.mpegurl" : file.endsWith("mp4") ? "video/mp4" : "application/octet-stream" }).end(bytes);
      }
      response.writeHead(404).end();
    } catch { response.writeHead(503).end(); }
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--autoplay-policy=no-user-gesture-required", "--disable-features=WebRtcHideLocalIpsWithMdns", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
  const results = [];
  let transport;
  for (const scenario of transportOnly ? ["author"] : ["author", "delegate", "corrupt", "tampered", "revoked", "revoke-during"]) {
    revocations = [];
    const pages = [], peers = [];
    for (let index = 0; index < (pieceMode ? 2 : 1); index++) {
      const page = await browser.newPage(); pages.push(page);
      const holder = transportOnly ? { page, seed: null, have: false } : null;
      if (holder) { transportRun.holders.push(holder); transportRun.phase = "seed"; }
      await page.goto(`${base}/?scenario=${scenario}`);
      if (holder) {
        await page.waitForFunction(() => window.interop?.swarm.metrics().core.state === "ready" && window.interop.swarm.metrics().relays.connected === 1, null, { timeout: 15000 });
        holder.seed = await page.evaluate(value => window.interop.seed(value), expected);
        assert.deepEqual(holder.seed, { bytes: realBytes.length, sha256: digest(realBytes) });
        transportRun.phase = "have";
      } else await page.waitForFunction(() => window.interop?.fragments() >= 2 && window.interop.video.currentTime > 0 && window.interop.swarm.metrics().pubkey, null, { timeout: 15000 });
      const peer = await page.evaluate(() => window.interop.swarm.metrics().pubkey); peers.push(peer);
      const wantedKey = digest(`${publisher.swarmId}\n${expected.path}`), presenceDeadline = Date.now() + 5000;
      while (!relay.events.some((event) => event.kind === 24170 && event.pubkey === peer && (() => {
        const presence = JSON.parse(event.content);
        return presence.have?.includes(wantedKey) && (!pieceMode || presence.transports?.some(transport => transport.obj === 2));
      })())) {
        if (Date.now() > presenceDeadline) throw new Error("Browser did not advertise its held media and requested framing through the public session contract.");
        await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
      }
      if (holder) holder.have = true;
    }
    const page = pages[0], peer = peers[0];
    const config = { scenario, pieceMode, peerPubkeys: peers, relayUrl: relay.url, swarmId: publisher.swarmId, peerPubkey: peer, trustedAuthor: publisher.streamEvent.pubkey,
      streamEvent: publisher.streamEvent, delegation: scenario.startsWith("delegate") || scenario.startsWith("revoke") ? delegation : null,
      revocations: scenario === "revoked" ? [revocation] : [], policyUrl: scenario === "revoke-during" ? `${base}/policy.json` : null,
      commitmentUrl: `${base}/commitment?scenario=${scenario}`, expected };
    const path = join(work, `${scenario}.json`); await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    transportRun.phase = "swift-connect-and-transfer";
    const sdkStartedAt = performance.now();
    const sdkClient = client(path); clients.push(sdkClient);
    const timeout = setTimeout(() => sdkClient.process.kill("SIGTERM"), 30000);
    const messages = await sdkClient.done.finally(() => {
      clearTimeout(timeout);
      if (transportOnly) transportRun.sdkWaitMs = performance.now() - sdkStartedAt;
    }), receipt = messages.find((message) => message.type === "sdk-receipt");
    if (transportOnly) transportRun.sdkReceipt = receipt ?? null;
    const shouldPass = ["author", "delegate"].includes(scenario);
    const expectedError = scenario === "corrupt" ? (pieceMode ? "unavailable" : "integrity") : scenario.startsWith("revoke") ? "revoked"
      : scenario === "tampered" ? "invalidCommitment" : null;
    // Failure-only evidence, uploaded with the CI artifact: the SDK's messages
    // and both browsers' metrics, for a wrong outcome or a wrong error. A
    // revoke scenario once ended "timedOut" on hosted macOS (3 December 2026).
    const recordFailure = async () => {
      const failure = { scenario, pieceMode, expectedOk: shouldPass, expectedError, ok: receipt?.ok ?? null, error: receipt?.error ?? null,
        messages, browserMetrics: await Promise.all(pages.map(page => page.evaluate(() => window.interop.swarm.metrics()))) };
      await writeFile(evidencePath.replace(/\.json$/u, '-failure.json'), JSON.stringify(failure, null, 2) + "\n");
      return JSON.stringify(failure);
    };
    if (receipt?.ok !== shouldPass) assert.equal(receipt?.ok, shouldPass, transportOnly ? "Unexpected Swift transport verdict." : await recordFailure());
    if (shouldPass) { assert.equal(receipt.sha256, digest(realBytes)); assert.equal(receipt.objectBytes, realBytes.length); }
    if (expectedError !== null && receipt.error !== expectedError) assert.equal(receipt.error, expectedError, await recordFailure());
    assert.equal(receipt.wireAdapter, false);
    const uploaded = await Promise.all(pages.map(page => page.evaluate(() => window.interop.swarm.metrics().bytes.uploaded)));
    const uploadedBytes = uploaded.reduce((total, value) => total + value, 0);
    if (pieceMode && shouldPass) {
      assert.equal(receipt.commitmentSchema, 3); assert.equal(receipt.framing, 2);
      assert.equal(receipt.peerBytes, realBytes.length); assert.equal(receipt.originBytes, 0);
      assert.equal(receipt.holdersUsed, Math.min(2, Math.ceil(realBytes.length / 65536)));
      assert.equal(uploaded.filter(bytes => bytes > 0).length, receipt.holdersUsed);
    }
    if (pieceMode && scenario === "corrupt") {
      // A valid piece may arrive before another holder is banned. The core
      // can ask that remaining holder for the missing piece before discovering
      // its corrupt response too. Accepted uploads therefore include retries.
      assert.ok(uploadedBytes > 0 && uploadedBytes <= 2 * realBytes.length,
        `Corrupt two-holder traffic must remain bounded: ${uploadedBytes}`);
      assert.equal(receipt.objectBytes, 0, "corrupt pieces never produce delivered media");
    } else if (["author", "delegate", "corrupt", "revoke-during"].includes(scenario)) assert.equal(uploadedBytes, realBytes.length, `Expected actual Chrome media transfer for ${scenario}`);
    else assert.equal(uploadedBytes, 0);
    if (transportOnly) {
      transportRun.phase = "native-open-witness";
      transport = await transportObservation();
      assert.ok(transport.holders.every(holder => holder.observed?.native.dropped === 0 &&
        holder.observed.native.rows.some(row => row.event === "open") &&
        holder.observed.browserTransport.records.some(row => row.event === "channel-open" && row.detail === "accepted")),
      "Both browser holders must witness accepted native channel opens.");
      transport.phase = transportRun.phase = "completed";
    }
    results.push({ ...receipt, browser: { holders: pages.length, perHolderUploadedBytes: uploaded, currentTime: await page.evaluate(() => window.interop.video.currentTime), uploadedBytes, admissionChecks: await page.evaluate(() => window.interop.checks()) } });
    for (const holder of pages) { await holder.evaluate(() => { window.interop.swarm.stop(); window.interop.hls.destroy(); }); await holder.close(); }
  }
  assert.equal((await execute("git", ["-C", sdk, "rev-parse", "HEAD"])).stdout.trim(), sdkHead, "SDK commit changed during acceptance");
  for (const path of sdkFiles) assert.equal(digest(await readFile(join(sdk, path))), sdkSourceHashes[path], `SDK source changed during acceptance: ${path}`);
  for (const path of sourceFiles) assert.equal(digest(await readFile(path)), sourceHashes[path], `JavaScript module changed during current SDK acceptance: ${path}`);
  const evidence = { v: 1, measuredAt: new Date().toISOString(), toolkit: { baseCommit: sdkHead, sourceHashes: sdkSourceHashes }, javascript: { baseCommit: javascriptHead, sourceHashes },
    currentSDKAPIs: true, wireAdapter: false, commitmentSchema: pieceMode ? 3 : 2, objectFraming: pieceMode ? 2 : 1, fixtureTimingEstimates: pieceMode,
    ...(transportOnly ? { transportOnly: true, chromePlayback: false, syntheticObjectBytes: realBytes.length, sha256: digest(realBytes), transport }
      : { chromePlayback: true, generatedMedia: "fMP4 HLS H.264/AAC", actualMediaBytes: realBytes.length }),
    scope: transportOnly ? transportScope : "macOS arm64 Swift SDK and desktop Chrome, loopback only", results,
    plaintextNetworkSdpOnRelay: !relay.events.filter((event) => event.kind === 24171).every((event) => !event.content.includes("v=0") && !event.content.includes("candidate:")) };
  assert.equal(evidence.plaintextNetworkSdpOnRelay, false);
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  if (transportOnly) {
    const failure = { v: 1, transportOnly, scope: transportScope, javascriptHead, sdkHead, sourceHashes, error: error.name,
      transport: await transportObservation() };
    await writeFile(evidencePath.replace(/\.json$/u, "-failure.json"), JSON.stringify(failure, null, 2) + "\n");
  }
  throw error;
} finally {
  for (const child of clients) if (child.process.exitCode === null) child.process.kill("SIGTERM");
  await Promise.allSettled(clients.map((child) => child.done));
  await browser?.close(); await relay?.close();
  if (server) await new Promise((resolvePromise) => server.close(resolvePromise));
  await fixture?.close?.(); if (work) await rm(work, { recursive: true, force: true });
}
