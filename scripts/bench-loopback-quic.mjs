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

  return { read, close, write: record => child.stdin.write(JSON.stringify(record) + "\n") };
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

export async function openWebTransportObjectBenchmark(executablePath, origin) {
  const { read, close } = openHelper(executablePath, [origin], "WebTransport");
  try {
    const { url, certSha256, goVersion, webTransportVersion, quicGoVersion } = await read(5_000, "startup");
    assert.match(url, /^https:\/\/127\.0\.0\.1:\d{1,5}\/object$/u, "Expected a loopback WebTransport endpoint.");
    assert(Number(new URL(url).port) > 0, "Expected an explicit nonzero WebTransport port.");
    assert.match(certSha256, /^[a-f0-9]{64}$/u, "Expected the leaf certificate's SHA-256.");
    assert.match(goVersion, /^go\d+\.\d+(\.\d+)?$/u, "WebTransport helper must report its Go version.");
    assert.equal(webTransportVersion, "v0.13.0", "Use the pinned RelaySwarm WebTransport helper.");
    assert.equal(quicGoVersion, "v0.66.0", "Use the pinned quic-go version for the WebTransport helper.");
    return { endpoint: { url, certSha256 }, goVersion, webTransportVersion, quicGoVersion, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
