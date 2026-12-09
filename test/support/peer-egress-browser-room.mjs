#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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
      await Promise.race([Promise.resolve().then(close), new Promise((_, reject) => {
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
  const { path, routes, executablePath, browserArgs, uid } = JSON.parse(input);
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
      args: browserArgs });
    const endpoint = new URL(browser.wsEndpoint());
    proxies.push(await bridge({ path }, tcp(Number(endpoint.port))));
    // The private WebSocket nonce is exchanged only over the parent pipe.
    const namespaceInode = String((await stat("/proc/self/ns/net", { bigint: true })).ino);
    process.stdout.write(`${JSON.stringify({ endpointPath: endpoint.pathname, namespaceInode })}\n`);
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

function namespaceCommand(namespace, executable, args) {
  const uid = process.getuid(), gid = process.getgid();
  assert.ok(uid > 0 && gid > 0, "Invoke this controller without sudo as the normal runner user");
  return { file: "sudo", args: ["-n", "ip", "netns", "exec", namespace, "setpriv", "--reuid", String(uid), "--regid", String(gid),
    "--init-groups", "--reset-env", "--no-new-privs", executable, ...args] };
}

function startSeat(namespace, options) {
  const command = namespaceCommand(namespace, process.execPath, [self, "--worker", JSON.stringify({ ...options, uid: process.getuid() })]);
  const child = spawn(command.file, command.args, { stdio: ["pipe", "pipe", "pipe"] });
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

export async function launchPeerEgressRoom({ executablePath, browserArgs, loopbackUrls, signal, symmetricDelay = false }) {
  assert.equal(process.platform, "linux", "Linux network namespaces are required.");
  assert.ok(process.getuid() > 0, "Run the owned browser fixture as the normal runner user.");
  const ports = [...new Set(loopbackUrls.map(loopbackPort))];
  const token = randomBytes(5).toString("hex");
  const names = Object.fromEntries(Object.keys(peerAddresses).map(role => [role, `rs-browser-${token}-${role[0]}`]));
  const owned = [], hostProxies = [], controlProxies = [], seats = [], browsers = {}, namespaceInodes = {};
  const qdisc = fileURLToPath(new URL("./peer_egress_qdisc.py", import.meta.url));
  const netem = fileURLToPath(new URL("./peer_link_delay.py", import.meta.url));
  const startSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const delayInodes = {};
  let root, closing, donorInode, delayWork = Promise.resolve();

  async function namespaceInode(name) {
    const inode = (await sudo("stat", "-Lc", "%i", `/run/netns/${name}`)).trim();
    assert.match(inode, /^[1-9][0-9]*$/u);
    return inode;
  }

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

  async function readDelayLinks(operation, ms) {
    const results = await Promise.allSettled(Object.entries(names).map(async ([role, name]) => {
      const args = ["ip", "netns", "exec", name, "python3", "-B", netem, operation, name, delayInodes[role]];
      if (ms !== undefined) args.push(String(ms));
      return [role, JSON.parse(await sudo(...args))];
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    const profile = Object.fromEntries(results.map(result => result.value));
    assert.equal(profile.donor.delayMs, profile.audience.delayMs, "The two fixture links used different delays.");
    if (ms !== undefined) assert.equal(profile.donor.delayMs, ms, "The fixture link delay did not match the requested setting.");
    return profile;
  }

  function takeDelaySlot(operation) {
    assert.ok(!closing, "The delay fixture is closing.");
    const pending = delayWork.then(() => {
      signal.throwIfAborted();
      return operation();
    });
    delayWork = pending.catch(() => {});
    return pending;
  }

  async function udpRoundTrips() {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
    const listener = namespaceCommand(names.audience, "python3", ["-B", netem, "udp-echo"]);
    const child = spawn(listener.file, listener.args, { stdio: ["ignore", "pipe", "ignore"], signal: budget });
    const lines = createInterface({ input: child.stdout });
    const exited = new Promise(resolve => {
      child.once("error", () => {});
      child.once("close", resolve);
    });
    try {
      const port = Number(await Promise.race([
        once(lines, "line", { signal: budget }).then(([line]) => line),
        exited.then(() => { throw new Error("The audience UDP echo exited before binding."); }),
      ]));
      assert.ok(Number.isInteger(port) && port > 1023 && port <= 65535, "Invalid fixture UDP echo port.");
      const probe = namespaceCommand(names.donor, "python3", ["-B", netem, "udp-probe", String(port)]);
      const { stdout } = await run(probe.file, probe.args, { signal: budget, timeout: 6000 });
      const values = JSON.parse(stdout);
      assert.ok(Array.isArray(values) && values.length === 3 && values.every(value => Number.isFinite(value) && value > 0),
        "Invalid fixture UDP round-trip measurements.");
      assert.equal(await exited, 0, "The UDP echo did not finish cleanly.");
      return values;
    } finally {
      lines.close();
      // The echo has its own socket timeout, including when no donor starts.
      await exited;
    }
  }

  function donorCommand(executable, args = []) {
    assert.ok(!closing, "The delay fixture is closing.");
    assert.ok(typeof executable === "string" && executable && !executable.startsWith("-") &&
      Array.isArray(args) && args.every(arg => typeof arg === "string"), "Expected a fixture executable and arguments.");
    return namespaceCommand(names.donor, executable, args);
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

  const close = () => closing ??= symmetricDelay ? delayWork.then(teardown) : teardown();
  try {
    startSignal.throwIfAborted();
    root = await scope();
    assert.ok(Buffer.byteLength(join(root, "audience.sock")) < 104, "Unix-socket path exceeds system capacity.");
    await createNetwork(names, owned, startSignal);
    donorInode = await namespaceInode(names.donor);
    if (symmetricDelay) {
      delayInodes.donor = donorInode;
      delayInodes.audience = await namespaceInode(names.audience);
      await readDelayLinks("apply", 0);
    } else {
      const profile = await readQdisc("apply");
      assert.equal(profile.ok, true, "Could not install the calibrated donor link cap.");
    }
    const routes = [];
    for (const [index, port] of ports.entries()) {
      const path = join(root, `${index}.sock`);
      hostProxies.push(await bridge({ path }, tcp(port)));
      routes.push({ path, port });
    }
    const { chromium } = await import("playwright-core");
    const started = await Promise.allSettled(Object.entries(names).map(async ([role, namespace]) => {
      const path = join(root, `${role}.sock`);
      const seat = startSeat(namespace, { path, routes, executablePath, browserArgs });
      seats.push({ ...seat, role });
      const { endpointPath, namespaceInode } = await seat.endpoint(startSignal);
      namespaceInodes[role] = namespaceInode;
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
    if (symmetricDelay) assert.equal(namespaceInodes.audience, delayInodes.audience, "The audience browser missed its delayed interface.");
    const browserVersions = Object.fromEntries(Object.entries(browsers).map(([role, browser]) => [role, browser.version()]));
    assert.equal(new Set(Object.values(browserVersions)).size, 1, "The two seats used different Chrome builds.");
    return { browsers, browserVersions, namespaceInodes, close, packetSnapshot: () => packetSnapshot(names),
      ...(symmetricDelay ? {
        setDelay(ms) {
          assert.ok(ms === 0 || ms === 12, "Expected 0 or 12 ms of fixture link delay.");
          return takeDelaySlot(() => readDelayLinks("change", ms));
        },
        delaySnapshot: () => takeDelaySlot(() => readDelayLinks("readback")),
        udpRoundTrips: () => takeDelaySlot(udpRoundTrips),
        donorCommand,
      } : { snapshot: async () => ({ qdisc: await readQdisc("readback") }) }) };
  } catch (error) {
    const result = await close();
    if (!result.ok) throw new Error(`${error.message} Owned Chrome fixture cleanup failed.`, { cause: error });
    throw error;
  }
}

if (process.argv[2] === "--worker" && process.argv[1] === self) await worker(process.argv[3]);
