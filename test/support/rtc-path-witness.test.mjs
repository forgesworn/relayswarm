import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { installRtcPathWitness, readRtcPathWitness } from "./rtc-path-witness.mjs";

const timeOrigin = 10_000;
const configuration = { localAddress: "192.0.2.1", remoteAddress: "192.0.2.2" };
const settled = () => new Promise(setImmediate);

class NativePeerConnection extends EventTarget {
  connectionState = "new";
  iceConnectionState = "new";
  sctp = { transport: { iceTransport: new EventTarget() } };

  constructor(options) {
    super();
    this.options = options;
  }

  getStats() { return Promise.resolve(this.stats); }
}

function fixture() {
  let elapsed = 0, poll;
  const sandbox = {
    configuration, RTCPeerConnection: NativePeerConnection, setTimeout, clearTimeout, structuredClone,
    performance: { timeOrigin, now: () => elapsed },
    setInterval(callback) { poll = callback; return 1; },
    clearInterval() { poll = undefined; },
  };
  runInNewContext(`(${installRtcPathWitness.toString()})(configuration)`, sandbox);
  const page = { evaluate: (fn, argument) => runInNewContext(`(${fn.toString()})(argument)`, { ...sandbox, argument }) };
  return {
    Constructor: sandbox.RTCPeerConnection,
    now: () => timeOrigin + elapsed,
    advance(ms) { elapsed += ms; },
    async poll() { poll(); await settled(); },
    async read(cutoff = timeOrigin + elapsed) { return JSON.parse(JSON.stringify(await readRtcPathWitness(page, cutoff))); },
  };
}

function stats(sent, received, { selected = true, remote = configuration.remoteAddress, ambiguous = false } = {}) {
  const rows = new Map([
    ["raw-transport", { type: "transport", id: "raw-transport", selectedCandidatePairId: selected ? "raw-pair" : undefined }],
    ["raw-pair", { type: "candidate-pair", state: "succeeded", nominated: true, transportId: "raw-transport",
      localCandidateId: "raw-local", remoteCandidateId: "raw-remote" }],
    ["raw-local", { type: "local-candidate", address: configuration.localAddress, candidateType: "host", protocol: "udp" }],
    ["raw-remote", { type: "remote-candidate", address: remote, candidateType: "host", protocol: "udp" }],
    ["raw-channel", { type: "data-channel", bytesSent: sent, bytesReceived: received, label: "raw-channel-label" }],
  ]);
  if (ambiguous) rows.set("second-transport", { type: "transport", id: "second-transport" });
  return rows;
}

async function connect(pc, options) {
  pc.stats = stats(0, 0, options);
  pc.connectionState = "connected";
  pc.dispatchEvent(new Event("connectionstatechange"));
  await settled();
}

test("origin-only returns an explicit no-connection witness", async () => {
  const sample = await fixture().read();
  assert.equal(sample.status, "no-connection");
  assert.equal(sample.constructed, 0);
  assert.equal(sample.terminalRead.sampled, true);
  assert.deepEqual(sample.observations, []);
});

test("the native constructor keeps its arguments and prototype, and byte attribution respects the cutoff", async () => {
  const browser = fixture();
  const options = { iceServers: [] };
  class Subclass extends browser.Constructor {}
  const peer = new Subclass(options);
  assert.ok(peer instanceof Subclass && peer instanceof NativePeerConnection);
  assert.equal(peer.options, options);
  await connect(peer);

  browser.advance(500);
  peer.stats = stats(100, 40);
  await browser.poll();
  const cutoff = browser.now();
  browser.advance(10);
  peer.stats = stats(120, 45);
  const sample = await browser.read(cutoff);
  assert.equal(sample.status, "expected");
  assert.deepEqual(sample.beforeCutoff.expected, { sent: 100, received: 40 });
  assert.deepEqual(sample.throughTerminalRead.expected, { sent: 120, received: 45 });
  assert.deepEqual(sample.observations[1].local, { matches: true, host: true, udp: true });
  assert.deepEqual(sample.observations[1].remote, { matches: true, host: true, udp: true });
  assert.equal(sample.terminalRead.startedAtEpochMs, cutoff + 10);
  assert.equal(sample.terminalRead.endedAtEpochMs, cutoff + 10);
  assert.doesNotMatch(JSON.stringify(sample), /192\.0\.2\.|raw-/u);
});

test("nominated pairs cannot stand in for a missing or ambiguous transport selection", async () => {
  for (const options of [{ selected: false }, { ambiguous: true }, { remote: "candidate.local" }]) {
    const browser = fixture(), peer = new browser.Constructor();
    await connect(peer, options);
    browser.advance(500);
    peer.stats = stats(100, 80, options);
    await browser.poll();

    const sample = await browser.read();
    assert.equal(sample.status, "unassessed");
    assert.equal(sample.unknownWithData, true);
    assert.equal(sample.alternateWithData, false);
    assert.deepEqual(sample.beforeCutoff.unknown, { sent: 100, received: 80 });
    assert.deepEqual(sample.beforeCutoff.expected, { sent: 0, received: 0 });
  }
});

test("a native path change makes the crossing interval unknown and subsequent alternate data visible", async () => {
  const browser = fixture(), peer = new browser.Constructor();
  await connect(peer);
  const options = { remote: "198.51.100.8" };
  browser.advance(250);
  peer.stats = stats(60, 30, options);
  peer.sctp.transport.iceTransport.dispatchEvent(new Event("selectedcandidatepairchange"));
  await settled();
  browser.advance(500);
  peer.stats = stats(100, 50, options);
  await browser.poll();

  const sample = await browser.read();
  assert.equal(sample.status, "unassessed");
  assert.equal(sample.alternateWithData, true);
  assert.equal(sample.unknownWithData, true);
  assert.deepEqual(sample.beforeCutoff.unknown, { sent: 60, received: 30 });
  assert.deepEqual(sample.beforeCutoff.alternate, { sent: 40, received: 20 });
  assert.doesNotMatch(JSON.stringify(sample), /198\.51\.100\.8/u);
});

test("bounded observer overflow invalidates the path witness", async () => {
  const browser = fixture();
  for (let index = 0; index < 65; index++) new browser.Constructor();
  const sample = await browser.read();
  assert.equal(sample.status, "unassessed");
  assert.equal(sample.constructed, 65);
  assert.equal(sample.limit.connections, 64);
  assert.equal(sample.dropped, 1);
});

test("terminal data from a connection that closed between periodic reads remains unknown", async () => {
  const browser = fixture(), peer = new browser.Constructor();
  peer.connectionState = "closed";
  peer.stats = stats(120, 30);

  const sample = await browser.read();
  assert.equal(sample.status, "unassessed");
  assert.equal(sample.unknownWithData, true);
  assert.deepEqual(sample.throughTerminalRead.unknown, { sent: 120, received: 30 });
});
