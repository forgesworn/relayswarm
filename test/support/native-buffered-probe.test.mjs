import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCappedEnd } from './native-buffered-probe.mjs';

const target = { timeOriginMs: 1000, enteredAtMs: 200, deliveredAtMs: 500, peerBytes: 327_680 };
function evidence() {
  const readback = (start, bytes, packets, overlimits) => ({ ok: true, namespaceInode: '100',
    profile: { capBitsPerSecond: 10_000_000 }, qdiscReadStartedEpochMs: start, qdiscReadFinishedEpochMs: start + 5,
    qdiscs: [{ bytes, packets, overlimits, drops: 0, requeues: 0 }] });
  const rtc = (sent, received) => ({ supported: true, constructed: 1, active: 1, dropped: 0, gaps: 0,
    alternateWithData: false, terminalRead: { sampled: true }, observations: [
      { reason: 'sample', selection: 'expected', path: 'expected', startedAtEpochMs: 1000, endedAtEpochMs: 1003 },
      { reason: 'cutoff', selection: 'expected', path: 'expected', startedAtEpochMs: 1510, endedAtEpochMs: 1520 },
    ],
    throughTerminalRead: { expected: { sent, received } } });
  return { browserNamespaces: { donor: '100', audience: '101' }, captureErrors: [],
    before: readback(1190, 80_000, 100, 25), after: readback(1510, 425_000, 350, 175),
    paths: { donor: rtc(target.peerBytes, 2000), audience: rtc(2000, target.peerBytes) } };
}

test('checks directional RTC and qdisc witnesses independently and keeps raw traffic deltas', () => {
  const network = evidence();
  checkCappedEnd(network, target);
  assert.deepEqual(network.targetDelta, { bytes: 345_000, packets: 250, drops: 0, overlimits: 150, requeues: 0 });
});

test('rejects readbacks that fail to bracket the target or name another donor namespace', () => {
  const network = evidence();
  network.before.qdiscReadFinishedEpochMs = 1201;
  assert.throws(() => checkCappedEnd(network, target), /must precede target entry/);
  network.before.qdiscReadFinishedEpochMs = 1195;
  network.after.qdiscReadStartedEpochMs = 1499;
  assert.throws(() => checkCappedEnd(network, target), /must follow verified acceptance/);
  network.after.qdiscReadStartedEpochMs = 1510;
  network.after.namespaceInode = '102';
  assert.throws(() => checkCappedEnd(network, target), /wrong donor namespace/);
});

test('rejects an alternative audience path or missing physical donor traffic', () => {
  const network = evidence();
  network.paths.audience.observations.unshift({ reason: 'selection', selection: 'alternate' });
  assert.throws(() => checkCappedEnd(network, target), /audience: alternate RTC candidate path/);
  network.paths.audience.observations.shift();
  network.after.qdiscs[0].bytes = 400_000;
  assert.throws(() => checkCappedEnd(network, target), /must have carried/);
});

test('accepts unclassified startup intervals only outside the target window', () => {
  const network = evidence();
  const evidenceRow = { reason: 'selection', selection: 'unknown', path: 'unknown', startedAtEpochMs: 900, endedAtEpochMs: 930 };
  network.paths.donor.observations.unshift(evidenceRow);
  checkCappedEnd(network, target);
  evidenceRow.endedAtEpochMs = 1250;
  assert.throws(() => checkCappedEnd(network, target), /unclassified RTC path interval/);
});
