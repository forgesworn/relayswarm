import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const fields = ["bytes", "packets", "drops", "overlimits"];
const fixtureAddresses = new Set(["127.0.0.1", "192.0.2.1"]);

function readJson(command, args) {
  return JSON.parse(execFileSync(command, args, { encoding: "utf8", timeout: 2_000 }));
}

export function readNetem() {
  const rows = readJson("tc", ["-j", "-s", "qdisc", "show", "dev", "lo"]);
  const roots = rows.filter(row => row.root);
  const [root] = roots;
  assert(roots.length === 1 && root.kind === "netem" && root.handle === "1:",
    "Expected the owned netem root qdisc (1:) on lo");
  return Object.fromEntries(fields.map(field => {
    assert(Number.isSafeInteger(root[field]) && root[field] >= 0, "Missing netem counter: " + field);
    return [field, root[field]];
  }));
}

export function netemDelta(before, after, verifiedBytes) {
  const delta = Object.fromEntries(fields.map(field => {
    assert(after[field] >= before[field], "Netem counter decreased: " + field);
    return [field, after[field] - before[field]];
  }));
  assert(delta.packets > 0 && delta.bytes >= Math.max(1, verifiedBytes), "Netem did not account for the sampled transfer");
  assert.equal(delta.drops, 0, "Unexpected packet loss in the fixed-delay control");
  return delta;
}

function requireLoopbackRoute(source, destination) {
  assert(fixtureAddresses.has(source) && fixtureAddresses.has(destination), "Address outside the isolated fixture");
  const rows = readJson("ip", ["-j", "route", "get", destination, "from", source]);
  const [route] = rows;
  assert(rows.length === 1 && route.type === "local" && route.dev === "lo",
    "Expected a local route over dev lo for " + source + " to " + destination);
  return { source, destination, device: route.dev, type: route.type };
}

export function transportRoute(arm, sample, endpoint) {
  if (arm === "chromeWebTransport") {
    const url = new URL(endpoint.url);
    assert.equal(url.hostname, "127.0.0.1", "Expected the fixture Go UDP server");
    // The existing benchmark also rejects a deliberately incorrect certificate pin.
    return { serverPort: Number(url.port), routes: [requireLoopbackRoute(url.hostname, url.hostname)] };
  }
  assert(["chromeWebRtc", "chromeEarlierRefill", "chromeRawDataChannel"].includes(arm), "Unexpected loopback transport arm");
  assert.equal(sample.selectedHostUdp?.length, 2, "Missing selected WebRTC host endpoints");
  const [donor, receiver] = sample.selectedHostUdp;
  assert.deepEqual(donor.local, receiver.remote, "WebRTC endpoints are not reciprocal");
  assert.deepEqual(donor.remote, receiver.local, "WebRTC endpoints are not reciprocal");
  return { routes: [requireLoopbackRoute(donor.local.address, donor.remote.address),
    requireLoopbackRoute(receiver.local.address, receiver.remote.address)] };
}
