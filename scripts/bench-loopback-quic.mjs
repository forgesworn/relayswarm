import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

async function bounded(operation, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " exceeded its watchdog")), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function openHelper(executablePath, args, name) {
  const child = spawn(executablePath, args, { stdio: ["pipe", "pipe", "pipe"] });
  let diagnostics = "";
  let spawnError;
  let closing;
  child.on("error", error => { spawnError = error; });
  child.stdin.on("error", () => {}); // Early exit is reported on the response path.
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
  const exited = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  async function read(timeoutMs, label) {
    const line = await bounded(lines.next(), timeoutMs, label);
    if (line.done) {
      const { code, signal } = await bounded(exited, 1_000, name + " helper exit");
      throw new Error(name + " helper exited before " + label + " (" + (signal ?? code) + "). " +
        (spawnError?.message ?? diagnostics.trim()));
    }
    return JSON.parse(line.value);
  }

  function close() {
    return closing ??= (async () => {
      child.stdin.end();
      try {
        const { code, signal } = await bounded(exited, 3_000, name + " helper shutdown");
        assert.equal(code, 0, name + " helper shut down with " + (signal ?? code) + ". " + diagnostics.trim());
      } catch (error) {
        child.kill("SIGKILL");
        await bounded(exited, 1_000, name + " helper forced exit");
        throw error;
      }
    })();
  }

  return { pid: child.pid, read, close, write: record => child.stdin.write(JSON.stringify(record) + "\n") };
}

// Process startup and JSON IPC are excluded from the native measurements.
export async function openQuicObjectBenchmark(executablePath) {
  const { read, close, write } = openHelper(executablePath, [], "QUIC");
  try {
    const { version, goVersion } = await read(5_000, "startup");
    assert.equal(version, "v0.66.0", "Use the pinned RelaySwarm QUIC helper.");
    assert.match(goVersion, /^go\d+\.\d+(\.\d+)?$/u, "QUIC helper must report its Go version.");
    return { version, goVersion, close, async sample(bytesLength, sha256, deadlineMs) {
      write({ bytesLength, sha256, deadlineMs });
      const sample = await read(deadlineMs + 15_000, "object sample");
      assert(Number.isFinite(sample.readyMs) && sample.readyMs >= 0);
      assert(Number.isFinite(sample.requestMs) && sample.requestMs >= 0);
      assert.equal(typeof sample.deadlineMet, "boolean");
      return sample;
    } };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

export async function openWebTransportObjectBenchmark(executablePath, origin,
  { originComparison = false, peerSeat = false, donorCommand, reuse = false } = {}) {
  assert(!(originComparison && peerSeat), "The WebTransport donor seat excludes the HTTP/2 origin comparison.");
  assert.equal(typeof reuse, "boolean", "WebTransport reuse is an explicit boolean option.");
  assert(!reuse || peerSeat === true, "WebTransport reuse requires the explicit donor seat mode.");
  assert(!peerSeat || typeof donorCommand === "function", "The WebTransport donor seat requires its owned namespace command.");
  let file = executablePath;
  let args = originComparison ? ["--origin-comparison", origin] : [origin];
  if (peerSeat) {
    const peerArgs = reuse ? ["--peer-seat", "--reuse", origin] : ["--peer-seat", origin];
    ({ file, args } = donorCommand(executablePath, peerArgs));
    assert(typeof file === "string" && file.length > 0 && Array.isArray(args) && args.every(value => typeof value === "string"),
      "Expected a file and arguments for the WebTransport donor namespace command.");
  }
  const { pid, read, close } = openHelper(file, args, "WebTransport");
  try {
    const { url, certSha256, goVersion, webTransportVersion, quicGoVersion, httpsUrl, certSpkiSha256,
      maxReusedRequests } = await read(5_000, "startup");
    assert.match(url, peerSeat ? /^https:\/\/192\.0\.2\.1:\d{1,5}\/object$/u : /^https:\/\/127\.0\.0\.1:\d{1,5}\/object$/u,
      "Expected the WebTransport endpoint on the selected fixture address.");
    assert(Number(new URL(url).port) > 0, "Expected an explicit nonzero WebTransport port.");
    assert.match(certSha256, /^[a-f0-9]{64}$/u, "Expected the leaf certificate's SHA-256.");
    assert.match(goVersion, /^go\d+\.\d+(\.\d+)?$/u, "WebTransport helper must report its Go version.");
    assert.equal(webTransportVersion, "v0.13.0", "Use the pinned RelaySwarm WebTransport helper.");
    assert.equal(quicGoVersion, "v0.66.0", "Use the pinned quic-go version for the WebTransport helper.");
    if (peerSeat) assert(httpsUrl === undefined && certSpkiSha256 === undefined, "The WebTransport donor seat must serve QUIC only.");
    assert.equal(maxReusedRequests, reuse ? 6 : undefined, "Expected the requested WebTransport session limit.");
    if (originComparison) {
      assert.match(httpsUrl, /^https:\/\/127\.0\.0\.1:\d{1,5}\/object$/u, "Expected a loopback HTTPS endpoint.");
      assert(Number(new URL(httpsUrl).port) > 0, "Expected an explicit nonzero HTTPS port.");
      assert.match(certSpkiSha256, /^[A-Za-z0-9+/]{43}=$/u, "Expected a single base64 SHA-256 SPKI pin.");
      return { endpoint: { url, certSha256, httpsUrl, certSpkiSha256 }, goVersion, webTransportVersion, quicGoVersion, close, pid };
    }
    return { endpoint: { url, certSha256 }, goVersion, webTransportVersion, quicGoVersion, close,
      ...(reuse ? { maxReusedRequests } : {}) };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
