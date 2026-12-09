#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { bridge, launchPeerEgressRoom, peerAddresses as addresses, settleCloses } from "./peer-egress-browser-room.mjs";

const loopback = "127.0.0.1";
const tcp = port => ({ host: loopback, port });
const scope = () => mkdtemp(join(tmpdir(), "rsw-browser-"));

async function initPage(browser, base, tracker, role, fenceComparisonNetwork) {
  const unexpected = [];
  const context = await browser.newContext();
  await fenceComparisonNetwork(context, base, tracker, unexpected);
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(base, { timeout: 8_000 });
  const control = await page.evaluate(async ({ tracker, role }) => {
    const fetchRange = await fetch("/fixture.ts", { headers: { Range: "bytes=2-5" }, signal: AbortSignal.timeout(5000) });
    const answer = await fetchRange.text();
    const ws = new WebSocket(tracker);
    try {
      const announce = await new Promise((resolve, reject) => {
        const guard = setTimeout(() => reject(Error("Tracker announce timed out")), 5000);
        ws.onopen = () => ws.send(JSON.stringify({ action: "announce", info_hash: "smoke".padEnd(20, "s"), peer_id: role.padEnd(20, "x") }));
        ws.onerror = () => reject(Error("Tracker connection failed"));
        ws.onmessage = event => resolve(JSON.parse(event.data).action === "announce");
        ws.onclose = () => { clearTimeout(guard); reject(Error("Tracker connection closed")); };
      });
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of media.getTracks()) track.stop();
      return { secureContext: isSecureContext, response: fetchRange.status, contentRange: fetchRange.headers.get("content-range"), answer, announce };
    } finally { ws.close(); }
  }, { tracker, role });
  assert.deepEqual(control, { secureContext: true, response: 206, contentRange: "bytes 2-5/8", answer: "2345", announce: true });
  assert.deepEqual(unexpected, [], "Neither control may leave the intended fixture origins");
  await page.evaluate(role => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const smoke = { pc, role };
    globalThis.smoke = smoke;
    const configure = channel => {
      smoke.channel = channel;
      channel.binaryType = "arraybuffer";
      channel.onmessage = event => { smoke.received = Array.from(new Uint8Array(event.data)); };
    };
    if (role === "donor") configure(pc.createDataChannel("namespace-proof"));
    else pc.ondatachannel = event => configure(event.channel);
  }, role);
  return { page, control };
}

async function describe(page, ownAddress, otherAddress) {
  return page.evaluate(async ({ ownAddress, otherAddress }) => {
    const { pc } = globalThis.smoke;
    const stats = await pc.getStats();
    const rows = [...stats.values()];
    const transports = rows.filter(row => row.type === "transport" && row.selectedCandidatePairId);
    const pair = transports.length === 1 ? stats.get(transports[0].selectedCandidatePairId) : null;
    const endpoint = (id, expected) => {
      const row = stats.get(id);
      return { address: row?.address === expected ? expected : null, candidateType: row?.candidateType ?? null, protocol: row?.protocol ?? null };
    };
    const selected = { connection: pc.connectionState, state: pair?.state ?? null, nominated: pair?.nominated ?? null,
      local: endpoint(pair?.localCandidateId, ownAddress), remote: endpoint(pair?.remoteCandidateId, otherAddress) };
    return { selected, diagnostics: { ice: pc.iceConnectionState, gathering: pc.iceGatheringState, signalling: pc.signalingState,
      ownUdpCandidates: rows.filter(row => row.type === "local-candidate" && row.address === ownAddress && row.protocol === "udp").length,
      otherUdpCandidates: rows.filter(row => row.type === "remote-candidate" && row.address === otherAddress && row.protocol === "udp").length } };
  }, { ownAddress, otherAddress });
}

async function gather(page, remote) {
  return page.evaluate(async remote => {
    const { pc } = globalThis.smoke;
    if (remote) await pc.setRemoteDescription(remote);
    await pc.setLocalDescription();
    if (pc.iceGatheringState !== "complete") await new Promise((resolve, reject) => {
      const onChange = () => { if (pc.iceGatheringState === "complete") { clearTimeout(timer); pc.removeEventListener("icegatheringstatechange", onChange); resolve(); } };
      const timer = setTimeout(() => { pc.removeEventListener("icegatheringstatechange", onChange); reject(Error("ICE gathering timed out")); }, 7000);
      pc.addEventListener("icegatheringstatechange", onChange);
      onChange();
    });
    return pc.localDescription.toJSON();
  }, remote);
}

async function exactPayload(sender, receiver) {
  const bytes = [...randomBytes(12_288)];
  await sender.evaluate(bytes => globalThis.smoke.channel.send(Uint8Array.from(bytes)), bytes);
  await receiver.waitForFunction(() => globalThis.smoke.received, null, { timeout: 7000 });
  assert.equal(await receiver.evaluate(bytes => globalThis.smoke.received.length === bytes.length && globalThis.smoke.received.every((value, index) => value === bytes[index]), bytes), true);
  return bytes.length;
}

function packetDelta(before, after, sender, receiver) {
  const sent = after[sender].sent - before[sender].sent;
  const received = after[receiver].received - before[receiver].received;
  return { sent, received };
}

async function observe(witnesses, receipt, room) {
  const [{ page: donor }, { page: audience }] = witnesses;
  const read = async () => {
    const rows = await Promise.allSettled([describe(donor, addresses.donor, addresses.audience), describe(audience, addresses.audience, addresses.donor)]);
    receipt.selected = rows.map(row => row.value?.selected ?? null);
    receipt.ice = rows.map(row => row.value?.diagnostics ?? null);
  };
  try {
    const offer = await gather(donor, null);
    const answer = await gather(audience, offer);
    await donor.evaluate(answer => globalThis.smoke.pc.setRemoteDescription(answer), answer);
    await Promise.all([donor, audience].map(page => page.waitForFunction(() => globalThis.smoke.channel?.readyState === "open", null, { timeout: 12_000 })));
  } finally { await read(); }
  const direct = (address) => ({ address, candidateType: "host", protocol: "udp" });
  const selected = [
    { connection: "connected", state: "succeeded", nominated: true, local: direct(addresses.donor), remote: direct(addresses.audience) },
    { connection: "connected", state: "succeeded", nominated: true, local: direct(addresses.audience), remote: direct(addresses.donor) },
  ];
  assert.deepEqual(receipt.selected, selected);
  const before = await room.packetSnapshot();
  const donorToAudience = await exactPayload(donor, audience);
  const between = await room.packetSnapshot();
  const audienceToDonor = await exactPayload(audience, donor);
  const after = await room.packetSnapshot();
  receipt.verified = { donorToAudience, audienceToDonor };
  receipt.peerLinkPackets = { scope: "veth counters including RTC control traffic", donorToAudience: packetDelta(before, between, "donor", "audience"),
    audienceToDonor: packetDelta(between, after, "audience", "donor") };
  for (const direction of ["donorToAudience", "audienceToDonor"]) {
    assert.ok(Object.values(receipt.peerLinkPackets[direction]).every(count => Number.isSafeInteger(count) && count > 0 && count <= 1024), "Expected bounded owned-interface traffic in each binary sample window");
  }
  await read();
  assert.deepEqual(receipt.selected, selected);
}

async function closeServer(server) {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

async function runSmoke(executablePath) {
  const receipt = { v: 1, kind: "namespace-browser-rtc-smoke", ok: false,
    network: "direct isolated Linux veth with a 10 Mbit/s donor cap; no STUN, TURN, NAT or default route", seats: {}, failures: [] };
  const stop = new AbortController();
  const interrupt = () => stop.abort(Error("Interrupted"));
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(80_000)]);
  process.once("SIGTERM", interrupt);
  process.once("SIGINT", interrupt);
  let server, tracker, room, phase = "prerequisites";
  try {
    assert.equal(process.platform, "linux", "Linux network namespaces are required.");
    const [{ startNovageTracker }, { fenceComparisonNetwork }] = await Promise.all([
      import("./novage/tracker.mjs"), import("./novage/comparison.mjs"),
    ]);
    phase = "fixture-http-and-tracker";
    server = httpServer((request, response) => {
      if (request.url === "/" && request.headers.host === `localhost:${server.address().port}`) {
        response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Namespace browser proof</title>");
      } else if (request.url === "/fixture.ts" && request.headers.range === "bytes=2-5") {
        response.writeHead(206, { "content-range": "bytes 2-5/8" }).end("2345");
      } else response.writeHead(404).end();
    });
    await once(server.listen(tcp(0)), "listening");
    const base = `http://localhost:${server.address().port}`;
    tracker = await startNovageTracker(() => base);
    phase = "both-native-chrome-and-loopback-controls";
    room = await launchPeerEgressRoom({ executablePath, signal, loopbackUrls: [base, tracker.url],
      browserArgs: ["--disable-features=WebRtcHideLocalIpsWithMdns", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
    receipt.egress = { before: (await room.snapshot()).qdisc };
    const prepared = await Promise.allSettled(Object.keys(addresses).map(async role => {
      const witness = await initPage(room.browsers[role], base, tracker.url, role, fenceComparisonNetwork);
      receipt.seats[role] = { namespaceInode: room.namespaceInodes[role], browserVersion: room.browserVersions[role], controls: witness.control };
      return witness;
    }));
    const failed = prepared.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    receipt.distinctNamespaces = true;
    receipt.trackerAnnounces = tracker.snapshot().announces;
    assert.equal(receipt.trackerAnnounces, 2);
    signal.throwIfAborted();
    phase = "native-datachannel";
    await observe(prepared.map(result => result.value), receipt, room);
    const { qdisc: after } = await room.snapshot();
    receipt.egress.after = after;
    assert.equal(after.namespaceInode, receipt.egress.before.namespaceInode);
    assert.ok(after.qdiscs[0].packets > receipt.egress.before.qdiscs[0].packets);
  } catch (error) { receipt.failures.push({ phase, type: error.name, ...(error.message.startsWith("Peer shaper") && { detail: error.message }) }); }
  finally {
    const fixtureCloses = settleCloses([() => tracker?.close(), () => server && closeServer(server)], 2500);
    receipt.teardown = await room?.close();
    for (const item of await fixtureCloses) {
      if (item.status === "rejected") receipt.failures.push({ phase: "close-loopback-fixture", type: item.reason?.name ?? "Error" });
    }
    process.removeListener("SIGTERM", interrupt);
    process.removeListener("SIGINT", interrupt);
  }
  receipt.ok = Boolean(receipt.verified && receipt.teardown?.ok && !receipt.failures.length);
  return receipt;
}

async function hostBridgeCheck() {
  const [{ WebSocket }, { startNovageTracker }] = await Promise.all([import("ws"), import("./novage/tracker.mjs")]);
  const root = await scope(), httpPath = join(root, "http.sock"), wsPath = join(root, "ws.sock");
  let expectedHost;
  const server = httpServer((request, response) => {
    if (request.headers.host === expectedHost && request.headers.origin === `http://${expectedHost}` && request.headers.range === "bytes=2-5") {
      response.writeHead(206, { "content-range": "bytes 2-5/8" }).end("2345");
    } else response.writeHead(403).end();
  });
  const proxies = [];
  let tracker, ws;
  try {
    await once(server.listen(tcp(0)), "listening");
    proxies.push(await bridge({ path: httpPath }, tcp(server.address().port)));
    const httpSeat = await bridge(tcp(0), { path: httpPath });
    proxies.push(httpSeat);
    expectedHost = `localhost:${httpSeat.address().port}`;
    const origin = `http://${expectedHost}`;
    const response = await fetch(origin, { headers: { origin, range: "bytes=2-5" }, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), "bytes 2-5/8");
    assert.equal(await response.text(), "2345");
    tracker = await startNovageTracker(() => origin);
    proxies.push(await bridge({ path: wsPath }, tcp(Number(new URL(tracker.url).port))));
    const wsSeat = await bridge(tcp(0), { path: wsPath });
    proxies.push(wsSeat);
    ws = new WebSocket(`ws://${loopback}:${wsSeat.address().port}/announce`, { origin });
    const signal = AbortSignal.timeout(5000);
    await once(ws, "open", { signal });
    const announced = once(ws, "message", { signal });
    ws.send(JSON.stringify({ action: "announce", info_hash: "h".repeat(20), peer_id: "p".repeat(20) }));
    assert.equal(JSON.parse((await announced)[0]).action, "announce");
    assert.equal(tracker.snapshot().announces, 1);
    const disconnected = once(ws, "close", { signal });
    const [unresponsive, bridgeClosure] = await settleCloses([
      () => new Promise(() => {}),
      async () => {
        await Promise.all([wsSeat.close(), disconnected]);
        return "disconnected";
      },
    ], 250);
    assert.equal(unresponsive.reason?.name, "TimeoutError");
    assert.equal(bridgeClosure.status, "fulfilled");
    assert.equal(bridgeClosure.value, "disconnected");
  } finally {
    ws?.terminate();
    const closed = await settleCloses([...proxies.map(proxy => proxy.close), () => tracker?.close(), () => closeServer(server)], 2500);
    await rm(root, { recursive: true, force: true });
    const failure = closed.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
  return { ok: true, scope: "host-only TCP/Unix/TCP HTTP 206, real Novage tracker upgrade and independent bounded bridge disconnect" };
}

const { values } = parseArgs({ options: { chrome: { type: "string", default: "/opt/google/chrome/chrome" }, "host-bridge-check": { type: "boolean" } } });
const result = values["host-bridge-check"] ? await hostBridgeCheck() : await runSmoke(values.chrome);
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.ok ? 0 : 1;
