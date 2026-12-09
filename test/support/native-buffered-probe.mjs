import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const NATIVE_READINESS_POLL_MS = 1000;

async function observeTargetOrigin(context, page, base) {
  const cdp = await context.newCDPSession(page), requests = new Map();
  const target = `${base}/media/segment-5.m4s?role=receiver`;
  cdp.on('Network.requestWillBeSent', event => {
    if (event.request.url === target) requests.set(event.requestId, {
      issuedAtEpochMs: event.wallTime * 1000, range: event.request.headers.Range ?? event.request.headers.range ?? null,
      bytes: 0, finished: false, failed: false,
    });
  });
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    const row = requests.get(requestId);
    if (!row) return;
    const header = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-range');
    Object.assign(row, { status: response.status, contentRange: header?.[1] ?? null, fromDiskCache: response.fromDiskCache });
  });
  cdp.on('Network.dataReceived', ({ requestId, dataLength }) => {
    const row = requests.get(requestId);
    if (row) row.bytes += dataLength;
  });
  cdp.on('Network.loadingFinished', ({ requestId }) => { const row = requests.get(requestId); if (row) row.finished = true; });
  cdp.on('Network.loadingFailed', ({ requestId }) => { const row = requests.get(requestId); if (row) row.failed = true; });
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  return () => [...requests.values()];
}

const assertObject = (observed, expected) => {
  assert.equal(observed.size, expected.size);
  assert.equal(observed.sha256, expected.sha256);
  assert.deepEqual(observed.callbacks, { success: 1, error: 0, abort: 0 });
};

const assertNative = native => {
  assert.deepEqual([native.connections, native.open, native.peerDetails], [1, 1, 1]);
  assert.deepEqual(native.path, { state: 'succeeded', nominated: true, local: 'host', remote: 'host', protocol: 'udp', remoteProtocol: 'udp' });
};

async function observeNominatedNativePath(pages, readiness) {
  const startedAt = performance.now();
  const deadline = startedAt + NATIVE_READINESS_POLL_MS;
  let snapshots;
  do {
    snapshots = await Promise.all(pages.map(page => page.evaluate(() => window.fixture.nativeProbe())));
    readiness.polls++;
    readiness.elapsedMs = performance.now() - startedAt;
    readiness.last = snapshots;
    if (snapshots.every(row => row.path?.nominated === true)) break;
    if (performance.now() >= deadline) break;
    await delay(Math.min(50, Math.max(0, deadline - performance.now())));
  } while (performance.now() < deadline);
  assert(readiness.elapsedMs <= NATIVE_READINESS_POLL_MS, 'selected-pair witness exceeded the pre-demand readiness bound');
  snapshots.forEach(assertNative);
  return snapshots;
}

export async function runNativeBufferedProbe({ browser, base, descriptors, probePairs, requests, saveReceipt, wasmSha256, bundleSha256, openRoom }) {
  const receipt = { version: 1, ok: false, complete: false, browserVersion: browser.version(), wasmSha256, bundleSha256,
    profile: { probePairs, initialPieces: [1, 2], stockTailPieces: 4, controlUsesOriginalEstimates: true,
      nativeReadinessPollMs: NATIVE_READINESS_POLL_MS,
      receiverOriginChunkBytes: 65_536, receiverOriginChunkIntervalMs: 94,
      uploaderTokenRateBytesPerSecond: 1_250_000, uploaderTokenBurstBytes: 2_500_000, nativeLinkShaped: false,
      firstSourceSetupMs: 25, receiverFirstByteMs: 3300, receiverPeerCapMs: 2500, receiverParentMs: 10000,
      syntheticBufferSeconds: 10, dataChannel: 'native direct UDP host candidates', media: 'opaque synthetic signed objects' },
    objects: descriptors.map(({ sha256, size, pieceSize }) => ({ sha256, size, pieceSize })), attempts: [], comparisons: [] };
  const object = descriptors[4], pieceSize = object.pieceSize, pieceCount = Math.ceil(object.size / pieceSize);
  for (let pair = 1; pair <= probePairs; pair++) {
    const trials = [];
    for (const count of pair % 2 ? [1, 2] : [2, 1]) {
      const arm = `${pair}-${count}`, attempt = { arm, pair, count, ok: false, phase: 'startup', warmed: [], calibration: [], pageErrors: [] };
      receipt.attempts.push(attempt); trials.push(attempt);
      const keys = openRoom(arm), contexts = [], pages = [];
      let snapshot, guard;
      try {
        for (let index = 0; index < 2; index++) {
          const context = await browser.newContext({ permissions: ['microphone'] }); contexts.push(context);
          const page = await context.newPage(); pages.push(page);
          page.on('pageerror', error => attempt.pageErrors.push(error.message));
        }
        const [holder, receiver] = pages;
        snapshot = await observeTargetOrigin(contexts[1], receiver, base);
        await Promise.race([(async () => {
          await Promise.all(pages.map(page => page.goto(base)));
          await Promise.all(pages.map(page => page.waitForFunction(() => !!window.fixture)));
          await holder.evaluate(() => window.fixture.start('holder'));
          attempt.phase = 'holder-warm';
          for (const sn of [2, 3, 4, 5]) {
            const warm = await holder.evaluate(value => window.fixture.load(value), sn);
            attempt.warmed.push(warm);
            assertObject(warm, descriptors[sn - 1]);
            assert.equal(warm.peerBytes, 0);
            assert.equal(warm.origin.length, 1);
            assert.equal(warm.origin[0].status, 200);
            assert.equal(warm.origin[0].bytes, warm.size);
          }
          attempt.phase = 'native-readiness';
          await receiver.evaluate(value => window.fixture.start('receiver', value), count);
          await receiver.waitForFunction(value => window.fixture.ready(value), keys, { timeout: 15_000 });
          attempt.readiness = await receiver.evaluate(value => window.fixture.readiness(value), keys);
          attempt.nativeReadiness = { polls: 0 };
          attempt.nativeBefore = await observeNominatedNativePath(pages, attempt.nativeReadiness);
          attempt.phase = 'calibration';
          const source = await receiver.evaluate(() => window.fixture.load(1));
          attempt.originCalibration = source;
          assertObject(source, descriptors[0]);
          assert.deepEqual([source.peerBytes, source.origin.length, source.origin[0].status, source.origin[0].bytes], [0, 1, 200, object.size]);
          const wholeMs = source.origin[0].completedAtMs - source.origin[0].invokedAtMs;
          assert(wholeMs >= 2000 && wholeMs <= 2700, 'receiver has measured an actually slow origin on this rendition');
          for (const sn of [2, 3, 4]) {
            const sample = await receiver.evaluate(value => window.fixture.load(value), sn);
            attempt.calibration.push(sample);
            assertObject(sample, descriptors[sn - 1]);
            assert.deepEqual([sample.connected, sample.wasmLinks, sample.peerBytes, sample.nativeRxBytes, sample.origin.length], [1, 1, pieceSize, pieceSize, 0]);
            assert.deepEqual(sample.hook, [{ bytes: pieceSize, connection: 0, native: true }]);
            assert.equal(sample.requestRows.length, 1);
            const row = sample.requestRows[0], flowMs = row.elapsedMs - row.firstByteMs;
            sample.verifiedFlowMs = flowMs;
            assert(row.outcome === 'payload' && row.receivedBytes === pieceSize && Number.isFinite(row.firstByteMs) &&
              row.firstByteMs >= 0 && flowMs >= 0 && flowMs < 300, 'actual signed peer payload must stay below the stock flow floor');
          }
          const records = attempt.calibration.flatMap(sample => sample.requestRows);
          assert(records.every(row => row.id === records[0].id && row.holder === records[0].holder && row.level === 0));
          assert(attempt.calibration.at(-1).deliveredAtMs - attempt.calibration[0].enteredAtMs < 1000);
          await receiver.evaluate(value => window.fixture.armProbe(value), { wholeMs, records, pieceSize, size: object.size });
          attempt.nativeAtDemand = await holder.evaluate(() => window.fixture.nativeProbe());
          assertNative(attempt.nativeAtDemand);
          attempt.phase = 'target';
          attempt.atDemand = await receiver.evaluate(value => window.fixture.readiness(value), keys.slice(-1));
          assert(attempt.atDemand.ready, 'exact target HAVE and framing 2 are on the native accepted connection before demand');
          const target = await receiver.evaluate(() => window.fixture.load(5));
          attempt.target = target;
          attempt.nativeAfter = await Promise.all(pages.map(page => page.evaluate(() => window.fixture.nativeProbe())));
          attempt.nativeAfter.forEach(assertNative);
          attempt.http = snapshot();
          const serverRows = requests.filter(row => row.arm === arm && row.role === 'receiver' && row.path === '/media/segment-5.m4s');
          attempt.serverHttp = serverRows.map(({ timer, ...row }) => row);
          attempt.phase = 'gates';
          assertObject(target, object);
          assert.equal(target.model.decision, 'useful-unknown');
          assert.equal(target.model.rateBytesPerSecond, null);
          assert.equal(target.probeEvidence.selected, count, 'the exact useful-unknown fit guard must pass in both modes');
          assert.equal(target.probeEvidence.overrideApplied, count === 2, 'only the two-piece candidate supplies a fixture override');
          assert.equal(target.traceDropped, 0);
          const entry = target.trace.find(row => row.k === 'mixedScope' && row.reason === 'entry');
          const start = target.trace.find(row => row.k === 'xfer' && row.op === 'start');
          const end = target.trace.find(row => row.k === 'mixedScope' && row.reason === 'peer-result-delivered');
          assert(entry && start?.exclusiveOrigin && start.probePeers?.length === 1 && end);
          assert.deepEqual(start.out.c.find(row => row.t === 'request')?.p, [0, count]);
          const ownership = [[0, count], [pieceCount - 4, pieceCount]];
          assert.deepEqual(target.wants.map(want => want.range), ownership);
          const expectedPeer = (count + 4) * pieceSize;
          assert.deepEqual([target.wasmLinks, target.peerBytes, target.nativeRxBytes, attempt.nativeAfter[0].sent - attempt.nativeAtDemand.sent,
            target.hook.reduce((sum, row) => sum + row.bytes, 0)], [1, expectedPeer, expectedPeer, expectedPeer, expectedPeer]);
          assert(target.hook.every(row => row.native && row.connection === 0));
          assert.deepEqual([target.origin.length, attempt.http.length, serverRows.length], [1, 1, 1]);
          const first = target.origin[0], physical = attempt.http[0], server = serverRows[0];
          const from = count * pieceSize, to = (pieceCount - 4) * pieceSize;
          const contentRange = `bytes ${from}-${to - 1}/${object.size}`, range = `bytes=${from}-${to - 1}`;
          assert.deepEqual(first.range, [from, to]);
          assert.equal(physical.range, range);
          assert.equal(server.range, range);
          assert([first, physical, server].every(row => row.status === 206 && row.contentRange === contentRange));
          assert(physical.finished && !physical.failed && !physical.fromDiskCache && server.finished);
          assert.deepEqual([first.bytes, physical.bytes, server.written], [to - from, to - from, to - from]);
          assert.equal(physical.bytes + expectedPeer, object.size);
          attempt.timing = { firstLoaderInvokeMs: first.invokedAtMs - target.enteredAtMs,
            firstNativeWantMs: target.wants[0].at - target.enteredAtMs, firstOriginBodyMs: first.firstBodyAtMs - target.enteredAtMs,
            physicalOriginIssueMs: physical.issuedAtEpochMs - target.timeOriginMs - target.enteredAtMs,
            deliveredMs: target.deliveredAtMs - target.enteredAtMs, firstDeadlineMs: entry.ms + entry.firstByteRemainingMs,
            mixedEndMs: entry.ms + entry.mixedRemainingMs, originalRecoveryDeadlineMs: entry.ms + entry.recoveryRemainingMs };
          assert(attempt.timing.firstLoaderInvokeMs < 25 && attempt.timing.firstLoaderInvokeMs <= attempt.timing.firstNativeWantMs);
          assert(attempt.timing.firstOriginBodyMs < attempt.timing.firstDeadlineMs);
          assert(attempt.timing.deliveredMs < attempt.timing.mixedEndMs && end.recoveryRemainingMs > 0);
          assert.deepEqual(attempt.pageErrors, []);
          attempt.phase = 'shutdown';
          const stopped = await Promise.all(pages.map(page => page.evaluate(() => window.fixture.stop())));
          assert(stopped.every(states => states.length === 1 && states[0] === 'closed'));
          attempt.ok = true;
        })(), new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('Probe arm exceeded 30 seconds')), 30_000); })]);
      } catch (error) {
        attempt.error = { name: error.name, message: error.message };
      } finally {
        clearTimeout(guard);
        attempt.http ??= snapshot?.() ?? [];
        attempt.serverHttp ??= requests.filter(row => row.arm === arm && row.role === 'receiver' && row.path.endsWith('-5.m4s'))
          .map(({ timer, ...row }) => row);
        const closed = await Promise.allSettled(contexts.map(context => context.close()));
        attempt.contextCloseFailures = closed.filter(row => row.status === 'rejected').map(row => String(row.reason));
        if (attempt.contextCloseFailures.length) attempt.ok = false;
        await saveReceipt(receipt);
      }
    }
    const control = trials.find(row => row.count === 1), candidate = trials.find(row => row.count === 2);
    const httpSavingsBytes = control.ok && candidate.ok ? control.http[0].bytes - candidate.http[0].bytes : null;
    const peerAddedBytes = control.ok && candidate.ok ? candidate.target.peerBytes - control.target.peerBytes : null;
    receipt.comparisons.push({ pair, order: trials.map(row => row.count), httpSavingsBytes, peerAddedBytes,
      ok: httpSavingsBytes === pieceSize && peerAddedBytes === pieceSize });
  }
  receipt.complete = true;
  receipt.ok = receipt.comparisons.length === probePairs && receipt.comparisons.every(row => row.ok);
  return receipt;
}
