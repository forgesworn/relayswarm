#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { liveCadenceDisplayLaunchOptions } from "./chrome-video-cadence.mjs";

const self = fileURLToPath(import.meta.url);
const loopback = "127.0.0.1";
export const peerAddresses = { donor: "192.0.2.1", audience: "192.0.2.2" };
const run = promisify(execFile);
const tcp = port => ({ host: loopback, port });
const scope = () => mkdtemp(join(tmpdir(), "rsw-browser-"));

export async function settleCloses(operations, timeoutMs) {
  return Promise.allSettled(operations.map(async close => {
    let timer;
    try {
      return await Promise.race([Promise.resolve().then(close), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new DOMException("Fixture closure timed out", "TimeoutError")), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }));
}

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
export async function bridge(listener, target) {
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
  let closing;
  return {
    address: () => server.address(),
    close: () => closing ??= new Promise(resolve => {
      server.close(resolve);
      for (const socket of sockets) socket.destroy();
    }),
  };
}

async function worker(input) {
  const { path, routes, executablePath, browserArgs, witnessBrowserBinary, displayMode, uid } = JSON.parse(input);
  assert.equal(process.getuid(), uid, "Worker must run as the non-root runner user");
  assert.ok(uid > 0);
  const { chromium } = await import("playwright-core");
  const proxies = [];
  const parent = createInterface({ input: process.stdin });
  const parentGone = once(parent, "close");
  let browser;
  try {
    for (const { port, path } of routes) proxies.push(await bridge(tcp(port), { path }));
    browser = await chromium.launchServer({ executablePath, host: loopback, port: 0, timeout: 15_000,
      ...liveCadenceDisplayLaunchOptions(browserArgs, displayMode) });
    const endpoint = new URL(browser.wsEndpoint());
    proxies.push(await bridge({ path }, tcp(Number(endpoint.port))));
    // The private WebSocket nonce is exchanged only over the parent pipe.
    const namespaceInode = String((await stat("/proc/self/ns/net", { bigint: true })).ino);
    const ready = { endpointPath: endpoint.pathname, namespaceInode };
    if (witnessBrowserBinary) {
      const pid = browser.process().pid;
      assert.ok(Number.isSafeInteger(pid) && pid > 0, "Expected the launched Chrome process");
      const hash = createHash("sha256");
      const signal = AbortSignal.timeout(5000);
      for await (const chunk of createReadStream(`/proc/${pid}/exe`, { signal })) hash.update(chunk);
      ready.browserSha256 = hash.digest("hex");
    }
    process.stdout.write(`${JSON.stringify(ready)}\n`);
    await parentGone;
  } finally {
    parent.close();
    const closed = await settleCloses([() => browser?.close(), ...proxies.map(proxy => proxy.close)], 4500);
    const failure = closed.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
}

async function sudo(...args) {
  const result = await run("sudo", ["-n", ...args], { timeout: 5_000 });
  return result.stdout;
}

async function namespacePids(name) {
  const output = (await sudo("ip", "netns", "pids", name)).trim();
  const pids = output ? output.split(/\s+/u) : [];
  assert.ok(pids.every(pid => /^[1-9][0-9]*$/u.test(pid)));
  return pids;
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
    await sudo("ip", "-n", namespace, "addr", "add", peerAddresses[role] + "/30", "dev", "peer0");
    await sudo("ip", "-n", namespace, "link", "set", "dev", "peer0", "addrgenmode", "none");
    await sudo("ip", "-n", namespace, "link", "set", "dev", "peer0", "up");
    await sudo("ip", "-n", namespace, "link", "set", "dev", "lo", "up");
    for (const family of ["-4", "-6"]) assert.equal((await sudo("ip", family, "-n", namespace, "route", "show", "default")).trim(), "");
  }
}

function startSeat(namespace, options) {
  const uid = process.getuid(), gid = process.getgid();
  assert.ok(uid > 0 && gid > 0, "Invoke this controller without sudo as the normal runner user");
  const command = [process.execPath, self, "--worker", JSON.stringify({ ...options, uid })];
  // Create a private display and its Xauthority after setpriv clears the
  // caller's environment. The browser and Xvfb share the owned namespace.
  if (options.displayMode !== undefined) command.unshift("env", `TMPDIR=${dirname(options.path)}`, "xvfb-run", "-a",
    "--server-args=-screen 0 1600x1700x24 -nolisten tcp");
  const child = spawn("sudo", ["-n", "ip", "netns", "exec", namespace, "setpriv", "--reuid", String(uid), "--regid", String(gid),
    "--init-groups", "--reset-env", "--no-new-privs", ...command],
  { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-300); });
  child.on("error", error => { stderr = error.message; });
  child.stdin.on("error", () => {});
  // Child stderr can contain local paths or browser arguments. Keep only a
  // bounded hint about startup prerequisites in the portable receipt.
  const failureHint = () => ["Operation not permitted", "Permission denied", "No such file or directory", "Cannot find package", "Executable doesn't exist", "Failed to launch", "Xvfb failed to start", "xauth command not found"].find(value => stderr.includes(value));
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  async function endpoint(signal) {
    const ready = AbortSignal.any([signal, AbortSignal.timeout(23_000)]);
    const raw = await Promise.race([once(lines, "line", { signal: ready }).then(([line]) => line),
      closed.then(() => { throw new Error(`Browser worker exited during startup${failureHint() ? ` (${failureHint()})` : ""}`); })]);
    const { endpointPath, namespaceInode, browserSha256 } = JSON.parse(raw);
    if (options.witnessBrowserBinary) assert.match(browserSha256, /^[a-f0-9]{64}$/u);
    assert.match(endpointPath, /^\/[\w-]{16,80}$/u);
    assert.match(namespaceInode, /^[1-9][0-9]*$/u);
    return { endpointPath, namespaceInode, browserSha256 };
  }
  return { endpoint, closed, failureHint, stop: () => child.stdin.end() };
}

async function packetSnapshot(names) {
  return Object.fromEntries(await Promise.all(Object.entries(names).map(async ([role, name]) => {
    const [link] = JSON.parse(await sudo("ip", "-n", name, "-s", "-j", "link", "show", "dev", "peer0"));
    const stats = link.stats64 ?? link.stats;
    return [role, { sent: stats.tx.packets, received: stats.rx.packets }];
  })));
}

function loopbackPort(value) {
  const url = new URL(value);
  assert.ok(["http:", "ws:"].includes(url.protocol) && [loopback, "localhost"].includes(url.hostname) &&
    !url.username && !url.password && Number(url.port) > 1023, "Expected a private loopback fixture URL.");
  return Number(url.port);
}

export async function launchPeerEgressRoom({ executablePath, browserArgs, loopbackUrls, signal, witnessBrowserBinary, displayMode }) {
  assert.equal(process.platform, "linux", "Linux network namespaces are required.");
  assert.ok(process.getuid() > 0, "Run the owned browser fixture as the normal runner user.");
  assert.ok(displayMode === undefined || displayMode === "headless" || displayMode === "headed", "Expected headless or headed Chrome.");
  const ports = [...new Set(loopbackUrls.map(loopbackPort))];
  const token = randomBytes(5).toString("hex");
  const names = Object.fromEntries(Object.keys(peerAddresses).map(role => [role, `rs-browser-${token}-${role[0]}`]));
  const owned = [], hostProxies = [], controlProxies = [], seats = [], browsers = {}, namespaceInodes = {};
  const browserSha256 = {};
  const qdisc = fileURLToPath(new URL("./peer_egress_qdisc.py", import.meta.url));
  const startSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  let root, closing, donorInode;

  async function readQdisc(operation) {
    assert.ok(donorInode);
    try {
      return JSON.parse(await sudo("ip", "netns", "exec", names.donor, "python3", "-B", qdisc, operation,
        "--donor", names.donor, "--namespace-inode", donorInode));
    } catch (error) {
      let failure;
      try { ({ failure } = JSON.parse(error.stdout)); } catch {}
      if (!failure) throw error;
      throw new Error(`Peer shaper ${operation} failed (${failure})`, { cause: error });
    }
  }

  async function teardown() {
    const issues = [];
    const check = async (label, closes, timeout) => {
      for (const item of await settleCloses(closes, timeout)) {
        if (item.status === "rejected") issues.push({ phase: label, type: item.reason?.name ?? "Error" });
      }
    };
    await check("disconnect-controller", Object.values(browsers).map(browser => () => browser.close()), 2000);
    const proxies = check("close-local-bridges", [...controlProxies, ...hostProxies].map(proxy => proxy.close), 2500);
    for (const seat of seats) seat.stop();
    const waitForWorkers = () => Promise.all(seats.map(async seat => ({ role: seat.role, ...await seat.closed })));
    const workerExits = await Promise.race([waitForWorkers(), delay(6000, null, { ref: false })]);
    const workersClean = workerExits?.every(child => child.code === 0 && child.signal === null) ?? false;
    let namespacesRemoved = 0;
    for (const name of owned.toReversed()) {
      try {
        const pids = await namespacePids(name);
        if (pids.length) {
          issues.push({ phase: "owned-browser-process-linger", type: "Error" });
          await sudo("ip", "netns", "exec", name, "python3", "-c", stopLeakedProcesses, ...pids);
          await delay(250);
          assert.deepEqual(await namespacePids(name), [], "Owned processes remain after pidfd cleanup.");
        }
        await sudo("ip", "netns", "delete", name);
        namespacesRemoved++;
      } catch (error) { issues.push({ phase: "namespace-teardown", type: error.name }); }
    }
    await proxies;
    try { if (root) await rm(root, { recursive: true, force: true }); }
    catch (error) { issues.push({ phase: "remove-socket-directory", type: error.name }); }
    return { ok: workersClean && namespacesRemoved === owned.length && issues.length === 0, workersClean, workerExits, namespacesRemoved, issues };
  }

  const close = () => closing ??= teardown();
  try {
    startSignal.throwIfAborted();
    root = await scope();
    assert.ok(Buffer.byteLength(join(root, "audience.sock")) < 104, "Unix-socket path exceeds system capacity.");
    await createNetwork(names, owned, startSignal);
    donorInode = (await sudo("stat", "-Lc", "%i", `/run/netns/${names.donor}`)).trim();
    assert.match(donorInode, /^[1-9][0-9]*$/u);
    const profile = await readQdisc("apply");
    assert.equal(profile.ok, true, "Could not install the calibrated donor link cap.");
    const routes = [];
    for (const [index, port] of ports.entries()) {
      const path = join(root, `${index}.sock`);
      hostProxies.push(await bridge({ path }, tcp(port)));
      routes.push({ path, port });
    }
    const { chromium } = await import("playwright-core");
    const started = await Promise.allSettled(Object.entries(names).map(async ([role, namespace]) => {
      const path = join(root, `${role}.sock`);
      const seat = startSeat(namespace, { path, routes, executablePath, browserArgs, witnessBrowserBinary, displayMode });
      seats.push({ ...seat, role });
      const { endpointPath, namespaceInode, browserSha256: digest } = await seat.endpoint(startSignal);
      namespaceInodes[role] = namespaceInode;
      if (witnessBrowserBinary) browserSha256[role] = digest;
      const proxy = await bridge(tcp(0), { path });
      controlProxies.push(proxy);
      try {
        browsers[role] = await chromium.connect(`ws://${loopback}:${proxy.address().port}${endpointPath}`, { timeout: 8000 });
      } catch (error) { throw new Error(`${role} Chrome control failed (${error.name}).`, { cause: error }); }
    }));
    const failed = started.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    const parent = String((await stat("/proc/self/ns/net", { bigint: true })).ino);
    assert.equal(new Set([parent, ...Object.values(namespaceInodes)]).size, 3, "Expected separate Chromium network namespaces.");
    assert.equal(namespaceInodes.donor, donorInode, "The donor browser missed its calibrated interface.");
    const browserVersions = Object.fromEntries(Object.entries(browsers).map(([role, browser]) => [role, browser.version()]));
    assert.equal(new Set(Object.values(browserVersions)).size, 1, "The two seats used different Chrome builds.");
    return { browsers, browserVersions, ...(witnessBrowserBinary && { browserSha256 }), namespaceInodes, close, packetSnapshot: () => packetSnapshot(names),
      snapshot: async () => ({ qdisc: await readQdisc("readback") }) };
  } catch (error) {
    const result = await close();
    if (!result.ok) throw new Error(`${error.message} Owned Chrome fixture cleanup failed.`, { cause: error });
    throw error;
  }
}

if (process.argv[2] === "--worker" && process.argv[1] === self) await worker(process.argv[3]);
