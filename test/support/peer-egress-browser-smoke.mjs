#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const self = fileURLToPath(import.meta.url);
const loopback = "127.0.0.1";
const addresses = { donor: "192.0.2.1", audience: "192.0.2.2" };
const run = promisify(execFile);
const tcp = port => ({ host: loopback, port });
const scope = () => mkdtemp(join(tmpdir(), "rsw-browser-"));
// Hold the exact process identity while checking it still belongs to this
// owned namespace. This backstop is only for a genuinely unclean exit.
const stopLeakedProcesses = `
import os, signal, sys

namespace = os.stat('/proc/self/ns/net').st_ino
for pid in sys.argv[1:]:
    try:
        fd = os.pidfd_open(int(pid))
    except ProcessLookupError:
        continue
    try:
        if os.stat(f'/proc/{pid}/ns/net').st_ino == namespace:
            signal.pidfd_send_signal(fd, signal.SIGKILL)
    except (FileNotFoundError, ProcessLookupError):
        pass
    finally:
        os.close(fd)
`;

// Preserve bytes, Host, Origin and the WebSocket upgrade. Filesystem-backed
// Unix sockets span network namespaces and never enter the peer IP link.
async function bridge(listener, target) {
  const sockets = new Set();
  const server = createServer({ allowHalfOpen: true }, incoming => {
    const outgoing = createConnection({ ...target, allowHalfOpen: true });
    for (const [socket, other] of [[incoming, outgoing], [outgoing, incoming]]) {
      sockets.add(socket);
      socket.on("error", () => other.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        if (!socket.readableEnded || !socket.writableFinished) other.destroy();
      });
    }
    incoming.pipe(outgoing).pipe(incoming);
  });
  await once(server.listen(listener), "listening");
  return {
    address: () => server.address(),
    close: () => new Promise(resolve => {
      server.close(resolve);
      for (const socket of sockets) socket.destroy();
    }),
  };
}

async function worker(input) {
  const { path, routes, executablePath, uid } = JSON.parse(input);
  assert.equal(process.getuid(), uid, "Worker must run as the non-root runner user");
  assert.ok(uid > 0);
  const { chromium } = await import("playwright-core");
  const proxies = [];
  const parent = createInterface({ input: process.stdin });
  const parentGone = once(parent, "close");
  let browser;
  try {
    for (const { port, path } of routes) proxies.push(await bridge(tcp(port), { path }));
    browser = await chromium.launchServer({ executablePath, host: loopback, port: 0, headless: true, timeout: 15_000,
      args: ["--disable-features=WebRtcHideLocalIpsWithMdns", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
    const endpoint = new URL(browser.wsEndpoint());
    proxies.push(await bridge({ path }, tcp(Number(endpoint.port))));
    // The private WebSocket nonce is exchanged only over the parent pipe.
    const namespaceInode = String((await stat("/proc/self/ns/net", { bigint: true })).ino);
    process.stdout.write(`${JSON.stringify({ endpointPath: endpoint.pathname, namespaceInode })}\n`);
    await parentGone;
  } finally {
    parent.close();
    try { await browser?.close(); }
    finally { await Promise.all(proxies.map(proxy => proxy.close())); }
  }
}

async function sudo(...args) {
  const result = await run("sudo", ["-n", ...args], { timeout: 5_000 });
  return result.stdout;
}

async function createNetwork(names, owned, signal) {
  for (const namespace of Object.values(names)) {
    signal.throwIfAborted();
    await sudo("ip", "netns", "add", namespace);
    owned.push(namespace);
  }
  await sudo("ip", "-n", names.donor, "link", "add", "peer0", "type", "veth", "peer", "name", "peer1", "netns", names.audience);
  await sudo("ip", "-n", names.audience, "link", "set", "peer1", "name", "peer0");
  for (const [role, namespace] of Object.entries(names)) {
    signal.throwIfAborted();
    await sudo("ip", "-n", namespace, "addr", "add", addresses[role] + "/30", "dev", "peer0");
    await sudo("ip", "-n", namespace, "link", "set", "dev", "peer0", "up");
    await sudo("ip", "-n", namespace, "link", "set", "dev", "lo", "up");
    for (const family of ["-4", "-6"]) assert.equal((await sudo("ip", family, "-n", namespace, "route", "show", "default")).trim(), "");
  }
}

function startSeat(namespace, options) {
  const uid = process.getuid(), gid = process.getgid();
  assert.ok(uid > 0 && gid > 0, "Invoke this controller without sudo as the normal runner user");
  const child = spawn("sudo", ["-n", "ip", "netns", "exec", namespace, "setpriv", "--reuid", String(uid), "--regid", String(gid),
    "--init-groups", "--reset-env", "--no-new-privs", process.execPath, self, "--worker", JSON.stringify({ ...options, uid })],
  { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-300); });
  child.on("error", error => { stderr = error.message; });
  child.stdin.on("error", () => {});
  // Child stderr can contain local paths or browser arguments. Keep only a
  // bounded hint about startup prerequisites in the portable receipt.
  const failureHint = () => ["Operation not permitted", "Permission denied", "No such file or directory", "Cannot find package", "Executable doesn't exist", "Failed to launch"].find(value => stderr.includes(value));
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  async function endpoint(signal) {
    const ready = AbortSignal.any([signal, AbortSignal.timeout(23_000)]);
    const raw = await Promise.race([once(lines, "line", { signal: ready }).then(([line]) => line),
      closed.then(() => { throw new Error(`Browser worker exited during startup${failureHint() ? ` (${failureHint()})` : ""}`); })]);
    const { endpointPath, namespaceInode } = JSON.parse(raw);
    assert.match(endpointPath, /^\/[\w-]{16,80}$/u);
    assert.match(namespaceInode, /^[1-9][0-9]*$/u);
    return { endpointPath, namespaceInode };
  }
  return { endpoint, closed, failureHint, stop: () => child.stdin.end() };
}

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

async function packetSnapshot(names) {
  return Object.fromEntries(await Promise.all(Object.entries(names).map(async ([role, name]) => {
    const [link] = JSON.parse(await sudo("ip", "-n", name, "-s", "-j", "link", "show", "dev", "peer0"));
    const stats = link.stats64 ?? link.stats;
    return [role, { sent: stats.tx.packets, received: stats.rx.packets }];
  })));
}

function packetDelta(before, after, sender, receiver) {
  const sent = after[sender].sent - before[sender].sent;
  const received = after[receiver].received - before[receiver].received;
  return { sent, received };
}

async function observe(witnesses, receipt, names) {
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
  const before = await packetSnapshot(names);
  const donorToAudience = await exactPayload(donor, audience);
  const between = await packetSnapshot(names);
  const audienceToDonor = await exactPayload(audience, donor);
  const after = await packetSnapshot(names);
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
  const receipt = { v: 1, kind: "namespace-browser-rtc-smoke", ok: false, network: "direct isolated Linux veth; no STUN, TURN, NAT or default route", seats: {}, teardown: {}, failures: [] };
  const names = Object.fromEntries(Object.keys(addresses).map(role => [role, `rs-browser-${randomBytes(5).toString("hex")}-${role[0]}`]));
  const proxies = [], owned = [], seats = [], browsers = [];
  const controller = new AbortController();
  const stop = () => controller.abort(Error("Interrupted"));
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(80_000)]);
  const attempt = async (phase, operation) => {
    try { return await operation(); }
    catch (error) { receipt.failures.push({ phase, type: error.name }); throw error; }
  };
  let root, server, tracker;
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await attempt("prerequisites", async () => {
      assert.equal(process.platform, "linux", "Linux network namespaces are required");
      assert.ok(process.getuid() > 0, "Invoke this controller as the normal runner user");
    });
    await attempt("filesystem-socket-path", async () => {
      root = await scope();
      assert.ok(Buffer.byteLength(join(root, "audience.sock")) < 104, "Unix-socket path exceeds system capacity");
    });
    await attempt("network", () => createNetwork(names, owned, signal));
    const [{ chromium }, { startNovageTracker }, { fenceComparisonNetwork }] = await attempt("dependencies", () => Promise.all([
      import("playwright-core"), import("./novage/tracker.mjs"), import("./novage/comparison.mjs"),
    ]));
    const base = await attempt("fixture-http-and-tracker", async () => {
      server = httpServer((request, response) => {
        if (request.url === "/" && request.headers.host === `localhost:${server.address().port}`) response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Namespace browser proof</title>");
        else if (request.url === "/fixture.ts" && request.headers.range === "bytes=2-5") response.writeHead(206, { "content-range": "bytes 2-5/8" }).end("2345");
        else response.writeHead(404).end();
      });
      await once(server.listen(tcp(0)), "listening");
      const origin = `http://localhost:${server.address().port}`;
      tracker = await startNovageTracker(() => origin);
      return origin;
    });
    const ports = [new URL(base).port, new URL(tracker.url).port].map(Number);
    const routes = [];
    for (const [index, port] of ports.entries()) {
      const path = join(root, `${index}.sock`);
      proxies.push(await bridge({ path }, tcp(port)));
      routes.push({ path, port });
    }
    const witnesses = await attempt("both-native-chrome-and-loopback-controls", async () => {
      const settled = await Promise.allSettled(Object.entries(names).map(async ([role, namespace]) => {
        const path = join(root, `${role}.sock`);
        const seat = startSeat(namespace, { path, routes, executablePath });
        seats.push({ ...seat, role });
        receipt.seats[role] = {};
        const { endpointPath, namespaceInode } = await seat.endpoint(signal).catch(error => {
          receipt.seats[role].startupFailure = { type: error.name, hint: seat.failureHint() ?? null };
          throw error;
        });
        receipt.seats[role].namespaceInode = namespaceInode;
        const proxy = await bridge(tcp(0), { path });
        proxies.push(proxy);
        const browser = await chromium.connect(`ws://${loopback}:${proxy.address().port}${endpointPath}`, { timeout: 8000 });
        browsers.push(browser);
        const witness = await initPage(browser, base, tracker.url, role, fenceComparisonNetwork);
        Object.assign(receipt.seats[role], { browserVersion: browser.version(), controls: witness.control });
        return { ...witness, role };
      }));
      const failed = settled.find(value => value.status === "rejected");
      if (failed) throw failed.reason;
      return settled.map(value => value.value);
    });
    const parentNamespace = String((await stat("/proc/self/ns/net", { bigint: true })).ino);
    const namespaces = Object.values(receipt.seats).map(seat => seat.namespaceInode);
    receipt.distinctNamespaces = new Set([parentNamespace, ...namespaces]).size === 3;
    assert.equal(receipt.distinctNamespaces, true);
    receipt.trackerAnnounces = tracker.snapshot().announces;
    assert.equal(receipt.trackerAnnounces, 2);
    signal.throwIfAborted();
    await attempt("native-datachannel", () => observe(witnesses, receipt, names));
  } catch (error) {
    if (!receipt.failures.length) receipt.failures.push({ phase: "setup", type: error.name });
  } finally {
    for (const browser of browsers) await browser.close().catch(() => receipt.failures.push({ phase: "disconnect-controller", type: "Error" }));
    for (const seat of seats) seat.stop();
    const exit = await Promise.race([Promise.all(seats.map(async seat => ({ role: seat.role, ...await seat.closed }))), delay(6000, null, { ref: false })]);
    receipt.teardown.workerExits = exit;
    receipt.teardown.workersClean = exit?.every(child => child.code === 0 && child.signal === null) ?? false;
    receipt.teardown.namespacesRemoved = 0;
    for (const name of owned.reverse()) {
      try {
        const line = (await sudo("ip", "netns", "pids", name)).trim();
        if (line) {
          const pids = line.split(/\s+/u);
          assert.ok(pids.every(pid => /^[1-9][0-9]*$/u.test(pid)));
          receipt.failures.push({ phase: "owned-browser-process-linger", type: "Error" });
          await sudo("ip", "netns", "exec", name, "python3", "-c", stopLeakedProcesses, ...pids);
        }
        await sudo("ip", "netns", "delete", name);
        receipt.teardown.namespacesRemoved++;
      } catch (error) { receipt.failures.push({ phase: "namespace-teardown", type: error.name }); }
    }
    const closed = await Promise.allSettled([...proxies.map(proxy => proxy.close()), tracker?.close(), server && closeServer(server)]);
    if (closed.some(result => result.status === "rejected")) receipt.failures.push({ phase: "close-local-fixtures", type: "Error" });
    try { if (root) await rm(root, { recursive: true, force: true }); }
    catch (error) { receipt.failures.push({ phase: "remove-socket-directory", type: error.name }); }
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
  receipt.ok = Boolean(receipt.verified && receipt.teardown.workersClean && receipt.teardown.namespacesRemoved === 2 && !receipt.failures.length);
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
  } finally {
    ws?.terminate();
    await Promise.all(proxies.map(proxy => proxy.close()));
    await tracker?.close();
    await closeServer(server);
    await rm(root, { recursive: true, force: true });
  }
  return { ok: true, scope: "host-only TCP/Unix/TCP HTTP 206 and real Novage tracker upgrade and announce" };
}

const { values } = parseArgs({ options: { chrome: { type: "string", default: "/opt/google/chrome/chrome" }, worker: { type: "string" }, "host-bridge-check": { type: "boolean" } } });
if (values.worker) {
  await worker(values.worker);
} else {
  const result = values["host-bridge-check"] ? await hostBridgeCheck() : await runSmoke(values.chrome);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
