// Loaded only by the encoder-free origin benchmark on its private fixture origin.
let mode, endpoint, transport, connection;

function assert(condition, detail) {
  if (!condition) throw new Error(detail);
}

function fetchObject(size, signal) {
  return fetch(endpoint.httpsUrl + "?size=" + size, {
    mode: "cors", credentials: "omit", redirect: "error", cache: "no-store", signal,
  });
}

async function checkHttp2(response) {
  let timing = performance.getEntriesByName(response.url, "resource").at(-1);
  if (!timing) {
    // Delivery of the resource entry can lag the body's EOF and digest.
    // This witness check runs after the recorded completion timestamp.
    timing = await new Promise((resolve, reject) => {
      const observer = new PerformanceObserver(list => {
        const entry = list.getEntriesByName(response.url, "resource").at(-1);
        if (!entry) return;
        clearTimeout(timeout);
        observer.disconnect();
        resolve(entry);
      });
      const timeout = setTimeout(() => {
        observer.disconnect();
        reject(new Error("Chrome did not publish resource timing for HTTP/2"));
      }, 1_000);
      observer.observe({ type: "resource", buffered: true });
    });
  }
  assert(timing.nextHopProtocol === "h2" && timing.transferSize > 0,
    `Chrome HTTP/2 witness reported protocol ${timing.nextHopProtocol} with ${timing.transferSize} transferred bytes`);
}

async function setup(options) {
  ({ mode, endpoint } = options);
  if (mode === "http2") {
    const response = await fetchObject(0, AbortSignal.timeout(5_000));
    assert(response.ok && (await response.arrayBuffer()).byteLength === 0, "HTTP/2 warmup failed");
    connection = response.headers.get("X-Fixture-Connection");
    assert(/^[1-9]\d*$/u.test(connection), "HTTP/2 connection identity missing");
    await checkHttp2(response);
    return connection;
  }

  const sha256 = Uint8Array.from(endpoint.certSha256.match(/../gu), byte => Number.parseInt(byte, 16));
  transport = new WebTransport(endpoint.url, { allowPooling: false,
    serverCertificateHashes: [{ algorithm: "sha-256", value: sha256 }] });
  transport.closed.catch(() => {});
  await transport.ready;
  return null;
}

async function open(size, signal) {
  if (mode === "http2") {
    const response = await fetchObject(size, signal);
    assert(response.ok && response.headers.get("X-Fixture-Connection") === connection,
      "HTTP/2 did not reuse the warmed connection");
    return { response, reader: response.body.getReader() };
  }

  const { readable, writable } = await transport.createBidirectionalStream();
  const reader = readable.getReader();
  const writer = writable.getWriter();
  const cancel = () => {
    void writer.abort().catch(() => {});
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const request = new Uint8Array(4);
  new DataView(request.buffer).setUint32(0, size);
  await writer.write(request);
  await writer.close();
  return { reader };
}

async function sample({ size, sha256, at, deadlineMs }) {
  const target = at - performance.timeOrigin;
  await new Promise(resolve => setTimeout(resolve, Math.max(0, target - performance.now())));
  const launchOffsetMs = performance.now() - target;
  if (launchOffsetMs >= deadlineMs) return { launchOffsetMs, receivedBytes: 0, verifiedBytes: 0, completionMs: null };
  performance.clearResourceTimings();
  const controller = new AbortController();
  let receivedBytes = 0;
  let bodyComplete = false;
  const timer = setTimeout(() => { if (!bodyComplete) controller.abort(); }, Math.max(0, deadlineMs - launchOffsetMs));
  try {
    const { response, reader } = await open(size, controller.signal);
    const body = new Uint8Array(size);
    for (;;) {
      const { done, value } = await reader.read();
      if (controller.signal.aborted) return { launchOffsetMs, receivedBytes, verifiedBytes: 0, completionMs: null };
      if (done) break;
      assert(receivedBytes + value.byteLength <= size, "Origin response exceeded the expected fixture size");
      body.set(value, receivedBytes);
      receivedBytes += value.byteLength;
    }
    assert(receivedBytes === size, "Origin response ended before the expected fixture size");
    bodyComplete = true;
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
    assert([...hash].map(byte => byte.toString(16).padStart(2, "0")).join("") === sha256,
      "Origin object does not match the independent SHA-256");
    const completionMs = performance.now() - target;
    if (response) await checkHttp2(response);
    return { launchOffsetMs, receivedBytes, verifiedBytes: completionMs <= deadlineMs ? size : 0, completionMs };
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    return { launchOffsetMs, receivedBytes, verifiedBytes: 0, completionMs: null };
  } finally {
    clearTimeout(timer);
  }
}

function close() {
  transport?.close();
  return transport?.closed;
}

window.originBenchmark = { setup, sample, close };
