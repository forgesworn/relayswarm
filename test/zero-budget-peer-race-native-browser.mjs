#!/usr/bin/env node
// Native loopback protocol and audience demand fixtures use synthetic bytes.
// Two independent browser contexts use the real HLS loader wrapper, Nostr
// signalling, Rust/WASM scheduler and native SCTP. The explicit holder warms
// its cache through ordinary prior HTTP loader requests.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { commitmentContent, commitmentPieceSize, KIND_SEGMENT_COMMITMENT } from "../src/browser/segment-commitment.mjs";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { startLocalRelay } from "./support/local-relay.mjs";
import { launchPeerEgressRoom, peerAddresses } from "./support/peer-egress-browser-room.mjs";
import { installRtcPathWitness, readRtcPathWitness } from "./support/rtc-path-witness.mjs";

function browserFixture(createHlsSwarm) {
  const wait = async (predicate, message, ms = 12_000) => {
    const deadline = performance.now() + ms;
    while (!predicate()) {
      if (performance.now() >= deadline) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const digest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  const connections = [], channels = [], trace = [], loads = [], observations = [];
  let swarm, hls, role, currentLoad = null, holdPresence = false;
  const presence = new Map(), heldPresence = [];
  class ObservedWebSocket extends WebSocket {
    constructor(...args) {
      super(...args);
      // Delay actual signed presence frames, leaving SDP signalling and the
      // native data channel untouched. HAVE can arrive before capabilities.
      this.addEventListener("message", event => {
        let frame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (frame[0] !== "EVENT" || frame[2]?.kind !== 24170) return;
        if (holdPresence) {
          heldPresence.push({ socket: this, data: event.data, pubkey: frame[2].pubkey });
          event.stopImmediatePropagation();
          return;
        }
        presence.set(frame[2].pubkey, JSON.parse(frame[2].content));
      });
    }
  }
  const readiness = keys => {
    const peers = swarm.peerConnectionDetails().map(({ pubkey }) => ({ pubkey,
      framing: presence.get(pubkey)?.transports.find(transport => transport.type === "webrtc")?.obj ?? null,
      pendingPresence: heldPresence.filter(frame => frame.pubkey === pubkey).length }));
    const cached = swarm.metrics().peers.connected === 1 && channels.some(record => record.channel.readyState === "open" && keys.every(key => record.have.has(key)));
    return { cached, ready: cached && peers.some(peer => peer.framing >= 2), peers };
  };
  const observeChannel = channel => {
    const record = { channel, have: new Set() }; channels.push(record);
    channel.addEventListener("message", event => {
      if (typeof event.data !== "string") return;
      try {
        const frame = JSON.parse(event.data);
        if (frame.t !== "have") return;
        if (frame.keys) record.have = new Set(frame.keys);
        for (const key of frame.add || []) record.have.add(key);
        for (const key of frame.del || []) record.have.delete(key);
      } catch {}
    });
    return channel;
  };
  class ObservedPC extends RTCPeerConnection {
    constructor(config) { super(config); connections.push(this); this.addEventListener("datachannel", event => observeChannel(event.channel)); }
    createDataChannel(...args) { return observeChannel(super.createDataChannel(...args)); }
  }
  // Observe key hashing without replacing its asynchronous implementation.
  const nativeDigest = crypto.subtle.digest.bind(crypto.subtle);
  crypto.subtle.digest = (algorithm, bytes) => {
    if (currentLoad && bytes.byteLength < 512 && new TextDecoder().decode(bytes).includes("\n/media/")) {
      trace.push({ load: currentLoad, event: "key-hash", at: performance.now() });
    }
    return nativeDigest(algorithm, bytes);
  };
  class HttpLoader {
    constructor() { this.stats = { loaded: 0, loading: { start: 0, first: 0, end: 0 } }; }
    load(context, _config, callbacks) {
      this.context = context;
      this.controller = new AbortController();
      this.pending = true;
      this.record = { name: currentLoad, bytes: 0, aborted: false, callbacks: { success: 0, abort: 0 } };
      loads.push(this.record);
      trace.push({ load: currentLoad, event: "origin-start", at: performance.now() });
      this.stats.loading.start = performance.now();
      const range = context.rangeEnd ? { Range: `bytes=${context.rangeStart || 0}-${context.rangeEnd - 1}` } : {};
      fetch(context.url, { signal: this.controller.signal, headers: range }).then(async response => {
        const chunks = [], reader = response.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!this.stats.loading.first) this.stats.loading.first = performance.now();
          chunks.push(value); this.stats.loaded += value.byteLength; this.record.bytes += value.byteLength;
          // Like a non-progressive player loader, byte counts are observable
          // without passing playable chunk data to the player.
          callbacks.onProgress?.(this.stats, context, null, response);
        }
        if (!this.pending) return;
        this.pending = false; this.stats.loading.end = performance.now(); this.stats.total = this.stats.loaded;
        const data = new Uint8Array(this.stats.loaded); let offset = 0;
        for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
        this.record.callbacks.success++;
        callbacks.onSuccess({ url: context.url, data: data.buffer }, this.stats, context, response);
      }).catch(error => {
        if (!this.pending) return;
        this.pending = false;
        callbacks.onError?.({ code: 0, text: error.message }, context, null, this.stats);
      });
    }
    abort() {
      if (!this.pending) return;
      this.pending = false; this.record.aborted = true; this.stats.aborted = true;
      this.controller.abort();
    }
    destroy() { this.abort(); }
  }
  window.fixture = {
    async start(value) {
      role = value;
      const bootstrap = await fetch(`/bootstrap.json${location.search}`).then(response => response.json());
      const timing = bootstrap.timing;
      holdPresence = !timing && role === "receiver";
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        for (const track of stream.getTracks()) track.stop();
      } catch {}
      hls = { config: { loader: HttpLoader, progressive: false }, media: { currentTime: 0, buffered: { length: 0, start() { throw new Error("empty"); }, end() { throw new Error("empty"); } } } };
      if (timing) hls.media.buffered = { length: 1, start: () => 0, end: () => 10 };
      swarm = createHlsSwarm({ mode: "peer-first", swarmId: bootstrap.swarmId, relays: [bootstrap.relay], streamEvent: bootstrap.streamEvent,
        coreWasm: "/core.wasm", multiHolder: true, zeroBudgetPeerRace: holdPresence, lateHaveRace: false, serve: true,
        maxPeers: 1, maxUploadPeers: 1, maxDialsInFlight: 1, iceServers: [], RTCPeerConnectionImpl: ObservedPC, WebSocketImpl: ObservedWebSocket,
        maxPeerWaitMs: 5_000, originFallbackMs: timing?.initialPeerWaitMs ?? 1_200, presenceIntervalMs: 1_000,
        maxHeldBytes: 32 * 1024 * 1024, maxUploadBytesPerSecond: timing?.maxUploadBytesPerSecond ?? 64 * 1024 * 1024, traceRequests: 512,
        segmentKey: url => new URL(url).pathname,
        getCommitment: async (context, { signal }) => {
          // A fast origin deterministically wins before metadata for that
          // object's peer arm is ready. No peer payload is fabricated.
          if (!timing && context.frag.sn === 2 && role === "receiver") await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 300);
            signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("commitment cancelled")); }, { once: true });
          });
          if (signal.aborted) throw new Error("commitment cancelled");
          return bootstrap.commitments[context.frag.sn - 1];
        },
        onPeerDelivery: value => observations.push({ bytes: value.bytes, connection: connections.indexOf(value.connection), native: value.connection instanceof RTCPeerConnection }),
      });
      swarm.attach(hls);
      await wait(() => swarm.metrics().core.state === "ready" && swarm.metrics().relays.connected === 1, "WASM/relay did not initialise");
      return { bufferedRanges: hls.media.buffered.length, core: swarm.metrics().core.state };
    },
    readiness,
    ready(keys) { return readiness(keys).ready; },
    releasePresence() {
      holdPresence = false;
      const pending = heldPresence.splice(0);
      for (const { socket, data } of pending) socket.dispatchEvent(new MessageEvent("message", { data }));
      return pending.length;
    },
    async load(sn, scheduledAt) {
      const epoch = () => performance.timeOrigin + performance.now();
      if (scheduledAt !== undefined) {
        while (epoch() < scheduledAt) await new Promise(resolve => setTimeout(resolve, scheduledAt - epoch()));
      }
      const enteredAt = epoch();
      currentLoad = `${role}-${sn}`;
      const label = currentLoad, before = swarm.metrics(), hookBefore = observations.length;
      const channelState = channels.map(({ channel, have }) => ({ readyState: channel.readyState, bufferedAmount: channel.bufferedAmount, have: [...have] }));
      const parameters = new URLSearchParams(location.search);
      parameters.set("role", role);
      const url = `${location.origin}/media/segment-${sn}.m4s?${parameters}`;
      const context = { url, responseType: "arraybuffer", part: null,
        frag: { sn, cc: 0, level: 0, type: "main", start: (sn - 1) * 2, duration: 2, url, baseurl: `${location.origin}/media/index.m3u8` } };
      const callbacks = { success: 0, error: 0, abort: 0 };
      const loader = new hls.config.fLoader(hls.config);
      const data = await new Promise((resolve, reject) => loader.load(context, {}, {
        onSuccess(response) { callbacks.success++; resolve(response.data); },
        onError(error) { callbacks.error++; reject(new Error(error.text || "loader error")); },
        onTimeout() { reject(new Error("loader timeout")); },
        onAbort() { callbacks.abort++; reject(new Error("unexpected player abort")); },
      }));
      const completedAt = epoch();
      const hash = await digest(data);
      await new Promise(resolve => setTimeout(resolve, 80));
      const after = swarm.metrics();
      currentLoad = null;
      return { label, scheduledAt, enteredAt, completedAt, size: data.byteLength, sha256: hash, callbacks, bufferedRanges: hls.media.buffered.length,
        origin: loads.filter(load => load.name === label), trace: trace.filter(row => row.load === label),
        hook: observations.slice(hookBefore), peerBytes: after.bytes.peerFirst - before.bytes.peerFirst,
        races: after.segments.zeroBudgetPeerRaces - before.segments.zeroBudgetPeerRaces,
        wins: after.segments.zeroBudgetPeerRaceWins - before.segments.zeroBudgetPeerRaceWins,
        linksOpened: after.peers.linksOpened, linksClosed: after.peers.linksClosed,
        connected: after.peers.connected, nativeStates: connections.map(pc => pc.connectionState),
        core: after.core, peerRequests: after.peerRequestDiagnostics.counters, errors: after.errors,
        before, channelState, eligibility: after.peerEligibilityDiagnostics, loaderTrace: swarm.trace(),
      };
    },
    diagnostics() { return { role, currentLoad, metrics: swarm?.metrics(), loaderTrace: swarm?.trace(), trace, loads,
      presence: [...presence], heldPresence: heldPresence.map(({ pubkey }) => ({ pubkey })),
      channels: channels.map(({ channel, have }) => ({ readyState: channel.readyState, bufferedAmount: channel.bufferedAmount, have: [...have] })),
      nativeStates: connections.map(pc => pc.connectionState) }; },
    async settled() {
      await wait(() => channels.every(({ channel }) => channel.readyState !== "open" || channel.bufferedAmount === 0), "native channel did not drain");
      await new Promise(resolve => setTimeout(resolve, 100));
    },
    stop() { swarm?.stop(); return connections.map(pc => pc.connectionState); },
  };
}

const root = fileURLToPath(new URL("../", import.meta.url));
const audienceOffset = process.argv.includes("--audience-offset");
const peerEgressCap = process.argv.includes("--peer-egress-cap");
assert.ok(!peerEgressCap || audienceOffset, "--peer-egress-cap requires --audience-offset");
const chromePath = process.env.CHROME_PATH || (process.platform === "linux" ? "/opt/google/chrome/chrome" : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
const timing = { donorOriginDelayMs: 650, initialPeerWaitMs: 1_200, maxUploadBytesPerSecond: 1_250_000 };
const sha256 = value => createHash("sha256").update(value).digest("hex");
const payload = Uint8Array.from({ length: audienceOffset ? 670_000 : 6 * 1024 * 1024 }, (_, index) => (index * 131 + 17) % 251);
const warmPayload = audienceOffset ? payload.map(byte => byte ^ 0xff) : payload;
const bodies = [warmPayload, payload, payload];
const bodyProofs = new Map([...new Set(bodies)].map(body => {
  const pieceSize = commitmentPieceSize(body.length), pieces = [];
  for (let at = 0; at < body.length; at += pieceSize) pieces.push(sha256(body.subarray(at, at + pieceSize)));
  return [body, { sha256: sha256(body), size: body.length, pieceSize, pieces }];
}));
const { sha256: expectedHash, pieceSize } = bodyProofs.get(payload);
function createRoom() {
  const secret = generateSecretKey(), swarmId = `native-cached-race-${randomBytes(8).toString("hex")}`;
  const now = Math.floor(Date.now() / 1000);
  const streamEvent = finalizeEvent({ kind: 30311, created_at: now, tags: [["d", "native-cached-race"], ["relayswarm", "redistribute", "1"]], content: "" }, secret);
  const keys = [1, 2, 3].map(sn => sha256(`${swarmId}\n/media/segment-${sn}.m4s`));
  const commitments = keys.map((key, index) => finalizeEvent({ kind: KIND_SEGMENT_COMMITMENT, created_at: now, tags: [["x", swarmId], ["e", streamEvent.id]],
    content: commitmentContent({ v: 3, streamEventId: streamEvent.id, swarmId, key, sequence: index + 1, discontinuity: 0, part: null,
      rendition: "/media/index.m3u8", playlist: "/media/index.m3u8", mediaType: "main", encryption: null,
      expiresAt: now + 240, ...bodyProofs.get(bodies[index]) }) }, secret));
  return { swarmId, streamEvent, keys, commitments };
}
const defaultRoom = audienceOffset ? null : createRoom();
const rooms = new Map();
const wasm = await readFile(new URL("../src/browser/relayswarm-core.wasm", import.meta.url));
const bundle = await build({ stdin: { contents: `import { createHlsSwarm } from './src/browser/hls-swarm.mjs';\n(${browserFixture.toString()})(createHlsSwarm);`, resolveDir: root }, bundle: true, platform: "browser", format: "esm", write: false, logLevel: "silent" });
const requests = [], timers = new Set();
let relay, server, browser, cappedRoom, guard, pages = [];
const stop = new AbortController();
const interrupt = () => stop.abort(new Error("Native browser fixture interrupted."));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
const results = [], errors = [];
const receiptIndex = process.argv.indexOf("--receipt");
const saveReceipt = async value => {
  if (receiptIndex >= 0) await writeFile(process.argv[receiptIndex + 1], `${JSON.stringify(value, null, 2)}\n`);
};
try {
  relay = await startLocalRelay({ replayEphemeral: false });
  server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/") return response.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><title>Native cached race protocol fixture</title><script type="module" src="/fixture.mjs"></script>');
    if (url.pathname === "/fixture.mjs") return response.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0].contents);
    if (url.pathname === "/core.wasm") return response.writeHead(200, { "content-type": "application/wasm" }).end(wasm);
    const roomName = url.searchParams.get("room");
    if (url.pathname === "/bootstrap.json") {
      const room = roomName === null ? defaultRoom : rooms.get(roomName);
      if (!room) return response.writeHead(404).end();
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        swarmId: room.swarmId, streamEvent: room.streamEvent, commitments: room.commitments, relay: relay.url, timing: roomName === null ? undefined : timing,
      }));
    }
    const segment = /^\/media\/segment-([123])\.m4s$/u.exec(url.pathname);
    if (!segment) return response.writeHead(404).end();
    const object = bodies[Number(segment[1]) - 1];
    const record = { room: roomName, path: url.pathname, role: url.searchParams.get("role"), range: request.headers.range ?? null, written: 0, closed: false, finished: false };
    requests.push(record);
    const headers = { "content-type": "application/octet-stream", "cache-control": "no-store" };
    let body = object;
    let status = 200;
    if (roomName !== null && record.range !== null) {
      const range = /^bytes=(\d+)-(\d+)$/u.exec(record.range);
      const first = Number(range?.[1]), last = Number(range?.[2]);
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first > last || last >= object.length) {
        return response.writeHead(416, { "content-range": `bytes */${object.length}` }).end();
      }
      body = object.subarray(first, last + 1);
      headers["content-range"] = `bytes ${first}-${last}/${object.length}`;
      status = 206;
    }
    record.status = status;
    record.bodyLength = body.length;
    response.writeHead(status, { ...headers, "content-length": body.length });
    response.on("finish", () => { record.finished = true; });
    response.on("close", () => { record.closed = true; if (record.timer) { clearTimeout(record.timer); timers.delete(record.timer); } });
    const later = (send, delay) => {
      const timer = setTimeout(() => { timers.delete(timer); if (!response.destroyed) send(); }, delay);
      record.timer = timer;
      timers.add(timer);
    };
    const sendAll = () => { record.written = body.length; response.end(body); };
    if (roomName !== null) {
      if (segment[1] === "3" && record.role === "holder") return later(sendAll, timing.donorOriginDelayMs);
      return sendAll();
    }
    if (record.role !== "receiver" || segment[1] === "2") return sendAll();
    const send = () => {
      if (response.destroyed) return;
      const end = Math.min(body.length, record.written + 65_536);
      response.write(body.subarray(record.written, end)); record.written = end;
      if (end === body.length) return response.end();
      later(send, 24);
    };
    send();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const browserArgs = ["--disable-features=WebRtcHideLocalIpsWithMdns", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];
  if (!peerEgressCap) browser = await chromium.launch({ executablePath: chromePath, headless: true, args: browserArgs });
  const base = `http://127.0.0.1:${server.address().port}`;
  const roles = ["donor", "audience"];
  const openRoom = async url => {
    const contexts = await Promise.all(roles.map(async (role, index) => {
      const seat = cappedRoom?.browsers[role] ?? browser;
      const context = await seat.newContext({ permissions: ["microphone"] });
      if (cappedRoom) await context.addInitScript(installRtcPathWitness, {
        localAddress: peerAddresses[role], remoteAddress: peerAddresses[roles[1 - index]],
      });
      return context;
    }));
    pages = await Promise.all(contexts.map(context => context.newPage()));
    pages.forEach(page => page.on("pageerror", error => errors.push(error.message)));
    await Promise.all(pages.map(page => page.goto(url)));
    await Promise.all(pages.map(page => page.waitForFunction(() => !!window.fixture)));
    return contexts;
  };
  const runAudienceOffsets = async () => {
    let browserVersion = browser?.version();
    for (const [index, offsetMs] of [0, 3_000, 3_000, 0].entries()) {
      stop.signal.throwIfAborted();
      const roomName = String(index + 1);
      const room = createRoom();
      rooms.set(roomName, room);
      if (peerEgressCap) {
        cappedRoom = await launchPeerEgressRoom({ executablePath: chromePath, browserArgs, loopbackUrls: [base, relay.url], signal: stop.signal });
        browserVersion ??= cappedRoom.browserVersions.donor;
        assert.equal(cappedRoom.browserVersions.donor, browserVersion);
      }
      const contexts = await openRoom(`${base}/?room=${roomName}`);
      const [holder, audience] = pages;
      await holder.evaluate(() => window.fixture.start("holder"));
      const warm = await holder.evaluate(() => window.fixture.load(1));
      assert.equal(warm.sha256, bodyProofs.get(warmPayload).sha256);
      await audience.evaluate(() => window.fixture.start("receiver"));
      await audience.waitForFunction(key => window.fixture.ready([key]), room.keys[0], { timeout: 15_000 });
      assert.equal(await audience.evaluate(key => window.fixture.readiness([key]).cached, room.keys[2]), false);

      const before = cappedRoom && await cappedRoom.snapshot();
      const start = Date.now() + 250;
      const load = (page, scheduledAt) => page.evaluate(at => window.fixture.load(3, at), scheduledAt);
      const [donor, receiver] = await Promise.all([load(holder, start), load(audience, start + offsetMs)]);
      const roomRequests = requests.filter(request => request.room === roomName).map(({ timer, ...request }) => request);
      const haveAtDemand = receiver.channelState.some(channel => channel.readyState === "open" && channel.have.includes(room.keys[2]));
      const sample = { room: roomName, offsetMs, observedOffsetMs: receiver.enteredAt - donor.enteredAt, haveAtDemand, warm, donor, receiver, requests: roomRequests,
        audienceHttpBytes: receiver.origin.reduce((sum, record) => sum + record.bytes, 0),
        roomHttpBodyBytes: roomRequests.reduce((sum, request) => sum + request.written, 0) };
      results.push(sample);
      for (const result of [donor, receiver]) {
        assert.ok(Math.abs(result.enteredAt - result.scheduledAt) < 100, "loader demand starts near its scheduled time");
        assert.equal(result.sha256, expectedHash);
        assert.equal(result.size, payload.length);
        assert.deepEqual(result.callbacks, { success: 1, error: 0, abort: 0 });
        assert.equal(result.connected, 1);
        assert.equal(result.core.links.wasm, 1);
        assert.equal(result.core.links.js, 0);
        assert.equal(result.races, 0);
        assert.equal(result.bufferedRanges, 1);
      }
      assert.equal(haveAtDemand, offsetMs > 0, "audience demand crosses the same donor's exact HAVE");
      assert.equal(donor.completedAt < receiver.enteredAt, offsetMs > 0);
      assert.ok(receiver.channelState.some(channel => channel.readyState === "open"));
      assert.equal(donor.peerBytes, 0);
      assert.equal(donor.origin.length, 1);
      assert.equal(donor.origin[0].bytes, payload.length);
      assert.ok(roomRequests.every(request => request.closed && request.finished && request.written === request.bodyLength));
      const audienceRequests = roomRequests.filter(request => request.role === "receiver");
      assert.equal(roomRequests.filter(request => request.role === "holder").length, 2);
      assert.equal(audienceRequests.length, receiver.origin.length);
      assert.equal(audienceRequests.reduce((sum, request) => sum + request.written, 0), sample.audienceHttpBytes);
      assert.equal(sample.roomHttpBodyBytes, warm.size + payload.length + sample.audienceHttpBytes);
      assert.ok(receiver.peerBytes <= payload.length);
      assert.ok(receiver.peerBytes + sample.audienceHttpBytes >= payload.length);
      assert.equal(receiver.hook.reduce((sum, value) => sum + value.bytes, 0), receiver.peerBytes);
      assert.ok(receiver.hook.every(value => value.native && value.connection >= 0));
      await Promise.all(pages.map(page => page.evaluate(() => window.fixture.settled())));
      if (cappedRoom) {
        const cutoff = Date.now();
        const [after, donorPath, audiencePath] = await Promise.all([
          cappedRoom.snapshot(), readRtcPathWitness(holder, cutoff), readRtcPathWitness(audience, cutoff),
        ]);
        sample.network = { before: before.qdisc, after: after.qdisc, donorPath, audiencePath };
        for (const path of [donorPath, audiencePath]) {
          assert.equal(path?.active, 1, "one actual RelaySwarm RTC connection per seat");
          assert.ok(path.terminalRead.sampled && path.observations.some(row => row.selection === "expected"),
            "each seat observed the expected direct host UDP path");
          assert.ok(path.observations.every(row => row.selection !== "alternate"), "the RTC path stayed on the owned veth");
        }
        assert.equal(after.qdisc.namespaceInode, cappedRoom.namespaceInodes.donor);
        assert.equal(before.qdisc.namespaceInode, after.qdisc.namespaceInode);
        assert.ok(before.qdisc.ok && after.qdisc.ok);
        if (receiver.peerBytes > 0) {
          assert.ok(after.qdisc.qdiscs[0].bytes - before.qdisc.qdiscs[0].bytes >= receiver.peerBytes,
            "the donor qdisc carried the attributed peer bytes");
        }
      }
      const stopped = await Promise.all(pages.map(page => page.evaluate(() => window.fixture.stop())));
      assert.ok(stopped.flat().every(state => state === "closed"));
      await Promise.all(contexts.map(context => context.close()));
      if (cappedRoom) {
        sample.network.teardown = await cappedRoom.close();
        cappedRoom = null;
        assert.ok(sample.network.teardown.ok, "the owned Chrome processes and namespaces close cleanly");
      }
    }
    assert.deepEqual(errors, []);
    return { ok: true, at: new Date().toISOString(), fixture: "Synthetic audience demand offset over native Chrome WebRTC and WASM",
      configuration: { ...timing, peerEgressCap },
      browserVersion, payloadBytes: payload.length, sha256: expectedHash, pieceSize, results,
      comparison: results.filter(row => row.offsetMs === 0).map((baseline, index) => {
        const offset = results.filter(row => row.offsetMs > 0)[index];
        return { baselineRoom: baseline.room, offsetRoom: offset.room, audienceHttpBytesSaved: baseline.audienceHttpBytes - offset.audienceHttpBytes,
          roomHttpBodyBytesSaved: baseline.roomHttpBodyBytes - offset.roomHttpBodyBytes };
      }) };
  };
  const run = async () => {
    if (audienceOffset) return runAudienceOffsets();
    await openRoom(base);
    const { keys } = defaultRoom;
    await pages[0].evaluate(() => window.fixture.start("holder"));
    for (const sn of [1, 2, 3]) {
      const warm = await pages[0].evaluate(sn => window.fixture.load(sn), sn);
      assert.equal(warm.sha256, expectedHash); assert.equal(warm.size, payload.length);
    }
    await pages[1].evaluate(() => window.fixture.start("receiver"));
    await pages[1].waitForFunction(keys => {
      const state = window.fixture.readiness(keys);
      return state.cached;
    }, keys, { timeout: 15_000 });
    const beforePresence = await pages[1].evaluate(keys => ({ ...window.fixture.readiness(keys), ready: window.fixture.ready(keys) }), keys);
    assert.equal(beforePresence.cached, true, "native connection already advertises all cached objects");
    assert.equal(beforePresence.ready, false, "the presence observer has received no framing capability");
    assert.ok(beforePresence.peers.every(peer => peer.framing === null));
    let releasedPresence, afterPresence, firstCompletionPresence;
    for (const sn of [1, 2, 3]) {
      if (sn === 2) {
        releasedPresence = await pages[1].evaluate(() => window.fixture.releasePresence());
        await pages[1].waitForFunction(keys => window.fixture.ready(keys), keys, { timeout: 15_000 });
        afterPresence = await pages[1].evaluate(keys => window.fixture.readiness(keys), keys);
      }
      const result = await pages[1].evaluate(sn => window.fixture.load(sn), sn);
      // Retain the failing load as well as earlier successes in CI artefacts.
      results.push(result);
      if (sn === 1) {
        firstCompletionPresence = await pages[1].evaluate(keys => window.fixture.readiness(keys), keys);
        assert.equal(firstCompletionPresence.ready, false, "verified first receipt precedes any delivered presence capability");
        assert.ok(firstCompletionPresence.peers.every(peer => peer.framing === null));
      }
      assert.equal(result.size, payload.length); assert.equal(result.sha256, expectedHash);
      assert.deepEqual(result.callbacks, { success: 1, error: 0, abort: 0 });
      assert.equal(result.bufferedRanges, 0); assert.equal(result.connected, 1);
      assert.equal(result.core.links.wasm, 1); assert.equal(result.core.links.js, 0);
      assert.equal(result.origin.length, 1, "each load creates exactly one normal HTTP loader");
      const originIndex = result.trace.findIndex(row => row.event === "origin-start");
      const keyIndex = result.trace.findIndex(row => row.event === "key-hash");
      assert.ok(originIndex >= 0 && keyIndex > originIndex, "normal HTTP starts before asynchronous segment-key hashing");
      if (sn === 2) {
        assert.equal(result.peerBytes, 0); assert.deepEqual(result.hook, []); assert.equal(result.wins, 0);
        assert.equal(result.origin[0].bytes, payload.length); assert.equal(result.origin[0].aborted, false);
      } else {
        assert.equal(result.races, 1); assert.equal(result.wins, 1); assert.equal(result.peerBytes, payload.length);
        assert.equal(result.hook.reduce((sum, value) => sum + value.bytes, 0), payload.length);
        assert.ok(result.hook.every(value => value.native && value.connection >= 0));
        assert.equal(result.origin[0].aborted, true);
        assert.ok(result.origin[0].bytes > 0 && result.origin[0].bytes < payload.length, "peer winner aborts a genuinely partial origin response");
      }
      await Promise.all(pages.map(page => page.evaluate(() => window.fixture.settled())));
    }
    assert.equal(results[0].hook[0].connection, results[2].hook[0].connection, "next peer load uses the same native connection");
    assert.equal(results[2].linksOpened, results[0].linksOpened); assert.equal(results[2].linksClosed, 0);
    await new Promise(resolve => setTimeout(resolve, 150));
    const receiverRequests = requests.filter(record => record.role === "receiver");
    assert.equal(receiverRequests.length, 3, "peer-only races never create a second HTTP request");
    assert.ok(receiverRequests.every(record => record.range === null));
    for (const record of receiverRequests.filter(record => !record.path.endsWith("-2.m4s"))) {
      assert.ok(record.closed && !record.finished && record.written < payload.length, "aborted origin response stops producing its remaining body");
    }
    const stopped = await Promise.all(pages.map(page => page.evaluate(() => window.fixture.stop())));
    assert.ok(stopped.flat().every(state => state === "closed")); assert.deepEqual(errors, []);
    return { ok: true, at: new Date().toISOString(), fixture: "Two independent Chrome contexts, local Nostr signalling, native SCTP and WASM; synthetic protocol data, not video/NAT qualification",
      browserVersion: browser.version(), payloadBytes: payload.length, sha256: expectedHash, pieceSize,
      presenceReadiness: { beforePresence, firstCompletionPresence, releasedPresence, afterPresence }, results, requests: requests.map(({ timer, ...record }) => record), stopped, pageErrors: errors };
  };
  const limitMs = peerEgressCap ? 240_000 : audienceOffset ? 90_000 : 60_000;
  const interrupted = new Promise((_, reject) => {
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
    guard = setTimeout(() => stop.abort(new Error("Native browser fixture exceeded its time limit.")), limitMs);
  });
  const result = await Promise.race([run(), interrupted]);
  await saveReceipt(result);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  let diagnosticGuard;
  let diagnostics;
  try {
    diagnostics = await Promise.race([
      Promise.allSettled(pages.map(page => page.evaluate(() => window.fixture?.diagnostics()))),
      new Promise(resolve => { diagnosticGuard = setTimeout(() => resolve([{ status: "rejected", reason: "Browser diagnostics exceeded 2 seconds." }]), 2_000); }),
    ]);
  } finally { clearTimeout(diagnosticGuard); }
  const failure = { ok: false, at: new Date().toISOString(), browserVersion: browser?.version(),
    error: { name: error.name, message: error.message, stack: error.stack }, results,
    diagnostics: diagnostics.map(result => result.status === "fulfilled" ? result.value : { error: String(result.reason) }),
    requests: requests.map(({ timer, ...record }) => record), pageErrors: errors };
  await saveReceipt(failure);
  console.error(JSON.stringify(failure, null, 2));
  throw error;
} finally {
  clearTimeout(guard);
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  for (const timer of timers) clearTimeout(timer);
  const cappedCleanup = await cappedRoom?.close();
  await browser?.close();
  server?.closeAllConnections();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  await relay?.close();
  if (cappedCleanup && !cappedCleanup.ok) throw new Error("Owned capped browser fixture cleanup failed.");
}
